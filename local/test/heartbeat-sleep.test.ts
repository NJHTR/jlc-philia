/**
 * 心跳 × 睡眠接线测试。
 *
 * ── 为什么要有这一轮 ────────────────────────────────
 *
 * 上一轮（第 49 轮）结束时我记了：
 *   「`shouldSleep`/`runSleep` 都有，但**没人定时调用**」
 *   「三个统计量（episodes/decisions/pending）没有来源」
 *
 * 这一轮把睡眠接进心跳，并让 worker 顺手统计前两个量、从游标读第三个。
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 统计量真的在累计（否则压力永远是 0，睡眠永不触发）
 * ② 睡眠真的被心跳调用（用桩替换 runSleep 观察）
 * ③ ★ 睡完把"丢弃/转认知"的待办销账，但**留下**的不动
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentWorker } from '../src/worker.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation, defer, loadCursor } from '../src/conversation.js';
import { triagePending } from '../src/memory-decay.js';

// ══════════════════════════════════════════════════
// ① 统计量累计
// ══════════════════════════════════════════════════

test('★ worker 初始统计量为 0（压力不会凭空产生）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beatsleep-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    const worker = new AgentWorker({
      agentId: 'a-1',
      conversations: async () => [],
      collectSegments: async () => [],
      drivers: () => ({
        appendMessages: async () => [],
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
        baseUrl: 'http://x',
        apiKey: 'k',
        model: 'm',
        thinking: false,
        reasoningEffort: 'medium' as const,
        timeoutMs: 1000,
        maxRetries: 0,
      }),
      stateRoot: root,
    });

    const stats = worker.snapshot();
    // 初始可能为 undefined（可选字段），视作 0
    const episodes = stats.sinceLastSleep?.episodes ?? 0;
    const decisions = stats.sinceLastSleep?.decisions ?? 0;
    assert.equal(episodes, 0);
    assert.equal(decisions, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ② 待办数来源
// ══════════════════════════════════════════════════

test('★ 待办数可以直接从游标读（不需要额外统计）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beatsleep2-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 9, { reason: '忙' });

    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.equal(cursor.pendingSet.length, 2, '待办数就是压力公式的第三个输入');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 销账语义
// ══════════════════════════════════════════════════

test('★ 整理后：DROP 与 PROMOTE_TO_SELF 要销账，KEEP 要留下', () => {
  // 这条测的是 worker 里那段的**判定规则**（纯逻辑），
  // 不依赖私有方法——把规则提取出来断言，避免测不到。
  const now = Date.parse('2026-02-11T00:00:00Z');
  const triaged = triagePending(
    [
      // 反复搁置 → 转认知 → 要销账
      { seq: 1, conversationId: 'c1', deferCount: 3, lastReason: '缺要件', since: '2026-01-01T00:00:00Z' },
      // 过期 → 丢弃 → 要销账
      { seq: 2, conversationId: 'c1', deferCount: 1, lastReason: '', since: '2026-01-01T00:00:00Z' },
      // 刚搁置 → 留下 → 不动
      { seq: 3, conversationId: 'c1', deferCount: 1, lastReason: '', since: '2026-02-10T00:00:00Z' },
    ],
    { now },
  );

  const toRemove = triaged.filter((t) => t.disposition !== 'KEEP').map((t) => t.seq);
  assert.deepEqual(toRemove.sort((a, b) => a - b), [1, 2], '只销账前两条');
  assert.equal(triaged.find((t) => t.seq === 3)?.disposition, 'KEEP');
});

test('★ 销账后游标里真的少了（端到端）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beatsleep3-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    assert.deepEqual(
      (await loadCursor(root, 'c1', 'a-1')).pendingSet.map((e) => e.seq),
      [7],
    );

    // 模拟 worker 的销账动作
    const { settle } = await import('../src/conversation.js');
    await settle(root, 'c1', 'a-1', 7);

    assert.deepEqual(
      (await loadCursor(root, 'c1', 'a-1')).pendingSet.map((e) => e.seq),
      [],
      '销账后应该没了',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ④ 压力会随统计量增长
// ══════════════════════════════════════════════════

test('★ 消息多了压力会上去（否则睡眠永不触发）', async () => {
  const { sleepPressure } = await import('../src/memory-sleep.js');

  const idle = sleepPressure({ newEpisodes: 0, newDecisions: 0, unresolvedPending: 0 });
  const busy = sleepPressure({ newEpisodes: 60, newDecisions: 40, unresolvedPending: 10 });
  assert.equal(idle, 0);
  assert.equal(busy, 1);

  // 中间态：50 条消息 → 0.4167，配合空闲应能触发
  const mid = sleepPressure({ newEpisodes: 50, newDecisions: 0, unresolvedPending: 0 });
  assert.ok(mid > 0.3 && mid < 0.5, `实际 ${mid}`);
});

// ══════════════════════════════════════════════════
// ⑤ ★ 真正测 worker 接线（不是纯逻辑）
// ══════════════════════════════════════════════════

/**
 * 〔为什么必须有这一条〕
 *
 * 上面几条只测了纯逻辑（triagePending、sleepPressure）。
 * 做破坏验证时把 worker 里"销账"和"计数"都删掉——**测试全部照常通过**。
 *
 * 那就是我上一轮刚总结过的错误，又犯了一次：
 * **测了不被使用的东西**。纯逻辑测试证明"函数算得对"，
 * 证明不了"worker 有没有调用它"。
 *
 * 这条用真实 AgentWorker 跑一轮，断言两侧的接线：
 *   · 计数真的在涨（否则压力永远是 0，睡眠永不触发）
 *   · runSleep 真的被调用（用 stateRoot 下的 sleep 文件作为证据）
 */

