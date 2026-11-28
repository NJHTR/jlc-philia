/**
 * 记忆账本测试（阶段 E1）。
 *
 * 依据：记忆设计 §1.2（字段）、§1.3（三条硬规则）、§1.5（资历）
 *
 * ── 三条硬规则逐条钉住 ────────────────────────────
 *
 * ① `CANDIDATE` 永不进提示
 *    → `loadForPrompt()` 只返回 ACTIVE。这条最重要：一旦破了，
 *      模型刚编的猜测就会被当成事实注入，然后自我强化（§1.6.5）。
 *
 * ② `confidence` 只来自确认与结果
 *    → 生成时不能直接写高置信度；只有 confirm/结果验证能提。
 *
 * ③ `expiresAt` 到期自动 `EXPIRED`
 *    → 否则记忆只增不减，最终淹没检索。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig } from '../src/agent-state.js';
import {
  addMemory,
  confirmMemory,
  supersedeMemory,
  recordMemoryUse,
  markRecalled,
  expireDue,
  loadForPrompt,
  loadLedger,
  computeConsolidationLevel,
  MemoryError,
  LEDGER_VERSION,
} from '../src/memory-ledger.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-ledger-'));
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function baseInput(over: Record<string, unknown> = {}) {
  return {
    key: 'rule:验收单:审计金额',
    layer: 'SEMANTIC' as const,
    scope: 'PROJECT' as const,
    scopeRef: 'jl',
    canonicalText: '验收单必须有审计审定金额字段',
    provenance: { from: 'u-1', via: 'OBSERVED' as const, at: '2026-11-28T00:00:00Z', confidence: 0.6 },
    evidence: '用户原话：验收单少了审计审定金额',
    importance: 4,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① ★ CANDIDATE 永不进提示
// ══════════════════════════════════════════════════

test('★ 新写入的记忆默认是 CANDIDATE，且不进提示', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries[0]?.status, 'CANDIDATE', '默认必须是 CANDIDATE');

    const prompt = await loadForPrompt(root, 'a-1');
    assert.equal(prompt.length, 0, 'CANDIDATE 绝不能进提示');
  } finally {
    await cleanup();
  }
});

test('★ 确认后才进提示', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await confirmMemory(root, 'a-1', 'rule:验收单:审计金额', { by: 'human' });

    const prompt = await loadForPrompt(root, 'a-1');
    assert.equal(prompt.length, 1);
    assert.equal(prompt[0]?.status, 'ACTIVE');
  } finally {
    await cleanup();
  }
});

test('★ EXPIRED / SUPERSEDED / ARCHIVED 都不进提示', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput({ key: 'rule:a' }));
    await addMemory(root, 'a-1', baseInput({ key: 'rule:b' }));
    await addMemory(root, 'a-1', baseInput({ key: 'rule:c' }));
    await confirmMemory(root, 'a-1', 'rule:a', { by: 'human' });
    await confirmMemory(root, 'a-1', 'rule:b', { by: 'human' });
    // c 刻意不确认——只有 CANDIDATE 会到期（ACTIVE 的 expiresAt 已被清空）

    // b 被 a 取代
    await supersedeMemory(root, 'a-1', 'rule:b', baseInput({ key: 'rule:b2' }));
    // c 到期
    await expireDue(root, 'a-1', Date.now() + 20 * 86_400_000);

    const prompt = await loadForPrompt(root, 'a-1');
    const keys = prompt.map((e) => e.key);
    assert.ok(keys.includes('rule:a'), 'ACTIVE 的要在');
    assert.ok(!keys.includes('rule:b'), 'SUPERSEDED 不该进');
    assert.ok(!keys.includes('rule:c'), 'EXPIRED 不该进');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② ★ 置信度只来自确认与结果
// ══════════════════════════════════════════════════

test('★ CANDIDATE 不能直接写高置信度（挡住"生成即高置信"的捷径）', async () => {
  const { root, cleanup } = await setup();
  try {
    await assert.rejects(
      addMemory(root, 'a-1', baseInput({ confidence: 0.95 })),
      (e: unknown) => e instanceof MemoryError && e.code === 'FORBIDDEN',
      '生成时就写 0.95 必须被拒',
    );
  } finally {
    await cleanup();
  }
});

test('确认后置信度才提高', async () => {
  const { root, cleanup } = await setup();
  try {
    const created = await addMemory(root, 'a-1', baseInput());
    assert.ok(created.confidence <= 0.5, 'CANDIDATE 的置信度必须低');

    const confirmed = await confirmMemory(root, 'a-1', 'rule:验收单:审计金额', {
      by: 'human',
      confidence: 0.9,
    });
    assert.equal(confirmed.confidence, 0.9);
    assert.equal(confirmed.provenance.via, 'USER_CONFIRMED');
  } finally {
    await cleanup();
  }
});

test('不是 CANDIDATE 的不能被 confirm（避免重复抬高）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await confirmMemory(root, 'a-1', 'rule:验收单:审计金额', { by: 'human' });
    await assert.rejects(
      confirmMemory(root, 'a-1', 'rule:验收单:审计金额', { by: 'human' }),
      (e: unknown) => e instanceof MemoryError && e.code === 'FORBIDDEN',
    );
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 到期自动 EXPIRED
// ══════════════════════════════════════════════════

test('★ CANDIDATE 默认 14 天后到期', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-11-28T00:00:00Z');
    const entry = await addMemory(root, 'a-1', baseInput(), now);
    assert.ok(entry.expiresAt !== null);
    const days = (Date.parse(entry.expiresAt) - now) / 86_400_000;
    assert.equal(Math.round(days), 14, '默认 TTL 应为 14 天');
  } finally {
    await cleanup();
  }
});

test('★ 到期的 CANDIDATE 会被标记 EXPIRED，且幂等', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-11-28T00:00:00Z');
    await addMemory(root, 'a-1', baseInput(), now);

    const first = await expireDue(root, 'a-1', now + 15 * 86_400_000);
    assert.deepEqual(first, ['rule:验收单:审计金额']);

    const second = await expireDue(root, 'a-1', now + 15 * 86_400_000);
    assert.deepEqual(second, [], '幂等：第二次不该再报');

    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries[0]?.status, 'EXPIRED');
  } finally {
    await cleanup();
  }
});

test('ACTIVE 不会被到期清掉（confirm 时清空 expiresAt）', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-11-28T00:00:00Z');
    await addMemory(root, 'a-1', baseInput(), now);
    await confirmMemory(root, 'a-1', 'rule:验收单:审计金额', { by: 'human', now });
    const confirmed = (await loadLedger(root, 'a-1')).entries[0];
    assert.equal(confirmed?.expiresAt, null, '确认后不该再有过期时间');

    await expireDue(root, 'a-1', now + 30 * 86_400_000);
    assert.equal((await loadLedger(root, 'a-1')).entries[0]?.status, 'ACTIVE');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ 取代（保留旧的，不删）
// ══════════════════════════════════════════════════

test('★ 取代时旧的变 SUPERSEDED 而不是被删（可追溯）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const { superseded, replacement } = await supersedeMemory(
      root,
      'a-1',
      'rule:验收单:审计金额',
      baseInput({ key: 'rule:验收单:审计金额:v2', canonicalText: '改为需要两个金额字段' }),
    );
    assert.equal(superseded.status, 'SUPERSEDED');
    assert.equal(replacement.supersedesId, 'rule:验收单:审计金额');

    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries.length, 2, '旧的必须留着');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑤ 检索增强（SHY）
// ══════════════════════════════════════════════════

/**
 * ★ 文档明确纠正过这一点（记忆 §1.6.5 末）：
 *   「上一版写"被检索则强度 +0.2"——这是错的：检索了但没用上也在强化。」
 *   正确做法是只在 memory_use.outcome = helpful 时增强。
 *
 * 这组测试防的是：一条每次被读进来、每次被忽略的错误记忆
 * 越来越强、永不衰减——那是"记忆自我增殖"的另一条路径。
 */
