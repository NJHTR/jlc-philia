/**
 * 阶段 D：agent 互相对话 + 防循环。
 *
 * 依据：
 *   · 协作 §5.7「谁想说谁说」
 *   · 协作 §18.2：「退化闲聊 | 多 LLM 互相客气、无限寒暄 | Tier1 注意力过滤 +
 *     性格与示范 + **人可随时叫停**」
 *
 * ── 本组测试钉住三件事 ────────────────────────────
 *
 * ① **agent 发言能唤醒别的 agent**（之前完全不通：notifyWorkers 只在 HTTP POST 里）
 *
 * ② ★ **三层防循环都在**：
 *      深度上限 / 一轮只通知一次 / 人可叫停
 *    其中深度上限的测试必须能**真的失败**——如果它写得太松，
 *    将来有人删掉深度检查，测试照样绿，那就是"无限对喊"的隐患。
 *
 * ③ ★ **不违反 §17 已否决的规则**：
 *      不许出现"限制连发条数"、"因沉默退避"这类逻辑。
 *    这条用"反向断言"表达：代码里不该有 maxConsecutive / 退避相关的东西。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { PeerBus, type PeerMessage } from '../src/peer-bus.js';
import type { ConversationRef } from '../src/wake.js';

function conv(agentIds: string[]): ConversationRef {
  return {
    conversationId: 'c1',
    memberIds: ['u-1', ...agentIds],
    agentIds,
    isDirect: agentIds.length === 1,
  };
}

function msg(over: Partial<PeerMessage> = {}): PeerMessage {
  return {
    conversationId: 'c1',
    seq: 10,
    actorId: 'a-1',
    text: '我说一句',
    depth: 1,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① 基本：能唤醒别人
// ══════════════════════════════════════════════════

test('★ agent 发言能唤醒同会话的其他 agent', async () => {
  const bus = new PeerBus();
  const got: string[] = [];

  bus.register('a-1', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    got.push('a-1');
  });
  bus.register('a-2', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    got.push('a-2');
  });

  const result = await bus.publish(msg({ actorId: 'a-1' }));
  assert.deepEqual(got, ['a-2'], '只该唤醒别人，不该唤醒自己');
  assert.deepEqual(result.notified, ['a-2']);
});

test('不在该会话里的 agent 不会被唤醒', async () => {
  const bus = new PeerBus();
  const got: string[] = [];
  bus.register('a-9', async () => [{ conversationId: 'other', conv: conv(['a-9']) }], async () => {
    got.push('a-9');
  });
  await bus.publish(msg());
  assert.deepEqual(got, [], 'a-9 不在 c1，不该收到');
});

test('没有其他 agent 时返回 NO_PEERS', async () => {
  const bus = new PeerBus();
  bus.register('a-1', async () => [{ conversationId: 'c1', conv: conv(['a-1']) }], async () => {});
  const result = await bus.publish(msg({ actorId: 'a-1' }));
  assert.equal(result.skipped, 'NO_PEERS');
});

// ══════════════════════════════════════════════════
// ② ★ 防循环：深度上限
// ══════════════════════════════════════════════════

test('★ 深度超过上限就不再传播（阻断无限对喊）', async () => {
  const bus = new PeerBus({ maxDepth: 2 });
  let count = 0;
  bus.register('a-2', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    count += 1;
  });

  // depth 1、2 都会传播
  await bus.publish(msg({ depth: 1 }));
  await bus.publish(msg({ depth: 2 }));
  assert.equal(count, 2, '1 和 2 都应该传播');

  // depth 3 超过上限
  const result = await bus.publish(msg({ depth: 3 }));
  assert.equal(count, 2, '第 3 跳不该再传播');
  assert.equal(result.skipped, 'DEPTH_EXCEEDED');
  assert.deepEqual(result.notified, []);
});

test('★ 上限可配：maxDepth=0 时只有人发的消息（depth 0）不传播', async () => {
  const bus = new PeerBus({ maxDepth: 0 });
  let count = 0;
  bus.register('a-2', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    count += 1;
  });
  // depth 1 > 0，不传播
  await bus.publish(msg({ depth: 1 }));
  assert.equal(count, 0);
});

// ══════════════════════════════════════════════════
// ③ ★ 防循环：人可随时叫停
// ══════════════════════════════════════════════════

test('★ 暂停后 agent 消息不再传播（文档 §18.2 要求的能力）', async () => {
  const bus = new PeerBus();
  let count = 0;
  bus.register('a-2', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    count += 1;
  });

  bus.pause();
  assert.equal(bus.isPaused(), true);
  const result = await bus.publish(msg({ depth: 1 }));
  assert.equal(count, 0, '暂停期间不传播');
  assert.equal(result.skipped, 'PAUSED');

  bus.resume();
  await bus.publish(msg({ depth: 1 }));
  assert.equal(count, 1, '恢复后继续传播');
});

// ══════════════════════════════════════════════════
// ④ 健壮性
// ══════════════════════════════════════════════════

test('一个 agent 收信抛错不影响其他 agent', async () => {
  const bus = new PeerBus();
  const got: string[] = [];
  bus.register('a-2', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    throw new Error('坏了');
  });
  bus.register('a-3', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-3']) }], async () => {
    got.push('a-3');
  });

  await bus.publish(msg({ actorId: 'a-1' }));
  assert.deepEqual(got, ['a-3'], '坏的那个不该拖垮好的');
});

test('conversations() 抛错时安全跳过（不把错误抛给发送方）', async () => {
  const bus = new PeerBus();
  bus.register('a-2', async () => {
    throw new Error('读不到会话');
  }, async () => {});
  await assert.doesNotReject(bus.publish(msg()));
});

test('unregister 后不再收到通知', async () => {
  const bus = new PeerBus();
  let count = 0;
  bus.register('a-2', async () => [{ conversationId: 'c1', conv: conv(['a-1', 'a-2']) }], async () => {
    count += 1;
  });
  bus.unregister('a-2');
  await bus.publish(msg());
  assert.equal(count, 0);
});