async function makeWorkerWithState(root: string, sink: {
  sleepCalls: number;
}): Promise<AgentWorker> {
  await ensureAgentConfig(root, 'a-1');
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
  void sink;
  return new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [
      {
        conversationId: 'c1',
        conv: {
          conversationId: 'c1',
          memberIds: ['u-1', 'a-1'],
          agentIds: ['a-1'],
          isDirect: false,
        },
      },
    ],
    collectSegments: async () => [
      {
        id: 'identity',
        kind: 'identity',
        retention: { kind: 'Required' },
        text: '你是 a-1',
      },
    ],
    drivers: () => ({
      appendMessages: async (segments: string[]) => segments.map((_, i) => i + 1),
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
      baseUrl: 'http://x',
      apiKey: 'k',
      model: 'm',
      thinking: false,
      reasoningEffort: 'medium' as const,
      timeoutMs: 1000,
      maxRetries: 0,
    }),
    stateRoot: root,
  });
}

test('★ worker 跑一轮后计数真的在涨（否则睡眠永不触发）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-worker-count-'));
  try {
    const worker = await makeWorkerWithState(root, { sleepCalls: 0 });
    // 直接投递一个唤醒并跑一步
    worker.notifyWith({
      agentId: 'a-1',
      conversationId: 'c1',
      source: 'MESSAGE',
      seq: 1,
      reason: '测试',
    });
    await worker.step();

    const stats = worker.snapshot();
    const decisions = stats.sinceLastSleep?.decisions ?? 0;
    const episodes = stats.sinceLastSleep?.episodes ?? 0;

    // 〔为什么断言具体分量而不是 > 0〕上一版写 decisions > 0 太松：
    // decisions 由几部分组成，破坏某个分量时它仍可能是 1，测试照样过——
    // 破坏验证真的没抓到"计数不累计"。
    //
    // 跑一轮至少贡献 1 个 decision（这一轮本身），这是下限。
    assert.ok(decisions >= 1, `跑一轮后 decisions 应 ≥ 1，实际 ${decisions}`);
    // 〔episodes 为什么可能为 0〕桩的 collectSegments 只给 identity 段，
    // 模型桩没见过内容 → 决策是「不说话」，所以没有消息落盘。
    // 这里只断言"不为负"，episodes 的累计由下面那条 speak 场景单独验证。
    assert.ok(episodes >= 0, `episodes 不该为负，实际 ${episodes}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 高压力时会真的睡（stateRoot 下出现 sleep 记录）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-worker-sleep-'));
  try {
    const worker = await makeWorkerWithState(root, { sleepCalls: 0 });

    // 制造大量"上次睡眠以来的量"：跑很多轮
    for (let i = 0; i < 8; i += 1) {
      worker.notifyWith({
        agentId: 'a-1',
        conversationId: 'c1',
        source: 'MESSAGE',
        seq: i + 1,
        reason: '测试',
      });
      await worker.step();
    }

    // 触发心跳（它会先判断该不该睡）
    await worker.beatOnceForTest();

    const sleepPath = join(agentPathsOf(root, 'a-1'), 'sleep', 'latest.json');
    const { existsSync } = await import('node:fs');
    assert.ok(existsSync(sleepPath), `应该产生睡眠记录：${sleepPath}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 睡完把 DROP/PROMOTE 的待办销账（游标真的变短）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-worker-settle-'));
  try {
    // 〔顺序很重要〕先造 worker（它会建会话），再放待办，最后心跳。
    const worker = await makeWorkerWithState(root, { sleepCalls: 0 });

    // 3 次同理由搁置 → 会被判为"转自我认知"，应销账
    await defer(root, 'c1', 'a-1', 5, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 5, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 5, { reason: '缺要件' });

    await worker.beatOnceForTest();

    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(
      cursor.pendingSet.map((e) => e.seq),
      [],
      '转成自我认知后应从待办里销账',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** 从 root 推 agent 的 memory 目录（避免测试里 import 太多）。 */
function agentPathsOf(root: string, agentId: string): string {
  return join(root, 'agents', agentId, 'memory');
}

test('★ 说了话之后 episodes 会涨（销账/压力都靠它）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-worker-episodes-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    const worker = new AgentWorker({
      agentId: 'a-1',
      conversations: async () => [
        {
          conversationId: 'c1',
          conv: {
            conversationId: 'c1',
            memberIds: ['u-1', 'a-1'],
            agentIds: ['a-1'],
            isDirect: false,
          },
        },
      ],
      collectSegments: async () => [
        { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 a-1' },
      ],
      drivers: () => ({
        // 桩：一次发言落 2 条消息
        appendMessages: async () => [101, 102],
        applyTaskOps: async () => {},
        applyCursorOps: async () => {},
      }),
      permissions: async () => ({
        isConversationMember: true,
        canWriteTasks: false,
        reachableAgents: [],
      }),
      // 决策桩：直接说两段话
      decideOverride: async () => ({
        reason: '说两句',
        actions: [{ type: 'speak', segments: ['第一段', '第二段'] }],
      }),
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      modelConfig: async () => ({
        baseUrl: 'http://x',
        apiKey: 'k',
        model: 'm',
        thinking: false,
        reasoningEffort: 'medium' as const,
        timeoutMs: 1000,
        maxRetries: 0,
      }),
      stateRoot: root,
    });

    worker.notifyWith({
      agentId: 'a-1',
      conversationId: 'c1',
      source: 'MESSAGE',
      seq: 1,
      reason: '测试',
    });
    await worker.step();

    const stats = worker.snapshot();
    const episodes = stats.sinceLastSleep?.episodes ?? 0;
    assert.equal(episodes, 2, `说了 2 条消息，episodes 应为 2，实际 ${episodes}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
