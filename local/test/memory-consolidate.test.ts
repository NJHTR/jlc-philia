/**
 * Phase 2 巩固测试（阶段 E3）。
 *
 * 依据：记忆 §1.6.7（产出与审计链）、§1.6.5（防护线②、晋升路径）
 *
 * ── 本组盯住四件事 ────────────────────────────────
 *
 * ① **冲突不覆盖**：新规律与已有 ACTIVE 矛盾 → 不改旧记忆、写冲突记录。
 *    文档理由：「"最新"不等于"最对"，可能昨天的样本就是个异常。」
 *
 * ② **晋升路径②（独立复现 N=3）**：解决文档指出的死锁
 *    ——「CANDIDATE 永不进提示 → 永远没机会被使用 → 永远不能晋升」。
 *
 * ③ **索引 ≤ 200 行 / 25KB，超限不拒绝写入而是要求重写**。
 *
 * ④ **审计链**：每条记忆能追溯到 sleepId。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig, agentPaths } from '../src/agent-state.js';
import {
  consolidate,
  looksConflicting,
  renderIndex,
  checkIndex,
  detailPathFor,
  INDEX_MAX_LINES,
} from '../src/memory-consolidate.js';
import {
  addMemory,
  confirmMemory,
  loadLedger,
  loadForPrompt,
  recordReproduction,
  REPRODUCTION_THRESHOLD,
} from '../src/memory-ledger.js';
import type { MemoryCandidate } from '../src/memory-extract.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-consolidate-'));
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function candidate(over: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    category: 'rule',
    claim: '验收单缺少审计审定金额字段时，甲方会退回',
    falsifiable: '若出现缺该字段但未被退回的验收单，则本条为假',
    layer: 'SEMANTIC',
    scope: 'PROJECT',
    scopeRef: 'jl',
    evidence: [
      {
        kind: 'message',
        conversationId: 'q1',
        seq: 12,
        messageHash: 'sha256:aa',
        excerpt: '验收单少了审计审定金额',
      },
    ],
    surprise: 0.8,
    confidence: 0.3,
    importance: 4,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① ★ 冲突检测：不覆盖
// ══════════════════════════════════════════════════

test('★ 明确否定判为冲突', () => {
  assert.equal(
    looksConflicting('验收单必须有审计审定金额字段', '验收单不必有审计审定金额字段'),
    true,
  );
  assert.equal(looksConflicting('可以改工作区文件', '不可以改工作区文件'), true);
});

test('只有数字不同、其余相同 → 冲突', () => {
  assert.equal(looksConflicting('单条消息上限是 64KB', '单条消息上限是 32KB'), true);
});

test('不同主题不算冲突（宁可漏判也不误判）', () => {
  // 〔为什么保守〕误判冲突会反复打扰人，人开始无视提问后就没人校准了。
  assert.equal(looksConflicting('验收单需要审计金额', '任务板需要 revision 校验'), false);
  assert.equal(looksConflicting('同一句话', '同一句话'), false);
});

test('★ 巩固时遇到冲突：不改旧记忆，写冲突记录，候选不入账本', async () => {
  const { root, cleanup } = await setup();
  try {
    // 先放一条已确认的记忆
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:old',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '验收单必须有审计审定金额字段',
      provenance: { from: 'u-1', via: 'USER_CONFIRMED', at: '', confidence: 0.9 },
      evidence: '用户确认',
      importance: 4,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const result = await consolidate({
      root,
      agentId: 'a-1',
      candidates: [candidate({ claim: '验收单不必有审计审定金额字段' })],
      episodeSeqs: [12],
      inputSetHash: 'sha256:input',
    });

    assert.equal(result.conflicts.length, 1, '应该记一条冲突');
    assert.equal(result.added.length, 0, '冲突的候选不该入账本');

    // 旧记忆保持不变
    const ledger = await loadLedger(root, 'a-1');
    const old = ledger.entries.find((e) => e.key === 'semantic:rule:old');
    assert.equal(old?.canonicalText, '验收单必须有审计审定金额字段', '旧记忆不能被改');
    assert.equal(old?.status, 'ACTIVE');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② ★ 晋升路径：独立复现 N=3
// ══════════════════════════════════════════════════

test(`★ 独立复现 ${REPRODUCTION_THRESHOLD} 次后自动晋升 ACTIVE（解决死锁）`, async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:x',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '验收单缺字段会被退回',
      provenance: { from: 'q1', via: 'CONSOLIDATED', at: '', confidence: 0.3 },
      evidence: 'q1#1',
      importance: 3,
    });

    // 初始是 CANDIDATE，不进提示
    assert.equal((await loadForPrompt(root, 'a-1')).length, 0);

    // 第 1 次复现
    const r1 = await recordReproduction(root, 'a-1', 'semantic:rule:x', 'q2#7');
    assert.equal(r1?.promoted, false);
    // 第 2 次
    const r2 = await recordReproduction(root, 'a-1', 'semantic:rule:x', 'q3#9');
    assert.equal(r2?.promoted, false);
    // 第 3 次 → 晋升
    const r3 = await recordReproduction(root, 'a-1', 'semantic:rule:x', 'q4#3');
    assert.equal(r3?.promoted, true, `第 ${REPRODUCTION_THRESHOLD} 次复现应晋升`);

    assert.equal((await loadForPrompt(root, 'a-1')).length, 1, '晋升后进提示');
  } finally {
    await cleanup();
  }
});

test('★ 同一条证据不能算两次复现（否则退化成重读自己）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:y',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '某个断言',
      provenance: { from: 'q1', via: 'CONSOLIDATED', at: '', confidence: 0.3 },
      evidence: 'q1#1',
      importance: 3,
    });

    for (let i = 0; i < 10; i += 1) {
      const r = await recordReproduction(root, 'a-1', 'semantic:rule:y', 'q2#7');
      assert.equal(r?.promoted, false, '重复证据不该推动晋升');
    }
    const entry = (await loadLedger(root, 'a-1')).entries[0];
    assert.equal(entry?.status, 'CANDIDATE');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ 索引渲染与超限
// ══════════════════════════════════════════════════

test('索引格式：一行一条，带详情链接', () => {
  const text = renderIndex([
    {
      key: 'semantic:rule:验收单-审计金额',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '验收单必须有审计金额',
      status: 'ACTIVE',
      confidence: 0.8,
      provenance: { from: 'u', via: 'USER_CONFIRMED', at: '', confidence: 0.8 },
      evidence: 'e',
      supersedesId: null,
      expiresAt: null,
      importance: 4,
      strength: 1,
      lastRecalledAt: null,
    },
  ]);
  assert.match(text, /# Memory Index/);
  assert.match(text, /- \[semantic:rule:验收单-审计金额\]\(rule\/验收单-审计金额\.md\)/);
});

test('详情路径按类别分目录（三分法的目录即证据等级）', () => {
  // 目录名本身就是"这条记忆的证据来自哪里"：
  //   person/ ← 关于某个人的偏好
  //   self/   ← 关于我自己的失误
  //   rule/   ← 关于项目/世界的事实
  assert.equal(detailPathFor('relation:preference:发函先问'), 'person/发函先问.md');
  assert.equal(detailPathFor('semantic:self:赶工漏检'), 'self/赶工漏检.md');
  assert.equal(detailPathFor('semantic:rule:x'), 'rule/x.md');
});

test(`★ 索引超 ${INDEX_MAX_LINES} 行：不拒绝写入，但要求重写`, async () => {
  const { root, cleanup } = await setup();
  try {
    const entries = Array.from({ length: INDEX_MAX_LINES + 10 }, (_, i) => ({
      key: `semantic:rule:k${i}`,
      layer: 'SEMANTIC' as const,
      scope: 'PROJECT' as const,
      scopeRef: 'jl',
      canonicalText: `第 ${i} 条`,
      status: 'ACTIVE' as const,
      confidence: 0.8,
      provenance: { from: 'u', via: 'USER_CONFIRMED' as const, at: '', confidence: 0.8 },
      evidence: 'e',
      supersedesId: null,
      expiresAt: null,
      importance: 3,
      strength: 1,
      lastRecalledAt: null,
    }));
    const check = checkIndex(renderIndex(entries));
    assert.equal(check.ok, false);
    assert.ok(check.advice !== undefined, '超限要给出"重写索引"的提示');
    assert.match(check.advice, /重写索引/);
    void root;
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ 审计链
// ══════════════════════════════════════════════════

test('★ 巩固产出可追溯的 sleepId + 索引 + 详情 + 睡眠记录', async () => {
  const { root, cleanup } = await setup();
  try {
    const result = await consolidate({
      root,
      agentId: 'a-1',
      candidates: [candidate()],
      episodeSeqs: [12, 15],
      inputSetHash: 'sha256:input',
      now: Date.parse('2026-11-28T10:00:00Z'),
    });

    assert.equal(result.added.length, 1, '候选应入账本');
    assert.ok(result.sleepId.startsWith('s-'), 'sleepId 形状');

    const dir = agentPaths(root, 'a-1').memory;
    const index = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    assert.match(index, /# Memory Index/);
    assert.match(index, /验收单缺少审计审定金额/);

    const sleep = JSON.parse(await readFile(join(dir, 'sleep', `${result.sleepId}.json`), 'utf8')) as {
      inputSet: { episodeSeqs: number[]; hash: string };
      extracted: unknown[];
      promptVersion: string;
    };
    assert.deepEqual(sleep.inputSet.episodeSeqs, [12, 15], '审计要留输入窗口');
    assert.equal(sleep.inputSet.hash, 'sha256:input');
    assert.equal(sleep.extracted.length, 1);
    assert.equal(sleep.promptVersion, 'consolidate-v1');

    const detail = await readFile(join(dir, detailPathFor(result.added[0] ?? '')), 'utf8');
    assert.match(detail, new RegExp(result.sleepId), '详情里要能追到 sleepId');
  } finally {
    await cleanup();
  }
});

test('★ 空候选也记一次睡眠（"今天没学到什么"是合法结果）', async () => {
  const { root, cleanup } = await setup();
  try {
    const result = await consolidate({
      root,
      agentId: 'a-1',
      candidates: [],
      episodeSeqs: [],
      inputSetHash: 'sha256:empty',
    });
    assert.equal(result.added.length, 0);
    const dir = agentPaths(root, 'a-1').memory;
    const index = await readFile(join(dir, 'MEMORY.md'), 'utf8');
    assert.match(index, /# Memory Index/, '索引文件仍要存在（哪怕是空的）');
  } finally {
    await cleanup();
  }
});

test('巩固时入账的都是 CANDIDATE（硬规则③）', async () => {
  const { root, cleanup } = await setup();
  try {
    await consolidate({
      root,
      agentId: 'a-1',
      candidates: [candidate()],
      episodeSeqs: [1],
      inputSetHash: 'h',
    });
    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries[0]?.status, 'CANDIDATE');
    assert.equal((await loadForPrompt(root, 'a-1')).length, 0, '巩固产出的不进提示');
  } finally {
    await cleanup();
  }
});

test('巩固时到期清理会执行（硬规则③）', async () => {
  const { root, cleanup } = await setup();
  try {
    const past = Date.parse('2026-01-01T00:00:00Z');
    await addMemory(
      root,
      'a-1',
      {
        key: 'semantic:rule:stale',
        layer: 'SEMANTIC',
        scope: 'PROJECT',
        scopeRef: 'jl',
        canonicalText: '很旧的猜测',
        provenance: { from: 'q', via: 'CONSOLIDATED', at: '', confidence: 0.3 },
        evidence: 'e',
        importance: 2,
      },
      past,
    );
    const result = await consolidate({
      root,
      agentId: 'a-1',
      candidates: [],
      episodeSeqs: [],
      inputSetHash: 'h',
      now: past + 30 * 86_400_000,
    });
    assert.deepEqual(result.expired, ['semantic:rule:stale']);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑤ 装配接线
// ══════════════════════════════════════════════════

test('★ ACTIVE 记忆会出现在装配的上下文里', async () => {
  const { root, cleanup } = await setup();
  try {
    const { createConversation } = await import('../src/conversation.js');
    const { appendMessage } = await import('../src/message.js');
    const { collectSegments } = await import('../src/agent-chat.js');

    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:known',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '验收单必须有审计审定金额字段',
      provenance: { from: 'u-1', via: 'USER_CONFIRMED', at: '', confidence: 0.9 },
      evidence: '用户确认',
      importance: 5,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '看下验收单' });
    const segments = await collectSegments(root, 'c1', { seq: m.seq, source: 'MESSAGE' }, 'a-1');
    const mem = segments.find((s) => s.id === 'memory');
    assert.ok(mem !== undefined, '装配里应该有记忆段');
    assert.match(mem.text, /验收单必须有审计审定金额字段/);
  } finally {
    await cleanup();
  }
});

test('★ CANDIDATE 不会出现在装配里（硬规则①的端到端验证）', async () => {
  const { root, cleanup } = await setup();
  try {
    const { createConversation } = await import('../src/conversation.js');
    const { appendMessage } = await import('../src/message.js');
    const { collectSegments } = await import('../src/agent-chat.js');

    await createConversation(root, 'c1', [
      { actorId: 'u-1', kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:guess',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '我猜验收单要两个月才退回',
      provenance: { from: 'q', via: 'CONSOLIDATED', at: '', confidence: 0.3 },
      evidence: 'e',
      importance: 5,
    });

    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '看下验收单' });
    const segments = await collectSegments(root, 'c1', { seq: m.seq, source: 'MESSAGE' }, 'a-1');
    assert.equal(segments.find((s) => s.id === 'memory'), undefined, 'CANDIDATE 不该进装配');
  } finally {
    await cleanup();
  }
});
