/**
 * PROACTIVE 骨架（心跳）测试。
 *
 * 依据：
 *   · 协作 §8「主动和被动不是两种 Agent，是同一个 Agent 的不同状态……由它自己判断」
 *   · 运行时 §3.1 `HEARTBEAT`「否——醒来后自己决定要不要做事」，seq 为 null
 *
 * ── 本轮修的两个致命缺口 ──────────────────────────
 *
 * ① 心跳用 `conversationId: ''`
 *    → collectSegments 直接返回 [] → 醒了等于没醒。
 *
 * ② 心跳 `seq: null` 且装配用 `wake.seq ?? 0`
 *    → `visible = []`（截止是 0，所有消息都在"未来"）
 *    → 即使 conversationId 修好了，它仍然什么都看不到。
 *
 * 这两个缺口在"被动应答"时代看不出来，主动巡视时是致命的。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation, listConversationsFor } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';
import { collectSegments } from '../src/agent-chat.js';
import { assemble } from '../src/assemble.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beat-'));
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
  await createConversation(root, 'c2', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-2', kind: 'agent', role: 'member' },
  ]);
  await ensureAgentConfig(root, 'a-1');
  await ensureAgentConfig(root, 'a-2');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ① 知道自己参与哪些会话
// ══════════════════════════════════════════════════

test('★ listConversationsFor 只返回自己参与的会话', async () => {
  const { root, cleanup } = await setup();
  try {
    const a1 = await listConversationsFor(root, 'a-1');
    assert.deepEqual(a1.map((x) => x.conversationId), ['c1'], 'a-1 只在 c1');

    const a2 = await listConversationsFor(root, 'a-2');
    assert.deepEqual(a2.map((x) => x.conversationId), ['c2'], 'a-2 只在 c2');

    const u1 = await listConversationsFor(root, 'u-1');
    assert.deepEqual(u1.map((x) => x.conversationId), ['c1', 'c2'], '人参与的更全');
  } finally {
    await cleanup();
  }
});

test('不存在的 actor 返回空数组（不抛）', async () => {
  const { root, cleanup } = await setup();
  try {
    const none = await listConversationsFor(root, 'nobody');
    assert.deepEqual(none, []);
  } finally {
    await cleanup();
  }
});

test('顺序稳定（按 id 排序）', async () => {
  const { root, cleanup } = await setup();
  try {
    await createConversation(root, 'a-c', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    const list = await listConversationsFor(root, 'a-1');
    const ids = list.map((x) => x.conversationId);
    assert.deepEqual(ids, [...ids].sort(), '必须有序，才能轮转');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② ★ 心跳唤醒能看到消息（本轮的核心修复）
// ══════════════════════════════════════════════════

test('★ 心跳唤醒时能看到最新消息（seq=null 不能导致空上下文）', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第一条' });
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第二条要紧事' });

    const segments = await collectSegments(
      root,
      'c1',
      { seq: null, source: 'HEARTBEAT' },
      'a-1',
    );

    assert.ok(segments.length > 0, '心跳的上下文不能是空的');
    const joined = segments.map((s) => s.text).join('\n');
    assert.match(joined, /第二条要紧事/, '要能看到最新那条');
  } finally {
    await cleanup();
  }
});

test('★ 心跳的装配结果非空（watermark 与 collectSegments 必须一致）', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '有事找你' });

    const wake = {
      agentId: 'a-1',
      conversationId: 'c1',
      source: 'HEARTBEAT',
      seq: null,
      reason: '心跳：看看有没有积压的活',
    };
    const segments = await collectSegments(root, 'c1', wake, 'a-1');
    // 复现 runtime 里的 watermark 计算
    const watermark = segments.reduce(
      (max, s) => (s.seq !== undefined && s.seq > max ? s.seq : max),
      0,
    );
    const ctx = assemble({ segments, windowTokens: 32000, contextWatermark: watermark });

    assert.equal(ctx.ok, true, '心跳装配必须成功');
    assert.ok(ctx.kept.length > 0, '保留的段不能为空');
    const joined = ctx.kept.map((s) => s.text).join('\n');
    assert.match(joined, /有事找你/, '心跳时能看到内容——否则主动巡视是白跑');
  } finally {
    await cleanup();
  }
});

test('心跳时触发段为空但不炸（没有消息可触发）', async () => {
  const { root, cleanup } = await setup();
  try {
    const segments = await collectSegments(
      root,
      'c1',
      { seq: null, source: 'HEARTBEAT' },
      'a-1',
    );
    // 空会话：identity 段仍在，但不应有内容为空的 trigger 段
    const trigger = segments.find((s) => s.id.startsWith('trigger-'));
    if (trigger !== undefined) {
      assert.equal(trigger.text, '', '空会话没有触发消息');
    }
    assert.ok(segments.some((s) => s.id === 'identity'));
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ 心跳不伪造因果
// ══════════════════════════════════════════════════

test('★ 心跳的 wake.seq 保持 null（不能塞假 seq 污染留痕）', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    const wake = {
      agentId: 'a-1',
      conversationId: 'c1',
      source: 'HEARTBEAT' as const,
      seq: null,
      reason: '心跳',
    };
    void (await collectSegments(root, 'c1', wake, 'a-1'));
    assert.equal(wake.seq, null, 'collectSegments 不该改写调用方传入的 seq');
  } finally {
    await cleanup();
  }
});
