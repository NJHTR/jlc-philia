/**
 * 「反复搁置 → 自我认知」测试。
 *
 * 依据：协作 §9.1（「反复搁置的变成自我认知」）、
 *       协作 §17 #34（否决"自由形式总结"，会产出不可证伪的空话）
 *
 * ── 这组测试的核心问题 ────────────────────────────
 *
 * 用户最早说的是：「自我认知 = 我这个人做事谨慎（内部状态，难证伪）」
 * 我说要"两个都要"，但同时必须让自我认知**可证伪**。
 *
 * 这里的做法是：**claim 写可观察的行为，不写人格。**
 *   ✅ "遇到「缺要件」这类请求时，我会连续搁置 3 次"
 *   ❌ "我这个人不够果断"
 *
 * 第二句既不能被推翻，也不能指导行为。第一句两者都能。
 * 本组测试就是钉住这个区别。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { repeatedDeferToCandidate, type PendingItem } from '../src/memory-decay.js';
import { reviewCandidate } from '../src/memory-extract.js';

function item(over: Partial<PendingItem> = {}): PendingItem {
  return {
    seq: 47,
    conversationId: 'c1',
    deferCount: 3,
    lastReason: '缺要件',
    since: '2026-11-28T10:00:00Z',
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① ★ 形状：可证伪、非人格
// ══════════════════════════════════════════════════

test('★ claim 写的是可观察的行为，不是人格断言', () => {
  const c = repeatedDeferToCandidate(item());
  // 具体的请求类型与次数都在
  assert.match(c.claim, /缺要件/);
  assert.match(c.claim, /3 次/);
  // 不能出现人格词
  const personality = ['谨慎', '果断', '认真', '负责', '细心', '懒', '拖延'];
  for (const w of personality) {
    assert.ok(!c.claim.includes(w), `claim 不该出现人格词「${w}」`);
  }
});

test('★ falsifiable 给出具体反例（不是把 claim 抄一遍）', () => {
  const c = repeatedDeferToCandidate(item());
  assert.match(c.falsifiable, /当轮就给出了明确结论/);
  assert.notEqual(c.falsifiable.replace(/\s/g, ''), c.claim.replace(/\s/g, ''));
});

test('★ 通过 E2 的实际审查（不是自说自话）', () => {
  // 〔为什么这条重要〕如果它过不了自己的审查，那这条规则就是死代码。
  const review = reviewCandidate(repeatedDeferToCandidate(item()), () => true);
  assert.equal(review, null, `不该被拒：${review?.code} ${review?.message}`);
});

test('★ shield 五段全部填满', () => {
  const c = repeatedDeferToCandidate(item());
  for (const key of ['symptom', 'cause', 'fix', 'verification', 'stopRule'] as const) {
    assert.ok(c.selfShield[key].trim() !== '', `${key} 不能为空`);
  }
});

test('★ 没有理由时也不编造（claim 仍然具体）', () => {
  const c = repeatedDeferToCandidate(item({ lastReason: '' }));
  assert.match(c.claim, /3 次/);
  assert.match(c.claim, /没有给出明确结论/);
  // 不应变成空话
  assert.ok(!/要注意|要认真/.test(c.claim));
});

// ══════════════════════════════════════════════════
// ② 分类正确
// ══════════════════════════════════════════════════

test('★ 归到 self / SELF / SEMANTIC（三分法里的"自我认知"）', () => {
  const c = repeatedDeferToCandidate(item());
  assert.equal(c.category, 'self');
  assert.equal(c.scope, 'SELF');
  assert.equal(c.layer, 'SEMANTIC');
});

test('★ 证据是 wake 而不是 message（来源是行为事实，不是某句话）', () => {
  // 〔为什么这条重要〕这条认知的来源是"我三次都没接"这个事实，
  // 不是"某人说了什么"。用 message 证据会误导人以为因果在别人身上。
  const c = repeatedDeferToCandidate(item());
  assert.equal(c.evidence[0]?.kind, 'wake');
  assert.equal(c.evidence[0]?.decision, 'WAIT');
});

test('置信度不超过 0.5（候选不能自带高置信）', () => {
  assert.ok(repeatedDeferToCandidate(item()).confidence <= 0.5);
});

// ══════════════════════════════════════════════════
// ③ ★ 端到端：反复搁置真的变成 self 记忆
// ══════════════════════════════════════════════════

test('★ 端到端：worker 睡眠后 self/ 目录里真的有记忆', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { AgentWorker } = await import('../src/worker.js');
  const { ensureAgentConfig, agentPaths } = await import('../src/agent-state.js');
  const { createConversation, defer, loadCursor } = await import('../src/conversation.js');
  const { loadLedger } = await import('../src/memory-ledger.js');

  const root = await mkdtemp(path.join(os.tmpdir(), 'jlc-self-e2e-'));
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

    // 搁置三次（同理由）→ 应转自我认知
    await defer(root, 'c1', 'a-1', 47, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 47, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 47, { reason: '缺要件' });

    await worker.beatOnceForTest();

    const ledger = await loadLedger(root, 'a-1');
    const selfEntry = ledger.entries.find((e) => e.scope === 'SELF');
    assert.ok(selfEntry !== undefined, `账本里应该有 SELF 记忆，实际 ${JSON.stringify(ledger.entries.map((e) => e.key))}`);
    assert.equal(selfEntry?.status, 'CANDIDATE', '抽出来的都是候选');
    assert.match(selfEntry?.canonicalText ?? '', /搁置/);

    // self/ 目录里有详情文件
    const selfDir = path.join(agentPaths(root, 'a-1').memory, 'self');
    assert.ok(fs.existsSync(selfDir), 'self/ 目录该存在');
    const files = fs.readdirSync(selfDir);
    assert.ok(files.length > 0, `self/ 里应该有文件，实际 ${JSON.stringify(files)}`);

    // 待办已销账
    assert.deepEqual(
      (await loadCursor(root, 'c1', 'a-1')).pendingSet.map((e) => e.seq),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('只搁置一次的不产生 self 记忆', async () => {
  const os = await import('node:os');
  const path = await import('node:path');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { AgentWorker } = await import('../src/worker.js');
  const { ensureAgentConfig } = await import('../src/agent-state.js');
  const { createConversation, defer } = await import('../src/conversation.js');
  const { loadLedger } = await import('../src/memory-ledger.js');

  const root = await mkdtemp(path.join(os.tmpdir(), 'jlc-self-once-'));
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
          conv: { conversationId: 'c1', memberIds: ['u-1', 'a-1'], agentIds: ['a-1'], isDirect: false },
        },
      ],
      collectSegments: async () => [
        { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 a-1' },
      ],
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
        baseUrl: 'http://x', apiKey: 'k', model: 'm', thinking: false,
        reasoningEffort: 'medium' as const, timeoutMs: 1000, maxRetries: 0,
      }),
      stateRoot: root,
    });

    await defer(root, 'c1', 'a-1', 9, { reason: '忙' });
    await worker.beatOnceForTest();

    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries.filter((e) => e.scope === 'SELF').length, 0, '一次搁置不该下人格判断');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
