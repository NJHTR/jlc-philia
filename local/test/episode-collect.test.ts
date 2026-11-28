/**
 * episode 收集与水位测试（第 51 轮遗留接线的验收）。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 上一轮结束时我记了：
 *   「`runSleep` 支持抽取了，但 `worker.maybeSleep()` 调用时没传这两个
 *    ——所以生产路径上还不会抽取。」
 *
 * 本轮补上，并顺手解决一个必须做对的事：**水位**。
 * 没有水位，每次睡眠都会把整个会话历史重新抽一遍——
 * 重复花模型钱、重复产出同样的候选（然后被 KEY_EXISTS 丢掉）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { collectEpisodes, messageHashOf } from '../src/memory-extract-run.js';

function msg(over: Partial<{ seq: number; actorId: string; text: string; ts: string; kind: string }> = {}) {
  return {
    seq: 1,
    actorId: 'u-1',
    text: '这是一条足够长的消息内容，用于抽取',
    ts: '2026-11-28T10:00:00Z',
    kind: 'text',
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① 内容指纹
// ══════════════════════════════════════════════════

test('★ 相同内容 → 相同 hash（内容身份，不随 seq 变）', () => {
  assert.equal(messageHashOf('同样的内容'), messageHashOf('同样的内容'));
});

test('内容变了 → hash 变了', () => {
  assert.notEqual(messageHashOf('内容 A'), messageHashOf('内容 B'));
});

test('hash 里带长度（便于人眼快速比对）', () => {
  assert.match(messageHashOf('abc'), /:\d+$/);
});

// ══════════════════════════════════════════════════
// ② ★ 水位
// ══════════════════════════════════════════════════

test('★ afterSeq 之后的消息才会被收（水位生效）', () => {
  const messages = [msg({ seq: 1 }), msg({ seq: 2 }), msg({ seq: 3 })];
  const collected = collectEpisodes({ messages, conversationId: 'c1', afterSeq: 2 });
  assert.deepEqual(collected.map((e) => e.seq), [3]);
});

test('★ 水位之后没有新消息 → 空集（不再花模型钱）', () => {
  const messages = [msg({ seq: 1 }), msg({ seq: 2 })];
  assert.deepEqual(collectEpisodes({ messages, conversationId: 'c1', afterSeq: 2 }), []);
});

test('★ 同一个会话只抽一次（watermark 防止重复）', () => {
  const messages = [msg({ seq: 1 }), msg({ seq: 2 }), msg({ seq: 3 })];
  const first = collectEpisodes({ messages, conversationId: 'c1', afterSeq: 0 });
  assert.deepEqual(first.map((e) => e.seq), [1, 2, 3]);

  // 睡完后水位是 3
  const second = collectEpisodes({ messages, conversationId: 'c1', afterSeq: 3 });
  assert.deepEqual(second, [], '第二次不该重复抽');
});

// ══════════════════════════════════════════════════
// ③ 三条过滤规则
// ══════════════════════════════════════════════════

test('★ 跳过 system 消息（系统通知不是"经历"）', () => {
  const messages = [msg({ seq: 1, kind: 'system' }), msg({ seq: 2 })];
  assert.deepEqual(collectEpisodes({ messages, conversationId: 'c1', afterSeq: 0 }).map((e) => e.seq), [2]);
});

test('★ 跳过空文本', () => {
  const messages = [msg({ seq: 1, text: '   ' }), msg({ seq: 2 })];
  assert.deepEqual(collectEpisodes({ messages, conversationId: 'c1', afterSeq: 0 }).map((e) => e.seq), [2]);
});

test('★ 跳过极短发言（"好""收到"几乎没有可学的内容）', () => {
  const messages = [msg({ seq: 1, text: '好' }), msg({ seq: 2, text: '收到' }), msg({ seq: 3 })];
  assert.deepEqual(collectEpisodes({ messages, conversationId: 'c1', afterSeq: 0 }).map((e) => e.seq), [3]);
});

test('超长消息被截断（不把整个仓库塞进提示）', () => {
  const long = 'x'.repeat(5000);
  const collected = collectEpisodes({
    messages: [msg({ seq: 1, text: long })],
    conversationId: 'c1',
    afterSeq: 0,
  });
  assert.equal(collected.length, 1);
  assert.ok((collected[0]?.text.length ?? 0) <= 2000);
});

test('limit 生效（一次睡眠不会吃掉几千条）', () => {
  const messages = Array.from({ length: 100 }, (_, i) => msg({ seq: i + 1 }));
  const collected = collectEpisodes({ messages, conversationId: 'c1', afterSeq: 0, limit: 10 });
  assert.ok(collected.length <= 10);
});

// ══════════════════════════════════════════════════
// ④ 形状
// ══════════════════════════════════════════════════

test('★ 收集出的 episode 字段齐全（供 evidence 用）', () => {
  const collected = collectEpisodes({
    messages: [msg({ seq: 7, actorId: 'a-code', text: '一条具体的技术结论，足够长' })],
    conversationId: 'c1',
    afterSeq: 0,
  });
  const e = collected[0];
  assert.ok(e !== undefined);
  assert.equal(e.conversationId, 'c1');
  assert.equal(e.seq, 7);
  assert.equal(e.actorId, 'a-code');
  assert.ok(e.messageHash.startsWith('h:'));
  assert.equal(e.ts, '2026-11-28T10:00:00Z');
});

test('多条消息保留原顺序（seq 升序）', () => {
  const messages = [msg({ seq: 1 }), msg({ seq: 2 }), msg({ seq: 3 })];
  assert.deepEqual(
    collectEpisodes({ messages, conversationId: 'c1', afterSeq: 0 }).map((e) => e.seq),
    [1, 2, 3],
  );
});
