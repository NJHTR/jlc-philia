/**
 * 失败轮的工具轨迹必须留在痕迹里。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 第 67 轮我发现：失败轮的 `trace` 是空的。
 *
 * 因为轨迹只随**消息**落盘，而失败不产生消息 —— 于是
 * "为什么用尽 8 步"只能靠相邻成功轮去推断，**没有直接证据**。
 *
 * 那一轮的修法（8→16）是靠推断得出的。推断正确，但**方法不对**：
 * 一个系统应该能直接回答"它失败时在做什么"。
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 失败时痕迹里有工具摘要
 * ② ★ 摘要要小（ndjson 一行一条，不能塞完整参数）
 * ③ 成功时不必带（轨迹已在消息里，避免重复存两份）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentWorker } from '../src/worker.js';
import { ensureAgentConfig, readWakeTraces } from '../src/agent-state.js';
import { createConversation } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';

async function setup(root: string): Promise<void> {
  await ensureAgentConfig(root, 'a-1');
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
}

function makeWorker(root: string): AgentWorker {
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
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
    modelConfig: async () => ({
      baseUrl: 'http://x', apiKey: 'k', model: 'm', thinking: false,
      reasoningEffort: 'medium' as const, timeoutMs: 1000, maxRetries: 0,
    }),
    stateRoot: root,
  });
}

async function stepOnce(w: AgentWorker, seq: number): Promise<void> {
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
// ① ★ 失败时留摘要
// ══════════════════════════════════════════════════

test('★ summarizeToolSteps 压成摘要（成功/失败/失败码都在）', async () => {
  // 〔为什么测这个而不是"真实 worker 失败轮"〕worker 在每轮开始时清空
  // toolSteps，桩无法在 step 之前塞进去。硬塞会测到"我塞的"而不是
  // "它自己产的"。所以这里测纯函数，另用一条端到端测"失败痕迹存在"。
  const { summarizeToolSteps } = await import('../src/worker.js');
  const steps = [
    {
      step: 1,
      kind: 'tool_calls' as const,
      usage: null,
      error: null,
      results: [
        {
          call: {
            id: 'c1',
            type: 'function' as const,
            function: { name: 'grep', arguments: '{"pattern":"timeout"}' },
          },
          result: { ok: true, value: {}, content: 'ok', code: null, truncated: false, durationMs: 1 },
        },
        {
          call: {
            id: 'c2',
            type: 'function' as const,
            function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
          },
          result: {
            ok: false,
            value: null,
            content: 'x',
            code: 'not_found' as const,
            truncated: false,
            durationMs: 1,
          },
        },
      ],
    },
  ];
  const trail = summarizeToolSteps(steps);
  assert.equal(trail.length, 2);
  assert.equal(trail[0]?.name, 'grep');
  assert.equal(trail[0]?.ok, true);
  assert.equal(trail[1]?.name, 'read_file');
  assert.equal(trail[1]?.ok, false);
  assert.equal(trail[1]?.code, 'not_found');
});

test('★ 摘要只留最后 20 条（尾部才是"卡在哪"）', async () => {
  const { summarizeToolSteps } = await import('../src/worker.js');
  const results = Array.from({ length: 30 }, (_, i) => ({
    call: {
      id: 'c' + i,
      type: 'function' as const,
      function: { name: 'tool' + i, arguments: '{}' },
    },
    result: { ok: true, value: {}, content: '', code: null, truncated: false, durationMs: 1 },
  }));
  const trail = summarizeToolSteps([
    { step: 1, kind: 'tool_calls' as const, usage: null, error: null, results },
  ]);
  assert.equal(trail.length, 20);
  assert.equal(trail[19]?.name, 'tool29', '应保留尾部而不是头部');
});

test('★ 摘要要小：长参数被截断（ndjson 一行不能爆）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-fail-trail2-'));
  try {
    await setup(root);
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    const w = makeWorker(root);

    const long = 'x'.repeat(500);
    (w as unknown as { recordToolStep: (s: unknown) => void }).recordToolStep({
      step: 1,
      kind: 'tool_calls',
      usage: null,
      error: null,
      results: [
        {
          call: {
            id: 'c1',
            type: 'function',
            function: { name: 'grep', arguments: JSON.stringify({ pattern: long }) },
          },
          result: { ok: false, value: null, content: 'x', code: 'invalid', truncated: false, durationMs: 1 },
        },
      ],
    });
    (w as unknown as { options: { decideOverride?: unknown } }).options.decideOverride =
      async () => {
        throw new Error('失败');
      };
    await stepOnce(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const failed = traces.find((t) => t.decision === 'DECISION_FAILED');
    const args = failed?.toolTrail?.[0]?.args ?? '';
    assert.ok(args.length <= 80, `参数应被截断到 ≤80，实际 ${args.length}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('成功时不带 toolTrail（轨迹已在消息里，不重复存两份）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-fail-trail3-'));
  try {
    await setup(root);
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    const w = makeWorker(root);
    (w as unknown as { options: { decideOverride?: unknown } }).options.decideOverride =
      async () => ({ reason: '回答', actions: [{ type: 'speak', segments: ['好'] }] });
    await stepOnce(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const done = traces.find((t) => t.decision === 'BURST' || t.decision === 'SPEAK');
    assert.ok(done !== undefined);
    assert.equal(done.toolTrail, undefined, '成功不该重复存轨迹');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('旧痕迹（没有 toolTrail）仍能读取（向后兼容）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-fail-trail4-'));
  try {
    await setup(root);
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
    assert.equal(traces[0]?.toolTrail, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★ 端到端：worker 真的把摘要写进痕迹
// ══════════════════════════════════════════════════

test('★ worker 失败时真的写 toolTrail（不是只有纯函数能用）', async () => {
  // 〔为什么必须有一条端到端的〕上面两条只测了 summarizeToolSteps 纯函数。
  // 做破坏验证时把 worker 里"写 toolTrail"那段删掉——**测试全部照常通过**。
  // 这已经是第三次犯同一个错误（第 42/50/62 轮都记过）：
  // **纯函数测试证明"算得对"，证明不了"有人调用它"。**
  //
  // 这里的做法：用 collectSegments（它在轮内、toolSteps 已重置之后被调用）
  // 作为钩子塞入工具步骤，再看痕迹里有没有。
  const root = await mkdtemp(join(tmpdir(), 'jlc-fail-trail-e2e-'));
  try {
    await setup(root);
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '查一下' });

    let workerRef: AgentWorker | null = null;
    const w = new AgentWorker({
      agentId: 'a-1',
      conversations: async () => [
        {
          conversationId: 'c1',
          conv: { conversationId: 'c1', memberIds: ['u-1', 'a-1'], agentIds: ['a-1'], isDirect: false },
        },
      ],
      collectSegments: async () => {
        // 在轮内塞入工具步骤（此时 toolSteps 已被重置，塞进去不会被清）
        (workerRef as unknown as { recordToolStep: (s: unknown) => void } | null)?.recordToolStep({
          step: 1,
          kind: 'tool_calls',
          usage: null,
          error: null,
          results: [
            {
              call: { id: 'c1', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x"}' } },
              result: { ok: false, value: null, content: 'x', code: 'invalid', truncated: false, durationMs: 1 },
            },
          ],
        });
        return [{ id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 a-1' }];
      },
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
      decideOverride: async () => {
        throw new Error('工具步数用尽（16 步）');
      },
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      modelConfig: async () => ({
        baseUrl: 'http://x', apiKey: 'k', model: 'm', thinking: false,
        reasoningEffort: 'medium' as const, timeoutMs: 1000, maxRetries: 0,
      }),
      stateRoot: root,
    } as never);
    workerRef = w;

    await stepOnce(w, 1);

    const traces = await readWakeTraces(root, 'a-1', 10);
    const failed = traces.find((x) => x.decision === 'DECISION_FAILED');
    assert.ok(failed !== undefined, '应有失败痕迹');
    assert.ok(Array.isArray(failed.toolTrail), 'worker 必须真的写 toolTrail');
    assert.equal(failed.toolTrail?.[0]?.name, 'grep');
    assert.equal(failed.toolTrail?.[0]?.code, 'invalid');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
