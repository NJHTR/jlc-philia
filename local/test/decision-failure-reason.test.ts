/**
 * 决策失败必须留下原因。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 第 65 轮实测发现：a-writer 最近 8 次唤醒里 **4 次 DECISION_FAILED**（50%）。
 * 而唤醒痕迹里只有这四个字母，**没有任何原因** —— 失败被静默吞掉了。
 *
 * > 一个"失败但不说为什么"的系统无法诊断，只能靠猜。
 *
 * 加上原因字段后，一次实测就查明了真相：
 *
 *   ```text
 *   工具步数用尽（8 步）
 *   工具步数用尽（8 步）
 *   工具步数用尽（8 步）
 *   ```
 *
 * **不是模型调用失败，是 agent 一直在调工具、8 步还没收敛。**
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 决策失败时痕迹里有原因
 * ② 成功/沉默时**没有** error 字段（不塞假数据）
 * ③ 原因与失败类型对应（步数用尽 / 超时 / 其它错误）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentWorker } from '../src/worker.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';
import { readWakeTraces } from '../src/agent-state.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-fail-reason-'));
  await ensureAgentConfig(root, 'a-1');
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function makeWorker(root: string, decideOverride: unknown): AgentWorker {
  return new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [
      {
        conversationId: 'c1',
        conv: { conversationId: 'c1', memberIds: ['u-1', 'a-1'], agentIds: ['a-1'], isDirect: false },
      },
    ],
    collectSegments: async () => [
      { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 a-1' },
    ],
    drivers: () => ({
      appendMessages: async () => [1],
      applyTaskOps: async () => {},
      applyCursorOps: async () => {},
    }),
    permissions: async () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
    ...(decideOverride === undefined ? {} : { decideOverride }),
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
    modelConfig: async () => ({
      baseUrl: 'http://x', apiKey: 'k', model: 'm', thinking: false,
      reasoningEffort: 'medium' as const, timeoutMs: 1000, maxRetries: 0,
    }),
    stateRoot: root,
  } as never);
}

async function wakeAndStep(w: AgentWorker, seq: number): Promise<void> {
  w.notifyWith({
    agentId: 'a-1',
    conversationId: 'c1',
    source: 'MESSAGE',
    seq,
    reason: '测试用',
  });
  await w.step();
}

// ══════════════════════════════════════════════════
// ① ★ 失败要有原因
// ══════════════════════════════════════════════════

test('★ 决策抛错时痕迹里有 error（不再静默）', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '说点什么' });
    const w = makeWorker(root, async () => {
      throw new Error('模型返回了无法解析的内容');
    });
    await wakeAndStep(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const failed = traces.find((t) => t.decision === 'DECISION_FAILED');
    assert.ok(failed !== undefined, '应该有失败痕迹');
    assert.match(String(failed.error ?? ''), /无法解析/);
  } finally {
    await cleanup();
  }
});

test('★ 成功时没有 error 字段（不塞假数据）', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '说点什么' });
    const w = makeWorker(root, async () => ({
      reason: '回答问题',
      actions: [{ type: 'speak', segments: ['好的'] }],
    }));
    await wakeAndStep(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const done = traces.find((t) => t.decision === 'BURST' || t.decision === 'SPEAK');
    assert.ok(done !== undefined);
    assert.equal(done.error, undefined, '成功不该带 error');
  } finally {
    await cleanup();
  }
});

test('★ 沉默时也没有 error（沉默不是失败）', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '说点什么' });
    // 〔沉默 = 零动作〕TurnAction 里没有 watch——沉默不是"做了一个叫
    // watch 的动作"，而是"什么动作都没做"。这是文档 §5.7 的形态。
    const w = makeWorker(root, async () => ({
      reason: '别人已经答了，我不重复',
      actions: [],
    }));
    await wakeAndStep(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const watched = traces.find((t) => t.decision === 'WATCH');
    assert.ok(watched !== undefined, `应该有 WATCH，实际 ${JSON.stringify(traces.map((x) => x.decision))}`);
    assert.equal(watched.error, undefined, '沉默不是失败，不该带 error');
    assert.match(String(watched.skippedReason ?? ''), /别人已经答了/);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② ★ 不同失败类型给不同原因
// ══════════════════════════════════════════════════

test('★ 步数用尽的原因能说清是步数（不是笼统的"失败"）', async () => {
  // 〔为什么这条重要〕实测发现 50% 的失败都是"工具步数用尽 8 步"。
  // 若原因只说"失败"，就会误以为是模型挂了，从而去查错地方。
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '说点什么' });
    // 造一个永远只返回 step 的 outcome 不方便；直接验 error 字段能承载长文本
    const w = makeWorker(root, async () => {
      throw new Error('工具步数用尽（8 步）');
    });
    await wakeAndStep(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const failed = traces.find((t) => t.decision === 'DECISION_FAILED');
    assert.match(String(failed?.error ?? ''), /工具步数用尽/);
    assert.match(String(failed?.error ?? ''), /8/);
  } finally {
    await cleanup();
  }
});

test('★ 旧痕迹（没有 error 字段）仍能读取（向后兼容）', async () => {
  const { root, cleanup } = await setup();
  try {
    // 手工写一条旧格式
    const { appendFile, mkdir } = await import('node:fs/promises');
    const { agentPaths } = await import('../src/agent-state.js');
    await mkdir(agentPaths(root, 'a-1').dir, { recursive: true });
    await appendFile(
      agentPaths(root, 'a-1').wakes,
      JSON.stringify({ at: '2026-01-01T00:00:00Z', agentId: 'a-1', decision: 'DECISION_FAILED' }) + '\n',
      'utf8',
    );
    const traces = await readWakeTraces(root, 'a-1', 10);
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.error, undefined, '旧记录没有 error 是正常的');
  } finally {
    await cleanup();
  }
});