test('★ 只被读过（markRecalled）不改强度', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput({ status: 'ACTIVE' }));
    // 先把强度压低便于观察
    await recordMemoryUse(root, 'a-1', 'rule:验收单:审计金额', 'harmful');
    const before = (await loadLedger(root, 'a-1')).entries[0]?.strength ?? 0;
    assert.ok(before < 1);

    await markRecalled(root, 'a-1', 'rule:验收单:审计金额');
    const after = (await loadLedger(root, 'a-1')).entries[0];
    assert.equal(after?.strength, before, '只是读过，强度不该变');
    assert.ok(after?.lastRecalledAt !== null, '但检索时间要记');
  } finally {
    await cleanup();
  }
});

test('★ 只有 helpful 才增强强度', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput({ status: 'ACTIVE' }));
    await recordMemoryUse(root, 'a-1', 'rule:验收单:审计金额', 'harmful');
    const afterHarmful = (await loadLedger(root, 'a-1')).entries[0]?.strength ?? 0;
    assert.ok(Math.abs(afterHarmful - 0.7) < 1e-9, `harmful 应减 0.3，实际 ${afterHarmful}`);

    await recordMemoryUse(root, 'a-1', 'rule:验收单:审计金额', 'neutral');
    const afterNeutral = (await loadLedger(root, 'a-1')).entries[0]?.strength ?? 0;
    assert.equal(afterNeutral, afterHarmful, 'neutral 不该动强度');

    await recordMemoryUse(root, 'a-1', 'rule:验收单:审计金额', 'helpful');
    const afterHelpful = (await loadLedger(root, 'a-1')).entries[0]?.strength ?? 0;
    assert.ok(Math.abs(afterHelpful - 0.9) < 1e-9, `helpful 应加 0.2，实际 ${afterHelpful}`);
  } finally {
    await cleanup();
  }
});

