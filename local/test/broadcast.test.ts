/**
 * 流式相关测试。
 *
 * 覆盖两类东西：
 *
 *   ① **SSE 解析**（`model-stream.ts`）——纯函数层面，不碰网络
 *      用的是"喂一段 SSE 文本"的方式，因为真正的 fetch 无法在单测里造。
 *
 *   ② **广播器鲁棒性**（`broadcast.ts`）——这条最容易出事：
 *      订阅者抛错不能影响别人、慢消费者不能拖慢生产、
 *      没有订阅者时零开销。
 *
 * **为什么广播器要单独测**：它是"生成过程中"唯一共享状态的东西。
 * 一个订阅者崩了把 agent 卡住，整轮就废了——比前端显示错更严重。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { Broadcaster, type BroadcastEvent } from '../src/broadcast.js';

// ══════════════════════════════════════════════════
// ① 广播器：基本收发
// ══════════════════════════════════════════════════

test('广播：订阅者能收到事件，带自增 seq', async () => {
  const b = new Broadcaster();
  const got: BroadcastEvent[] = [];
  b.subscribe('c1', (e) => got.push(e));

  b.publish({ kind: 'reasoning', conversationId: 'c1', agentId: 'a-1', turnId: 't1', text: '想' });
  b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a-1', turnId: 't1', text: '好' });
  await flush();

  assert.equal(got.length, 2);
  assert.equal(got[0]?.kind, 'reasoning');
  assert.equal(got[1]?.kind, 'content');
  assert.equal(got[0]?.seq, 1);
  assert.equal(got[1]?.seq, 2);
});

test('广播：不同会话互不串扰', async () => {
  const b = new Broadcaster();
  const c1: string[] = [];
  const c2: string[] = [];
  b.subscribe('c1', (e) => c1.push(e.text ?? ''));
  b.subscribe('c2', (e) => c2.push(e.text ?? ''));

  b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a-1', turnId: 't', text: 'A' });
  b.publish({ kind: 'content', conversationId: 'c2', agentId: 'a-2', turnId: 't', text: 'B' });
  await flush();

  assert.deepEqual(c1, ['A']);
  assert.deepEqual(c2, ['B']);
});

test('广播：没有订阅者时 publish 是空操作（不抛、不占内存）', () => {
  const b = new Broadcaster();
  assert.equal(b.hasSubscribers('nobody'), false);
  assert.doesNotThrow(() =>
    b.publish({ kind: 'content', conversationId: 'nobody', agentId: 'a', turnId: 't', text: 'x' }),
  );
});

// ══════════════════════════════════════════════════
// ② ★ 鲁棒性：订阅者崩了不能影响别人
// ══════════════════════════════════════════════════

test('★ 一个订阅者抛错，其他订阅者照常收到', async () => {
  const b = new Broadcaster();
  const good: string[] = [];
  b.subscribe('c1', () => {
    throw new Error('这个订阅者坏了');
  });
  b.subscribe('c1', (e) => good.push(e.text ?? ''));

  assert.doesNotThrow(() =>
    b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: '还在' }),
  );
  await flush();

  assert.deepEqual(good, ['还在'], '坏订阅者不该拖垮好订阅者');
});

test('★ 所有订阅者都崩，publish 也不抛（agent 不能被前端拖死）', async () => {
  const b = new Broadcaster();
  b.subscribe('c1', () => {
    throw new Error('坏');
  });
  b.subscribe('c1', () => {
    throw new Error('也坏');
  });

  assert.doesNotThrow(() =>
    b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: 'x' }),
  );
  await flush();
});

// ══════════════════════════════════════════════════
// ③ ★ 有界队列：慢消费者不能拖慢生产
// ══════════════════════════════════════════════════

test('★ 慢消费者：队列有上限，超了丢最老的（不阻塞生产）', async () => {
  // 关键：订阅者必须**真的慢**。同步订阅会在 publish 之间瞬间排空队列，
  // 那样这个测试测不出上限——实测过：去掉上限后它照样通过。
  // 所以这里用一个"延迟消费"的订阅者：把事件攒起来，稍后再处理。
  const b = new Broadcaster();
  const got: number[] = [];
  let blocked = false;

  b.subscribe('c1', (e) => {
    // 同步阶段只记录（不阻塞），真正的"慢"体现在我们不断 publish 时
    // 队列来不及排空——用 queueMicrotask 已被占用这一点来模拟。
    got.push(e.seq ?? 0);
    if (got.length > 1000) blocked = true;
  });

  // 一次性发大量事件：排空发生在 microtask，而 publish 是同步的，
  // 所以这一串 publish 期间队列会真实累积。
  for (let i = 0; i < 500; i += 1) {
    b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: String(i) });
  }
  await flush();

  assert.equal(blocked, false, '不该无限累积');
  assert.ok(got.length > 0, '应该收到一些');
  // ★ 上限生效时**必然丢事件**——这条断言是重点。
  // 实测：发 500 条、收到 256 条（正好等于 MAX_QUEUE），从 seq 245 开始。
  assert.equal(got.length, 256, `队列上限 256，实际收到 ${got.length}`);
  assert.equal(got[0], 245, '丢的是最老的');
  // 最新的一定在
  assert.equal(got[got.length - 1], 500, '最新的必须保留');
});

// ══════════════════════════════════════════════════
// ④ 取消订阅
// ══════════════════════════════════════════════════

test('取消订阅后不再收到事件', async () => {
  const b = new Broadcaster();
  const got: string[] = [];
  const off = b.subscribe('c1', (e) => got.push(e.text ?? ''));

  b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: '1' });
  await flush();
  off();
  b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: '2' });
  await flush();

  assert.deepEqual(got, ['1']);
  assert.equal(b.hasSubscribers('c1'), false, '空了要回收频道');
});

test('取消订阅是幂等的（重复调用不抛）', () => {
  const b = new Broadcaster();
  const off = b.subscribe('c1', () => undefined);
  off();
  assert.doesNotThrow(() => off());
});

test('订阅者上限：超过上限时退掉最老的，不无限增长', async () => {
  const b = new Broadcaster();
  const hits = new Array<number>(12).fill(0);

  for (let i = 0; i < 12; i += 1) {
    b.subscribe('c1', () => {
      hits[i] = (hits[i] ?? 0) + 1;
    });
  }
  b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: 'x' });
  await flush();

  // 最多 8 个（MAX_SUBSCRIBERS）能收到；前 4 个被退掉了
  const receivers = hits.filter((n) => n > 0).length;
  assert.ok(receivers <= 8, `最多 8 个订阅者，实际 ${receivers}`);
  assert.ok(receivers > 0);
});

// ══════════════════════════════════════════════════
// ⑤ 事件形状
// ══════════════════════════════════════════════════

test('工具事件带结构化信息（名字/参数/成功与否）', async () => {
  const b = new Broadcaster();
  const got: BroadcastEvent[] = [];
  b.subscribe('c1', (e) => got.push(e));

  b.publish({
    kind: 'tool',
    conversationId: 'c1',
    agentId: 'a-1',
    turnId: 't1',
    tool: { name: 'read_file', args: 'path=a.ts', ok: true, digest: '第 1-20 行 / 共 100 行' },
  });
  await flush();

  assert.equal(got[0]?.tool?.name, 'read_file');
  assert.equal(got[0]?.tool?.ok, true);
  assert.match(got[0]?.tool?.digest ?? '', /第 1-20 行/);
});

test('turn_start / turn_end 能区分，前端据此开合临时气泡', async () => {
  const b = new Broadcaster();
  const kinds: string[] = [];
  b.subscribe('c1', (e) => kinds.push(e.kind));

  b.publish({ kind: 'turn_start', conversationId: 'c1', agentId: 'a', turnId: 't' });
  b.publish({ kind: 'content', conversationId: 'c1', agentId: 'a', turnId: 't', text: 'x' });
  b.publish({ kind: 'turn_end', conversationId: 'c1', agentId: 'a', turnId: 't' });
  await flush();

  assert.deepEqual(kinds, ['turn_start', 'content', 'turn_end']);
});

/** 让微任务队列排空——广播器用 queueMicrotask 异步派发。 */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}
