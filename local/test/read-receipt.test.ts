/**
 * Agent 已读回执测试。
 *
 * **问题**：界面上显示"已读 0/2"，即使 agent 明明读过并回复了。
 * 根因：`lastReadSeq` 的注释写着"已读回执，别人可见"，但只有 CLI 和前端会写，
 * **agent 从来不写**。
 *
 * **文档依据（运行时 §5.2 / 体系 §5.2）：**
 *   "已读 ≠ 已处理"。读到第 N 条不代表处理了第 N-1 条。
 *   所以 markRead 只前进 lastReadSeq，不清 pendingSet。
 *
 * **两条容易被做错的判断：**
 *   ① **沉默也算已读**——看了、决定不插话（WATCH），这也是读过了。
 *      不记的话人会以为它没理会。
 *   ② **装配失败不算已读**——CONTEXT_TOO_SMALL 时它压根没看到内容，
 *      标已读就成了假回执。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { AgentWorker } from '../src/worker.js';
import { markRead, loadCursor, createConversation, addParticipant } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';
import { ensureLayout } from '../src/paths.js';
import type { ConversationRef } from '../src/wake.js';
import type { Segment } from '../src/assemble.js';
import type { ModelConfig } from '../src/model.js';
import type { TurnDecision } from '../src/turn.js';

const modelConfig: ModelConfig = {
  baseUrl: 'https://example.invalid',
  apiKey: 'test',
  model: 'test',
  thinking: false,
  reasoningEffort: 'low',
  timeoutMs: 1000,
  maxRetries: 0,
};

interface Ctx {
  root: string;
  worker: AgentWorker;
  conv: ConversationRef;
  seq: number;
}

async function setup(options: {
  decide?: () => TurnDecision | Promise<TurnDecision>;
  segments?: (wake: { seq: number | null }) => Segment[];
  windowTokens?: number;
}): Promise<Ctx> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-readreceipt-'));
  await ensureLayout(root);

  const conv: ConversationRef = {
    conversationId: 'c1',
    memberIds: ['u-1', 'a-1'],
    agentIds: ['a-1'],
    isDirect: true,
  };
  await createConversation(root, 'c1', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);
  await addParticipant(root, 'c1', { actorId: 'a-1', kind: 'agent', role: 'member' });

  // 人的消息在 seq 1
  const sent = await appendMessage(
    root,
    'c1',
    { actorId: 'u-1', kind: 'text', text: '你好' },
    { durable: true },
  );

  const worker = new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [],
    collectSegments: async (_cid, wake) => {
      if (options.segments) return options.segments(wake);
      return [
        { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: '你是助手' },
        {
          id: 'm',
          kind: 'mentioned',
          retention: { kind: 'Required' },
          text: 'u-1: 你好',
          ...(wake.seq === null ? {} : { seq: wake.seq }),
        },
      ];
    },
    drivers: () => ({
      async appendMessages(segments) {
        return segments.map((_, i) => 100 + i);
      },
      applyCursorOps: async () => {},
      async applyTaskOps() {},
    }),
    permissions: () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
    modelConfig: async () => modelConfig,
    decideOverride: options.decide ?? (() => ({ reason: '回一句', actions: [{ type: 'speak', segments: ['好'] }] })),
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
    stateRoot: root,
    windowTokens: options.windowTokens ?? 8000,
    now: () => 1_000_000,
  });

  return { root, worker, conv, seq: sent.seq };
}

async function runOnce(ctx: Ctx): Promise<void> {
  const loop = ctx.worker.start();
  await ctx.worker.onMessage({
    conversation: ctx.conv,
    seq: ctx.seq,
    actorId: 'u-1',
    text: '你好',
  });
  // 等它跑完
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!ctx.worker.snapshot().busy && ctx.worker.recentWakes(1).length > 0) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await ctx.worker.stop();
  await loop;
}

// ══════════════════════════════════════════════════
// ① 说了话 → 已读前进
// ══════════════════════════════════════════════════

test('★ agent 回复后，它的 lastReadSeq 前进到那条消息', async () => {
  const ctx = await setup({});
  try {
    await runOnce(ctx);
    const cursor = await loadCursor(ctx.root, 'c1', 'a-1');
    assert.equal(cursor.lastReadSeq, ctx.seq, '读过就该记下来——界面靠它显示已读');
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ② ★ 沉默也算已读
// ══════════════════════════════════════════════════

test('★ 看过了但不说话（WATCH），仍然是已读', async () => {
  // "已读 ≠ 已处理"（运行时 §5.2）。看了、觉得不该插话，这也是读过了。
  // 不记的话，界面显示"已读 0/2"，人会以为它根本没理会。
  const ctx = await setup({
    decide: () => ({ reason: '不需要接话', actions: [] }),
  });
  try {
    await runOnce(ctx);

    const cursor = await loadCursor(ctx.root, 'c1', 'a-1');
    assert.equal(cursor.lastReadSeq, ctx.seq, '沉默也是读过了');

    // 同时留了沉默痕迹
    const wakes = ctx.worker.recentWakes(5);
    assert.equal(wakes[0]?.decision, 'WATCH');
    assert.match(wakes[0]?.skippedReason ?? '', /不需要接话/);
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 装配失败不算已读
// ══════════════════════════════════════════════════

test('★ 装配失败（CONTEXT_TOO_SMALL）不算已读——它压根没看到', async () => {
  const ctx = await setup({
    windowTokens: 10, // 极小窗口
    segments: () => [
      {
        id: 'huge',
        kind: 'mentioned',
        retention: { kind: 'Required' },
        text: 'x'.repeat(10_000),
        seq: 1,
      },
    ],
  });
  try {
    await runOnce(ctx);
    const cursor = await loadCursor(ctx.root, 'c1', 'a-1');
    assert.equal(cursor.lastReadSeq, 0, '没看到内容就不能算已读');
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ④ 只前进不后退
// ══════════════════════════════════════════════════

test('markRead 只前进不后退', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-cursor-'));
  try {
    await ensureLayout(root);
    await createConversation(root, 'c1', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);

    await markRead(root, 'c1', 'a-1', 5);
    assert.equal((await loadCursor(root, 'c1', 'a-1')).lastReadSeq, 5);

    await markRead(root, 'c1', 'a-1', 2); // 回退请求
    assert.equal((await loadCursor(root, 'c1', 'a-1')).lastReadSeq, 5, '不该倒流');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('markRead 不清 pendingSet（已读 ≠ 已处理）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-cursor2-'));
  try {
    await ensureLayout(root);
    await createConversation(root, 'c1', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);

    // 先造一个待办
    const { defer } = await import('../src/conversation.js');
    await defer(root, 'c1', 'a-1', 1);

    await markRead(root, 'c1', 'a-1', 3);
    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.equal(cursor.lastReadSeq, 3);
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), [1], '待办还在——读过不代表处理了');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ⑤ 界面看到的数字
// ══════════════════════════════════════════════════

test('★ 界面视角：成员视图里的 lastReadMessageId 会前进', async () => {
  const ctx = await setup({});
  try {
    await runOnce(ctx);

    // 模拟 serve 的 memberViews 读法
    const cursor = await loadCursor(ctx.root, 'c1', 'a-1');
    assert.equal(cursor.lastReadSeq, ctx.seq);
    // 前端据此显示"已读 N/M"，N 不再是 0
    assert.ok(cursor.lastReadSeq > 0);
  } finally {
    await rm(ctx.root, { recursive: true, force: true });
  }
});

// ── 轨迹挂在消息上（codex 式：折叠在回复下面） ──────

test('★ agent 回复时，工具轨迹写进那条消息的 meta', async () => {
  // 用户要求：「哪个 agent 在回复就显示在自己的消息就好，最后收起来」
  const root = await mkdtemp(join(tmpdir(), 'jlc-msg-trace-'));
  try {
    await ensureLayout(root);
    const conv: ConversationRef = {
      conversationId: 'c1',
      memberIds: ['u-1', 'a-1'],
      agentIds: ['a-1'],
      isDirect: true,
    };
    await createConversation(root, 'c1', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);
    await addParticipant(root, 'c1', { actorId: 'a-1', kind: 'agent', role: 'member' });
    const sent = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '你好' }, { durable: true });

    const seen: Array<{ trace?: unknown } | undefined> = [];
    const worker = new AgentWorker({
      agentId: 'a-1',
      conversations: async () => [],
      collectSegments: async () => [
        { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: 'x' },
        { id: 'm', kind: 'mentioned', retention: { kind: 'Required' }, text: 'u-1: 你好', seq: sent.seq },
      ],
      drivers: () => ({
        async appendMessages(segments, extra) {
          seen.push(extra);
          return segments.map((_, i) => 100 + i);
        },
        applyCursorOps: async () => {},
        async applyTaskOps() {},
      }),
      permissions: () => ({ isConversationMember: true, canWriteTasks: false, reachableAgents: [] }),
      modelConfig: async () => modelConfig,
      decideOverride: () => ({ reason: '回一句', actions: [{ type: 'speak', segments: ['好'] }] }),
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      stateRoot: root,
      windowTokens: 8000,
    });

    const loop = worker.start();
    await worker.onMessage({ conversation: conv, seq: sent.seq, actorId: 'u-1', text: '你好' });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && seen.length === 0) await new Promise((r) => setTimeout(r, 20));
    await worker.stop();
    await loop;

    assert.ok(seen.length > 0, '驱动应被调用');
    // 没有工具调用时，轨迹为空——不该硬塞一个空数组
    assert.equal(seen[0], undefined, '没调工具时不该带 trace');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