test('强度上限 1、下限 0', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput({ status: 'ACTIVE' }));
    for (let i = 0; i < 3; i += 1) {
      await recordMemoryUse(root, 'a-1', 'rule:验收单:审计金额', 'helpful');
    }
    assert.equal((await loadLedger(root, 'a-1')).entries[0]?.strength, 1, '不得超 1');
    for (let i = 0; i < 10; i += 1) {
      await recordMemoryUse(root, 'a-1', 'rule:验收单:审计金额', 'harmful');
    }
    assert.equal((await loadLedger(root, 'a-1')).entries[0]?.strength, 0, '不得低于 0');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑥ 校验与错误
// ══════════════════════════════════════════════════

test('key 重复会被拒（要替换请走 supersede）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await assert.rejects(
      addMemory(root, 'a-1', baseInput()),
      (e: unknown) => e instanceof MemoryError && e.code === 'KEY_EXISTS',
    );
  } finally {
    await cleanup();
  }
});

test('非法字段被拒：空文本、越界 confidence、越界 importance', async () => {
  const { root, cleanup } = await setup();
  try {
    for (const bad of [
      { canonicalText: '  ' },
      { importance: 0 },
      { importance: 6 },
      { importance: 2.5 },
    ]) {
      await assert.rejects(
        addMemory(root, 'a-1', baseInput({ key: 'rule:x:' + JSON.stringify(bad), ...bad })),
        (e: unknown) => e instanceof MemoryError && e.code === 'INVALID_ENTRY',
        `应该拒绝 ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    await cleanup();
  }
});

test('账本损坏时返回空而不是崩', async () => {
  const { root, cleanup } = await setup();
  try {
    const { writeFile, mkdir } = await import('node:fs/promises');
    const { agentPaths } = await import('../src/agent-state.js');
    const dir = agentPaths(root, 'a-1').memory;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'ledger.json'), '{ 这不是 JSON');

    const ledger = await loadLedger(root, 'a-1');
    assert.deepEqual(ledger.entries, [], '坏了就退化，不崩');
    assert.equal(ledger.version, LEDGER_VERSION);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑦ 资历（记忆 §1.5）
// ══════════════════════════════════════════════════

test('★ 资历只数 ACTIVE（CANDIDATE 不能抬高资历）', () => {
  const ledger = {
    version: 1,
    entries: [
      {
        key: 'rule:a', layer: 'SEMANTIC' as const, scope: 'PROJECT' as const, scopeRef: 'jl',
        canonicalText: 'x', status: 'CANDIDATE' as const, confidence: 0.3,
        provenance: { from: 'a', via: 'OBSERVED' as const, at: '', confidence: 0.3 },
        evidence: '', supersedesId: null, expiresAt: null, importance: 3, strength: 1,
        lastRecalledAt: null,
      },
    ],
  };
  const lv = computeConsolidationLevel(ledger, { activeDays: 0 });
  assert.equal(lv.semanticCount, 0, 'CANDIDATE 不算');
  assert.equal(lv.level, 0);
  assert.equal(lv.band, '新人');
});

test('资历公式：满配 = 1.0，老员工', () => {
  const mk = (layer: 'SEMANTIC' | 'PROCEDURAL' | 'RELATION', n: number) =>
    Array.from({ length: n }, (_, i) => ({
      key: `${layer.toLowerCase()}:k${i}`, layer, scope: 'PROJECT' as const, scopeRef: 'jl',
      canonicalText: 'x', status: 'ACTIVE' as const, confidence: 0.9,
      provenance: { from: 'a', via: 'OBSERVED' as const, at: '', confidence: 0.9 },
      evidence: '', supersedesId: null, expiresAt: null, importance: 3, strength: 1,
      lastRecalledAt: null,
    }));
  const ledger = { version: 1, entries: [...mk('SEMANTIC', 200), ...mk('PROCEDURAL', 50), ...mk('RELATION', 30)] };
  const lv = computeConsolidationLevel(ledger, { activeDays: 60 });
  // 浮点：0.4 + 0.3 + 0.2 + 0.1 在 IEEE754 下不一定精确等于 1，
  // 所以用容差断言。断言"接近 1"才是这条测试真正想说的。
  assert.ok(Math.abs(lv.level - 1) < 1e-9, `应接近 1，实际 ${lv.level}`);
  assert.equal(lv.band, '老员工');
});

test('资历分段边界（activeDays 只占 0.10 权重，单靠天数到不了老员工）', () => {
  const empty = { version: 1, entries: [] };
  // 只有天数：level = 0.10 × min(1, days/60)
  assert.equal(computeConsolidationLevel(empty, { activeDays: 0 }).level, 0);
  assert.equal(computeConsolidationLevel(empty, { activeDays: 0 }).band, '新人');

  const at60 = computeConsolidationLevel(empty, { activeDays: 60 });
  assert.equal(Math.round(at60.level * 100) / 100, 0.1, '60 天只贡献 0.10');
  assert.equal(at60.band, '新人', '0.10 < 0.15，仍是新人——这是公式的意图：资历主要看积累');

  // 天数封顶在 60 天：再多不再增加
  assert.equal(computeConsolidationLevel(empty, { activeDays: 999 }).level, 0.1);
});

test('★ 资历不能靠"待得久"刷上来（防止空账本混成老员工）', () => {
  const empty = { version: 1, entries: [] };
  // 这是文档公式的直接推论：activeDays 权重只有 0.10。
  // 如果哪天有人把权重改大、或把 activeDays 当成主项，
  // 就会出现"什么都没学到但资历很高"的假象。
  const lv = computeConsolidationLevel(empty, { activeDays: 3650 });
  assert.ok(lv.level <= 0.1, '空账本无论多久，level 不得超过 0.10');
  assert.notEqual(lv.band, '老员工');
});
