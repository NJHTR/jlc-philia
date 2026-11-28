/**
 * 睡眠测试（补齐 E4 的"谁来跑"）。
 *
 * 依据：记忆 §1.6.2（触发）、§1.6.3（五阶段）、
 *       「睡眠必须是可恢复的批处理」、§1.6.6（SHY）
 *
 * ── 本组盯住四件事 ────────────────────────────────
 *
 * ① **压力公式照抄文档**，且**必须包含 unresolvedPending**
 *    文档理由：「悬而未决的东西最占心理带宽」。
 *
 * ② **四个触发条件**（压力 / 节律 / 空闲 / 手动）都能命中。
 *
 * ③ ★ **维护真的落盘**：归档、删除、待办整理都写进账本与文件。
 *    E4 时只算不写，这是本轮的实质进展。
 *
 * ④ ★ **可恢复**：checkpoint 记录每阶段，且记录里能看出跑到哪了。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig, agentPaths } from '../src/agent-state.js';
import { addMemory, loadLedger } from '../src/memory-ledger.js';
import {
  sleepPressure,
  shouldSleep,
  runSleep,
  applyMaintenance,
  loadLastSleep,
} from '../src/memory-sleep.js';
import type { PendingItem } from '../src/memory-decay.js';

const DAY = 86_400_000;

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-sleep-'));
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function pendingItem(over: Partial<PendingItem> = {}): PendingItem {
  return {
    seq: 1,
    conversationId: 'c1',
    deferCount: 1,
    lastReason: '',
    since: '2026-01-01T00:00:00Z',
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① 压力公式
// ══════════════════════════════════════════════════

test('★ 压力公式照文档：0.5×episodes/60 + 0.3×decisions/40 + 0.2×pending/10', () => {
  // 满配 = 1
  assert.equal(sleepPressure({ newEpisodes: 60, newDecisions: 40, unresolvedPending: 10 }), 1);
  // 各分量单算
  assert.ok(Math.abs(sleepPressure({ newEpisodes: 60, newDecisions: 0, unresolvedPending: 0 }) - 0.5) < 1e-9);
  assert.ok(Math.abs(sleepPressure({ newEpisodes: 0, newDecisions: 40, unresolvedPending: 0 }) - 0.3) < 1e-9);
  assert.ok(Math.abs(sleepPressure({ newEpisodes: 0, newDecisions: 0, unresolvedPending: 10 }) - 0.2) < 1e-9);
});

test('★ 悬而未决的待办必须计入压力（文档：它最占心理带宽）', () => {
  const withoutPending = sleepPressure({ newEpisodes: 10, newDecisions: 5, unresolvedPending: 0 });
  const withPending = sleepPressure({ newEpisodes: 10, newDecisions: 5, unresolvedPending: 10 });
  assert.ok(withPending > withoutPending, '待办多应该压力更大');
  assert.ok(Math.abs(withPending - withoutPending - 0.2) < 1e-9);
});

test('压力封顶 1、下限 0', () => {
  assert.equal(sleepPressure({ newEpisodes: 999, newDecisions: 999, unresolvedPending: 999 }), 1);
  assert.equal(sleepPressure({ newEpisodes: -5, newDecisions: -5, unresolvedPending: -5 }), 0);
});

// ══════════════════════════════════════════════════
// ② 四个触发条件
// ══════════════════════════════════════════════════

test('★ 压力 > 0.7 → 入睡', () => {
  const d = shouldSleep({
    pressure: { newEpisodes: 60, newDecisions: 40, unresolvedPending: 10 },
    lastSleepAt: new Date(Date.now() - 3_600_000).toISOString(),
    now: Date.now(),
    idle: false,
  });
  assert.equal(d.shouldSleep, true);
  assert.equal(d.trigger, 'PRESSURE');
});

test('★ 距上次睡眠 > 20 小时 → 入睡（节律）', () => {
  const now = Date.parse('2026-11-28T10:00:00Z');
  const d = shouldSleep({
    pressure: { newEpisodes: 0, newDecisions: 0, unresolvedPending: 0 },
    lastSleepAt: new Date(now - 21 * 3_600_000).toISOString(),
    now,
    idle: false,
  });
  assert.equal(d.shouldSleep, true);
  assert.equal(d.trigger, 'RHYTHM');
});

test('★ 空闲且压力 > 0.3 → 入睡（趁闲着整理）', () => {
  const now = Date.parse('2026-11-28T10:00:00Z');
  const d = shouldSleep({
    pressure: { newEpisodes: 30, newDecisions: 0, unresolvedPending: 0 }, // 0.25? 需 >0.3
    lastSleepAt: new Date(now - 3_600_000).toISOString(),
    now,
    idle: true,
  });
  // 30/60*0.5 = 0.25 < 0.3 → 不该睡
  assert.equal(d.shouldSleep, false, '压力不足 0.3 不该睡');

  const d2 = shouldSleep({
    pressure: { newEpisodes: 50, newDecisions: 0, unresolvedPending: 0 }, // 0.4167
    lastSleepAt: new Date(now - 3_600_000).toISOString(),
    now,
    idle: true,
  });
  assert.equal(d2.shouldSleep, true);
  assert.equal(d2.trigger, 'IDLE');
});

test('压力不够、也没满 20 小时、不空闲 → 不睡', () => {
  const now = Date.parse('2026-11-28T10:00:00Z');
  const d = shouldSleep({
    pressure: { newEpisodes: 5, newDecisions: 2, unresolvedPending: 1 },
    lastSleepAt: new Date(now - 3_600_000).toISOString(),
    now,
    idle: false,
  });
  assert.equal(d.shouldSleep, false);
  assert.equal(d.trigger, 'NONE');
});

test('★ 从未睡过 → 按节律入睡（否则新 agent 永远不整理）', () => {
  const d = shouldSleep({
    pressure: { newEpisodes: 0, newDecisions: 0, unresolvedPending: 0 },
    lastSleepAt: null,
    now: Date.now(),
    idle: false,
  });
  assert.equal(d.shouldSleep, true);
  assert.equal(d.trigger, 'RHYTHM');
});

// ══════════════════════════════════════════════════
// ③ ★ 维护真的落盘
// ══════════════════════════════════════════════════

test('★ 衰减后跌破阈值的记忆被归档并落盘', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    // 一条很老的 EPISODIC，强度已低
    await addMemory(
      root,
      'a-1',
      {
        key: 'episodic:q1:1',
        layer: 'EPISODIC',
        scope: 'CONVERSATION',
        scopeRef: 'c1',
        canonicalText: '某次对话片段',
        provenance: { from: 'c1', via: 'OBSERVED', at: '2026-01-01T00:00:00Z', confidence: 0.5 },
        evidence: '',
        importance: 1,
        status: 'ACTIVE',
        confidence: 0.5,
      },
      Date.parse('2026-01-01T00:00:00Z'),
    );

    const applied = await applyMaintenance({
      root,
      agentId: 'a-1',
      pending: [],
      now,
      sleepId: 's-test',
    });

    assert.ok(applied.archived.includes('episodic:q1:1'), '应被归档');
    const ledger = await loadLedger(root, 'a-1');
    assert.equal(ledger.entries[0]?.status, 'ARCHIVED', '状态要真的写进账本');
  } finally {
    await cleanup();
  }
});

test('★ 归档 + 过期 + 闸门满足 → 物理删除（账本里真的没了）', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    await addMemory(root, 'a-1', {
      key: 'episodic:q1:9',
      layer: 'EPISODIC',
      scope: 'CONVERSATION',
      scopeRef: 'c1',
      canonicalText: '来源片段',
      provenance: { from: 'q1', via: 'OBSERVED', at: '2026-01-01T00:00:00Z', confidence: 0.5 },
      evidence: '',
      importance: 1,
      status: 'ARCHIVED',
      confidence: 0.5,
    });
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:r',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '由片段提炼的规律',
      provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-02T00:00:00Z', confidence: 0.9 },
      evidence: 'episodic:q1:9: 用户原话「少了金额」',
      importance: 4,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const applied = await applyMaintenance({
      root,
      agentId: 'a-1',
      pending: [],
      now,
      sleepId: 's-test',
    });

    assert.deepEqual(applied.deleted, ['episodic:q1:9']);
    const ledger = await loadLedger(root, 'a-1');
    assert.ok(
      !ledger.entries.some((e) => e.key === 'episodic:q1:9'),
      '物理删除后账本里不该有它',
    );
    assert.ok(ledger.entries.some((e) => e.key === 'semantic:rule:r'), '语义记忆不能被删');
  } finally {
    await cleanup();
  }
});

test('★ 反复搁置的待办被识别为"转自我认知"', async () => {
  const { root, cleanup } = await setup();
  try {
    const applied = await applyMaintenance({
      root,
      agentId: 'a-1',
      pending: [pendingItem({ seq: 7, deferCount: 3, lastReason: '缺要件' })],
      now: Date.now(),
      sleepId: 's-test',
    });
    assert.equal(applied.promoteToSelf.length, 1);
    assert.equal(applied.promoteToSelf[0]?.seq, 7);
    // promoteToSelf 现在带完整 item（转 self 候选要 deferCount 与 since）
    assert.equal(applied.promoteToSelf[0]?.lastReason, '缺要件');
    assert.equal(applied.promoteToSelf[0]?.deferCount, 3);
  } finally {
    await cleanup();
  }
});

test('★ 落盘后 MEMORY.md 与账本一致', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:keep',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '一条稳定的规律',
      provenance: { from: 'u', via: 'USER_CONFIRMED', at: '2026-05-30T00:00:00Z', confidence: 0.9 },
      evidence: 'q1#1: 原话',
      importance: 5,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    await applyMaintenance({
      root,
      agentId: 'a-1',
      pending: [],
      now: Date.parse('2026-06-01T00:00:00Z'),
      sleepId: 's-test',
    });

    const index = await readFile(join(agentPaths(root, 'a-1').memory, 'MEMORY.md'), 'utf8');
    assert.match(index, /semantic:rule:keep/);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ ★ 可恢复
// ══════════════════════════════════════════════════

test('★ 睡眠记录含阶段与 checkpoint（可续跑的基础）', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-11-28T10:00:00Z');
    const result = await runSleep({
      root,
      agentId: 'a-1',
      now,
      trigger: 'MANUAL',
      pressure: 0.5,
      pending: [],
      episodeSeqs: [12, 15],
    });

    assert.equal(result.stage, 'DONE');
    assert.ok(result.record.checkpoints.length >= 2, '至少要记 N1 与 N3 两个检查点');
    assert.deepEqual(
      result.record.checkpoints.map((c) => c.stage),
      ['N1', 'N3'],
    );
    assert.deepEqual(result.record.progress.replayed, []);
    assert.equal(result.record.finishedAt !== null, true);
  } finally {
    await cleanup();
  }
});

test('★ 睡眠记录落盘，且 latest 指针可读（节律判定要用）', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-11-28T10:00:00Z');
    const result = await runSleep({
      root,
      agentId: 'a-1',
      now,
      trigger: 'PRESSURE',
      pressure: 0.8,
      pending: [],
      episodeSeqs: [],
    });

    const onDisk = JSON.parse(
      await readFile(join(agentPaths(root, 'a-1').memory, 'sleep', `${result.sleepId}.json`), 'utf8'),
    ) as { sleepId: string; stage: string; trigger: { kind: string; pressure: number } };
    assert.equal(onDisk.sleepId, result.sleepId);
    assert.equal(onDisk.stage, 'DONE');
    assert.equal(onDisk.trigger.kind, 'PRESSURE');

    const latest = await loadLastSleep(root, 'a-1');
    assert.equal(latest?.sleepId, result.sleepId, 'latest 指针要指向最近一次');
  } finally {
    await cleanup();
  }
});

test('★ 从没睡过时 loadLastSleep 返回 null（不抛）', async () => {
  const { root, cleanup } = await setup();
  try {
    assert.equal(await loadLastSleep(root, 'a-1'), null);
  } finally {
    await cleanup();
  }
});

test('睡两次后 latest 指向第二次', async () => {
  const { root, cleanup } = await setup();
  try {
    const first = await runSleep({
      root, agentId: 'a-1', now: Date.parse('2026-11-28T01:00:00Z'),
      trigger: 'MANUAL', pressure: 0.5, pending: [], episodeSeqs: [],
    });
    const second = await runSleep({
      root, agentId: 'a-1', now: Date.parse('2026-11-28T22:00:00Z'),
      trigger: 'MANUAL', pressure: 0.5, pending: [], episodeSeqs: [],
    });
    const latest = await loadLastSleep(root, 'a-1');
    assert.equal(latest?.sleepId, second.sleepId);
    assert.notEqual(first.sleepId, second.sleepId, 'sleepId 要能区分两次');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑤ 幂等
// ══════════════════════════════════════════════════

test('★ 维护跑两次不会把已归档的再归档（幂等）', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:stable',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '稳定规律',
      provenance: { from: 'u', via: 'USER_CONFIRMED', at: '2026-05-31T00:00:00Z', confidence: 0.9 },
      evidence: 'q1#1: 原话',
      importance: 5,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const first = await applyMaintenance({ root, agentId: 'a-1', pending: [], now, sleepId: 's1' });
    const second = await applyMaintenance({ root, agentId: 'a-1', pending: [], now, sleepId: 's2' });

    assert.equal(first.archived.length, 0);
    assert.equal(second.archived.length, 0);
    // 强度只应衰减一次的量级（第二次会再衰减一点，但不该被重置）
    const entry = (await loadLedger(root, 'a-1')).entries[0];
    assert.ok(entry !== undefined);
    assert.ok(entry.strength > 0 && entry.strength <= 1);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑥ 两个实测发现的 bug（必须钉住）
// ══════════════════════════════════════════════════

test('★ 顺序 bug：先归档再检查删除会让 EPISODIC 永远删不掉', async () => {
  // 〔为什么这条必须存在〕第一版 applyMaintenance 先做衰减归档、
  // 再做删除检查。结果支撑删除的 SEMANTIC 被自己归档成 ARCHIVED，
  // 而闸门①要求"引用它的是 ACTIVE"——EPISODIC 于是永远删不掉。
  // 实测输出是 `deleted: []`，看起来像"没到条件"，其实是顺序错了。
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    await addMemory(root, 'a-1', {
      key: 'episodic:q1:9',
      layer: 'EPISODIC',
      scope: 'CONVERSATION',
      scopeRef: 'c1',
      canonicalText: '来源片段',
      provenance: { from: 'q1', via: 'OBSERVED', at: '2026-01-01T00:00:00Z', confidence: 0.5 },
      evidence: '',
      importance: 1,
      status: 'ARCHIVED',
      confidence: 0.5,
    });
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:r',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '由片段提炼的规律',
      provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-02T00:00:00Z', confidence: 0.9 },
      evidence: 'episodic:q1:9: 用户原话「少了金额」',
      importance: 4,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const applied = await applyMaintenance({ root, agentId: 'a-1', pending: [], now, sleepId: 's' });
    assert.deepEqual(applied.deleted, ['episodic:q1:9'], '闸门①应该看到衰减前的 ACTIVE 状态');
  } finally {
    await cleanup();
  }
});

test('★ 高重要度且从未被检索的记忆不因老化归档', async () => {
  // 〔为什么〕SHY 用"距上次检索"算衰减，但一条重要的规律如果一直没机会被用到，
  // 会被判成"没人提"而归档——那不是遗忘，是没来得及被验证。
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:important',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '一条重要但还没被用到的规律',
      provenance: { from: 'u', via: 'USER_CONFIRMED', at: '2026-01-01T00:00:00Z', confidence: 0.9 },
      evidence: 'q1#1: 原话',
      importance: 5,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const applied = await applyMaintenance({ root, agentId: 'a-1', pending: [], now, sleepId: 's' });
    assert.equal(applied.archived.length, 0, '重要且未检索过的不该被归档');

    const entry = (await loadLedger(root, 'a-1')).entries[0];
    assert.equal(entry?.status, 'ACTIVE', '状态要保持');
    assert.ok((entry?.strength ?? 1) < 1, '但强度应该已衰减');
  } finally {
    await cleanup();
  }
});

test('低重要度且从未被检索的仍然会被归档（保护不滥用）', async () => {
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:minor',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '一条不重要的猜测',
      provenance: { from: 'q', via: 'CONSOLIDATED', at: '2026-01-01T00:00:00Z', confidence: 0.5 },
      evidence: 'e',
      importance: 2,
      status: 'ACTIVE',
      confidence: 0.5,
    });
    const applied = await applyMaintenance({ root, agentId: 'a-1', pending: [], now, sleepId: 's' });
    assert.deepEqual(applied.archived, ['semantic:rule:minor']);
  } finally {
    await cleanup();
  }
});

test('★ 顺序 bug 的真正覆盖：低重要度语义记忆被衰减归档，仍不该挡住删除', async () => {
  // 〔为什么需要这条〕上面那条"顺序 bug"测试用的 semantic importance 是 4，
  // 而我又加了"importance ≥ 4 且未检索 → 不归档"的保护——
  // 两个修复互相掩盖：semantic 根本不会被归档，快照有没有都通过。
  // **破坏验证证明那条测试抓不到顺序 bug。**
  //
  // 这里用 importance = 2 的 semantic（会被衰减归档），
  // 才能真的检验"删除闸门该看衰减前的状态"。
  const { root, cleanup } = await setup();
  try {
    const now = Date.parse('2026-06-01T00:00:00Z');
    await addMemory(root, 'a-1', {
      key: 'episodic:q1:77',
      layer: 'EPISODIC',
      scope: 'CONVERSATION',
      scopeRef: 'c1',
      canonicalText: '来源片段',
      provenance: { from: 'q1', via: 'OBSERVED', at: '2026-01-01T00:00:00Z', confidence: 0.5 },
      evidence: '',
      importance: 1,
      status: 'ARCHIVED',
      confidence: 0.5,
    });
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:low',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '一条低重要度的规律',
      provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-02T00:00:00Z', confidence: 0.9 },
      evidence: 'episodic:q1:77: 用户原话「少了金额」',
      importance: 2, // ← 会被衰减归档
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const applied = await applyMaintenance({ root, agentId: 'a-1', pending: [], now, sleepId: 's' });

    assert.ok(
      applied.archived.includes('semantic:rule:low'),
      '前置条件：这条 semantic 确实被衰减归档了（否则测不到顺序 bug）',
    );
    assert.deepEqual(
      applied.deleted,
      ['episodic:q1:77'],
      '删除闸门必须看衰减前的 ACTIVE 状态，否则 EPISODIC 永远删不掉',
    );
  } finally {
    await cleanup();
  }
});
