/**
 * 同题抢答记忆的**接线**测试（第 63 轮遗留的接线）。
 *
 * ── 为什么这轮必须有它是端到端的 ──────────────────
 *
 * 第 63 轮写完了 `overlap-self.ts` 和 13 条测试，但**没接进 worker**——
 * 能力存在、走不到。这正是第 51 轮抽取犯过的同一个错误。
 *
 * ── 本组盯住四件事 ────────────────────────────────
 *
 * ① 我对同一 seq 发言 + 别人也发言过 → 真的产生 self 记忆
 * ② 我一个人发言 → 不产生（沉默/独占不是抢答）
 * ③ ★ 我先跑、别人还没发言 → 走不到（这不是 bug，是并发的不对称）
 * ④ ★ 记忆是 CANDIDATE，不立刻进提示（硬规则①）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentWorker } from '../src/worker.js';
import { InFlight } from '../src/peer-bus.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation } from '../src/conversation.js';
import { loadLedger } from '../src/memory-ledger.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-overlap-wire-'));
  await ensureAgentConfig(root, 'a-1');
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
    { actorId: 'a-2', kind: 'agent', role: 'member' },
  ]);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function makeWorker(root: string, agentId: string, inFlight: InFlight): AgentWorker {
  return new AgentWorker({
    agentId,
    conversations: async () => [
      {
        conversationId: 'c1',
        conv: {
          conversationId: 'c1',
          memberIds: ['u-1', 'a-1', 'a-2'],
          agentIds: [agentId],
          isDirect: false,
        },
      },
    ],
    collectSegments: async () => [
      { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 ' + agentId },
    ],
    drivers: () => ({
      // 桩：一次发言落 1 条消息
      appendMessages: async () => [100],
      applyTaskOps: async () => {},
      applyCursorOps: async () => {},
    }),
    permissions: async () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
    // 决策桩：直接说一段话
    decideOverride: async () => ({
      reason: '这个接口该用什么状态码',
      actions: [{ type: 'speak', segments: ['我觉得用 200'] }],
    }),
    persona: { name: agentId, description: 'x', abilities: [], boundaries: [] },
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

async function runOnce(w: AgentWorker, seq: number): Promise<void> {
  w.notifyWith({
    agentId: w.agentId,
    conversationId: 'c1',
    source: 'MESSAGE',
    seq,
    reason: '这个接口该用什么状态码',
  });
  await w.step();
}

// ══════════════════════════════════════════════════
// ① ★ 真的产生记忆
// ══════════════════════════════════════════════════

test('★ 我对同一条发言 + 别人也发言过 → 产生 SELF 记忆', async () => {
  const { root, cleanup } = await setup();
  try {
    const inFlight = new InFlight();
    // 模拟 a-2 先在这条上发过言
    inFlight.markSpoke('c1', 7, 'a-2');

    const w = makeWorker(root, 'a-1', inFlight);
    w.attachInFlight(inFlight);
    await runOnce(w, 7);

    const ledger = await loadLedger(root, 'a-1');
    const selfEntry = ledger.entries.find((e) => e.scope === 'SELF');
    assert.ok(
      selfEntry !== undefined,
      `应该产出 SELF 记忆，实际 ${JSON.stringify(ledger.entries.map((e) => e.key))}`,
    );
    assert.match(selfEntry?.canonicalText ?? '', /a-2/);
    assert.match(selfEntry?.canonicalText ?? '', /seq 7/);
  } finally {
    await cleanup();
  }
});

test('★ 产出的记忆是 CANDIDATE（硬规则①：不立刻进提示）', async () => {
  const { root, cleanup } = await setup();
  try {
    const inFlight = new InFlight();
    inFlight.markSpoke('c1', 7, 'a-2');
    const w = makeWorker(root, 'a-1', inFlight);
    w.attachInFlight(inFlight);
    await runOnce(w, 7);

    const ledger = await loadLedger(root, 'a-1');
    const selfEntry = ledger.entries.find((e) => e.scope === 'SELF');
    assert.equal(selfEntry?.status, 'CANDIDATE');
    assert.ok((selfEntry?.confidence ?? 1) <= 0.5);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② 不该产生的时候不产生
// ══════════════════════════════════════════════════

test('★ 只有我一个人发言 → 不产生记忆（独占回答是对的）', async () => {
  const { root, cleanup } = await setup();
  try {
    const inFlight = new InFlight();
    const w = makeWorker(root, 'a-1', inFlight);
    w.attachInFlight(inFlight);
    await runOnce(w, 9);

    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries.filter((e) => e.scope === 'SELF').length, 0);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 并发不对称（这不是 bug，但必须钉住）
// ══════════════════════════════════════════════════

test('★ 先跑的那个检测不到（别人还没发言）—— 并发不对称', async () => {
  // 〔为什么这条要钉住〕它看起来像 bug，但结构上无法避免：
  // 先跑完的 agent 那时别人确实还没发言。强行"等所有人跑完再统计"
  // 需要批次结束信号，会引入中央协调（§17 #1 否决）。
  // 效果：只有**后发言者**会产出这条记忆——一个人学到就够了。
  const { root, cleanup } = await setup();
  try {
    const inFlight = new InFlight();
    const first = makeWorker(root, 'a-1', inFlight);
    first.attachInFlight(inFlight);
    await runOnce(first, 11); // 先跑，没人发过言

    assert.equal(
      (await loadLedger(root, 'a-1')).entries.filter((e) => e.scope === 'SELF').length,
      0,
      '先跑者不该产出',
    );

    // 后跑的 a-2 能看到 a-1 的记录 → 它会产出
    const second = makeWorker(root, 'a-2', inFlight);
    second.attachInFlight(inFlight);
    await runOnce(second, 11);

    assert.ok(
      (await loadLedger(root, 'a-2')).entries.some((e) => e.scope === 'SELF'),
      '后跑者应该产出',
    );
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ 数据层
// ══════════════════════════════════════════════════

test('markSpoke / othersSpokeOn 正确区分自己与别人', () => {
  const f = new InFlight();
  f.markSpoke('c1', 3, 'a-1');
  f.markSpoke('c1', 3, 'a-2');
  assert.deepEqual(f.othersSpokeOn('c1', 3, 'a-1'), ['a-2']);
  assert.deepEqual(f.othersSpokeOn('c1', 3, 'a-9'), ['a-1', 'a-2']);
});

test('不同 seq / 会话不串', () => {
  const f = new InFlight();
  f.markSpoke('c1', 3, 'a-1');
  assert.deepEqual(f.othersSpokeOn('c2', 3, 'a-9'), []);
  assert.deepEqual(f.othersSpokeOn('c1', 4, 'a-9'), []);
});

test('pruneSpeakers 能清理过期 key（长期运行不涨内存）', () => {
  const f = new InFlight();
  f.markSpoke('c1', 1, 'a-1');
  f.markSpoke('c1', 2, 'a-2');
  const removed = f.pruneSpeakers(new Set(['c1#2']));
  assert.equal(removed, 1);
  assert.deepEqual(f.othersSpokeOn('c1', 1, 'x'), [], '已被清理');
  assert.deepEqual(f.othersSpokeOn('c1', 2, 'x'), ['a-2'], '保留下来的还在');
});

// ══════════════════════════════════════════════════
// ⑤ ★ 回归：话题必须来自消息内容
// ══════════════════════════════════════════════════

test('★ 记忆里的「话题」必须是消息原文，不是唤醒理由', async () => {
  // 〔为什么这条必须存在〕实测发现第一版用了 wake.reason，
  // 而它是唤醒路由生成的固定短语（"会话里有人说了一句，我看看要不要接"）。
  // 产出的记忆变成：
  //   "在群里被问到「会话里有人说了一句…」时，我和 a-code 都说了"
  // 这句话既不能指导行为也无法证伪——正是 §17 #34 否决的空话形状。
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { AgentWorker } = await import('../src/worker.js');
  const { InFlight } = await import('../src/peer-bus.js');
  const { ensureAgentConfig } = await import('../src/agent-state.js');
  const { createConversation } = await import('../src/conversation.js');
  const { appendMessage } = await import('../src/message.js');
  const { loadLedger } = await import('../src/memory-ledger.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-overlap-topic-'));
  try {
    await ensureAgentConfig(root, 'a-1');
    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
      { actorId: 'a-2', kind: 'agent', role: 'member' },
    ]);
    const msg = await appendMessage(root, 'c1', {
      actorId: 'u-1',
      kind: 'text',
      text: '接口失败时应该返回哪个错误码',
    });

    const inFlight = new InFlight();
    inFlight.markSpoke('c1', msg.seq, 'a-2');

    const w = new AgentWorker({
      agentId: 'a-1',
      conversations: async () => [
        {
          conversationId: 'c1',
          conv: { conversationId: 'c1', memberIds: ['u-1', 'a-1', 'a-2'], agentIds: ['a-1'], isDirect: false },
        },
      ],
      collectSegments: async () => [
        { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 a-1' },
      ],
      drivers: () => ({
        appendMessages: async () => [999],
        applyTaskOps: async () => {},
        applyCursorOps: async () => {},
      }),
      permissions: async () => ({
        isConversationMember: true,
        canWriteTasks: false,
        reachableAgents: [],
      }),
      decideOverride: async () => ({
        reason: '随便',
        actions: [{ type: 'speak', segments: ['我觉得用 400'] }],
      }),
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      modelConfig: async () => ({
        baseUrl: 'http://x', apiKey: 'k', model: 'm', thinking: false,
        reasoningEffort: 'medium' as const, timeoutMs: 1000, maxRetries: 0,
      }),
      stateRoot: root,
    });
    w.attachInFlight(inFlight);

    w.notifyWith({
      agentId: 'a-1',
      conversationId: 'c1',
      source: 'MESSAGE',
      seq: msg.seq,
      // 故意给一个"固定短语"式的理由——它不该进记忆
      reason: '会话里有人说了一句，我看看要不要接',
    });
    await w.step();

    const ledger = await loadLedger(root, 'a-1');
    const selfEntry = ledger.entries.find((e) => e.scope === 'SELF');
    assert.ok(selfEntry !== undefined, '应该产出记忆');
    const text = selfEntry?.canonicalText ?? '';
    assert.match(text, /错误码/, '话题应该是消息原文');
    assert.ok(
      !text.includes('我看看要不要接'),
      '不能把唤醒理由当成话题（那会产出无法证伪的空话）',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('读不到消息时 topic 为空，但仍能产出（不因缺原文而丢记忆）', async () => {
  // 〔为什么〕seq 可能指向已被清理或不存在的内容。
  // 这时宁可产出一条"（内容为空）"的记忆，也不要静默丢弃——
  // 丢弃会让"抢答"这个事实完全消失。
  const { detectOverlap } = await import('../src/overlap-self.js');
  const obs = detectOverlap({
    selfSpoke: true,
    selfId: 'a-1',
    seq: 5,
    conversationId: 'c1',
    topic: '',
    othersOnSameSeq: ['a-2'],
  });
  assert.ok(obs !== null);
});
