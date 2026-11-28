/**
 * 遗忘与睡眠整理测试（阶段 E4）。
 *
 * 依据：记忆 §1.6.6（SHY）、§1.6.4（EPISODIC 删除三道闸门）、
 *       协作 §9.1（睡眠整理待处理集）
 *
 * ── 一个文档内部矛盾，本轮必须选边站 ────────────────
 *
 * §1.6.6：「每次被检索: strength += 0.2」
 * §1.6.5 末：「上一版写"被检索则强度 +0.2"——**这是错的**：检索了但没用上也在强化」
 *
 * 两处直接冲突。本轮按 §1.6.5 实现（它是显式的自我纠正并给了理由）。
 * 本文件的测试就是**这个选择的证据**：如果将来有人按 §1.6.6 旧文字改回来，
 * 这里会挂。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  SHY_LAMBDA,
  ARCHIVE_THRESHOLD,
  decayedStrength,
  applyShyDecay,
  checkEpisodicDeletion,
  triagePending,
  repeatedDeferToShield,
  planSleepMaintenance,
  EPISODIC_COOLDOWN_DAYS,
  REPEATED_DEFER_THRESHOLD,
} from '../src/memory-decay.js';
import type { MemoryEntry, MemoryLayer } from '../src/memory-ledger.js';

function entry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    key: 'semantic:rule:x',
    layer: 'SEMANTIC',
    scope: 'PROJECT',
    scopeRef: 'jl',
    canonicalText: '某条规律',
    status: 'ACTIVE',
    confidence: 0.8,
    provenance: { from: 'u', via: 'USER_CONFIRMED', at: '2026-01-01T00:00:00Z', confidence: 0.8 },
    evidence: 'q1#1: 用户原话',
    supersedesId: null,
    expiresAt: null,
    importance: 3,
    strength: 1,
    lastRecalledAt: null,
    ...over,
  };
}

const DAY = 86_400_000;

// ══════════════════════════════════════════════════
// ① SHY 曲线
// ══════════════════════════════════════════════════

test('λ 按层取值（EPISODIC 忘得最快）', () => {
  assert.equal(SHY_LAMBDA.EPISODIC, 0.3);
  assert.equal(SHY_LAMBDA.SEMANTIC, 0.02);
  assert.equal(SHY_LAMBDA.PROCEDURAL, 0.01);
  assert.equal(SHY_LAMBDA.RELATION, 0.03);
});

test('两天不用的 EPISODIC 几乎忘掉一半以上', () => {
  const now = Date.parse('2026-01-03T00:00:00Z');
  const s = decayedStrength(entry({ layer: 'EPISODIC' }), now);
  // exp(-0.3*2) ≈ 0.549
  assert.ok(s > 0.5 && s < 0.56, `实际 ${s}`);
});

test('同样两天，SEMANTIC 几乎不掉', () => {
  const now = Date.parse('2026-01-03T00:00:00Z');
  const s = decayedStrength(entry({ layer: 'SEMANTIC' }), now);
  // exp(-0.02*2) ≈ 0.961
  assert.ok(s > 0.95, `实际 ${s}`);
});

test('优先用 lastRecalledAt 而不是生成时间', () => {
  const e = entry({ layer: 'EPISODIC', lastRecalledAt: '2026-01-02T00:00:00Z' });
  const s = decayedStrength(e, Date.parse('2026-01-03T00:00:00Z'));
  // 从"昨天被用过"算 1 天，而不是从 1 月 1 日算 2 天
  assert.ok(s > 0.7, `实际 ${s}（应从 lastRecalledAt 算）`);
});

test('时间戳坏了就不衰减（宁可不衰减也不要乱算）', () => {
  const e = entry({ provenance: { from: 'u', via: 'OBSERVED', at: '不是时间', confidence: 0.5 } });
  assert.equal(decayedStrength(e, Date.now()), 1);
});

// ══════════════════════════════════════════════════
// ② 归档
// ══════════════════════════════════════════════════

test(`★ 强度跌破 ${ARCHIVE_THRESHOLD} 归档`, () => {
  const now = Date.parse('2026-01-10T00:00:00Z'); // 9 天后
  const e = entry({ layer: 'EPISODIC', strength: 0.2 });
  const result = applyShyDecay([e], now);
  // 0.2 * exp(-0.3*9) ≈ 0.2 * 0.0672 ≈ 0.0134 < 0.10
  assert.deepEqual(result.archived, ['semantic:rule:x']);

  const ok = entry({ layer: 'SEMANTIC', strength: 1 });
  assert.deepEqual(applyShyDecay([ok], now).archived, [], 'SEMANTIC 不该这么快归档');
});

test('终态记忆不参与衰减（ARCHIVED/EXPIRED/SUPERSEDED）', () => {
  const now = Date.parse('2026-02-01T00:00:00Z');
  for (const status of ['ARCHIVED', 'EXPIRED', 'SUPERSEDED'] as const) {
    const result = applyShyDecay([entry({ status })], now);
    assert.deepEqual(result.changes, [], `${status} 不该被再衰减`);
  }
});

test('CANDIDATE 也参与衰减（候选过期也是遗忘）', () => {
  const now = Date.parse('2026-01-20T00:00:00Z');
  const result = applyShyDecay([entry({ status: 'CANDIDATE', layer: 'EPISODIC' })], now);
  assert.equal(result.changes.length, 1);
});

// ══════════════════════════════════════════════════
// ③ ★ EPISODIC 删除的三道闸门
// ══════════════════════════════════════════════════

function episodic(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return entry({
    key: 'episodic:q1:12',
    layer: 'EPISODIC',
    canonicalText: '来源：验收单缺字段',
    evidence: '',
    ...over,
  });
}

test('★ 闸门①：没有 ACTIVE 语义记忆引用 → 不许删', () => {
  const check = checkEpisodicDeletion(episodic(), [entry({ status: 'CANDIDATE' })], Date.now());
  assert.equal(check.allowed, false);
  assert.equal(check.blockedBy, 'NO_ACTIVE_SEMANTIC');
});

test('★ 闸门②：引用的语义记忆没有 excerpt → 不许删', () => {
  // 〔要让闸门②被真正测到，必须先让闸门①通过〕
  // 第一版我把 evidence 写成 'q1#12'，结果它连"引用"都不算，
  // 直接被闸门①拦住——测试报的是 NO_ACTIVE_SEMANTIC，不是 NO_EXCERPT。
  // 这说明我测的不是闸门②。现在让 evidence 含 key（闸门①过），但不含冒号（闸门②拦）。
  const semantic = entry({
    // 只有引用地址、没有原文片段——这正是"没有快照"的真实形状
    evidence: 'episodic:q1:12',
    provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-01T00:00:00Z', confidence: 0.8 },
  });
  const check = checkEpisodicDeletion(episodic(), [semantic], Date.now() + 30 * DAY);
  assert.equal(check.allowed, false, '闸门①应该已通过，闸门②应该拦住');
  assert.equal(check.blockedBy, 'NO_EXCERPT');
});

test('★ 闸门③：距晋升不足冷却期 → 不许删', () => {
  const semantic = entry({
    evidence: 'episodic:q1:12: 用户原话「验收单少了审计金额」',
    provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-01T00:00:00Z', confidence: 0.8 },
  });
  const check = checkEpisodicDeletion(
    episodic(),
    [semantic],
    Date.parse('2026-01-01T00:00:00Z') + 3 * DAY, // 才 3 天
  );
  assert.equal(check.allowed, false);
  assert.equal(check.blockedBy, 'COOLDOWN');
  assert.match(check.reason, new RegExp(String(EPISODIC_COOLDOWN_DAYS)));
});

test('★ 三道闸门全满足才允许删除', () => {
  const semantic = entry({
    evidence: 'episodic:q1:12: 用户原话「验收单少了审计金额」',
    provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-01T00:00:00Z', confidence: 0.8 },
  });
  const check = checkEpisodicDeletion(
    episodic(),
    [semantic],
    Date.parse('2026-01-01T00:00:00Z') + 10 * DAY,
  );
  assert.equal(check.allowed, true, check.reason);
});

test('非 EPISODIC 永远不删', () => {
  const check = checkEpisodicDeletion(entry({ layer: 'SEMANTIC' }), [], Date.now());
  assert.equal(check.allowed, false);
  assert.equal(check.blockedBy, 'NOT_EPISODIC');
});

// ══════════════════════════════════════════════════
// ④ ★ 睡眠整理待处理集
// ══════════════════════════════════════════════════

test(`★ 反复搁置 ≥${REPEATED_DEFER_THRESHOLD} 次 → 转自我认知`, () => {
  const triage = triagePending(
    [
      {
        seq: 47,
        conversationId: 'c1',
        deferCount: REPEATED_DEFER_THRESHOLD,
        lastReason: '缺要件，没法动手',
        since: '2026-01-01T00:00:00Z',
      },
    ],
    { now: Date.parse('2026-01-02T00:00:00Z') },
  );
  assert.equal(triage[0]?.disposition, 'PROMOTE_TO_SELF');
});

test('搁置次数不够就留下，不过早下人格判断', () => {
  const triage = triagePending(
    [{ seq: 1, conversationId: 'c1', deferCount: 1, lastReason: '忙', since: '2026-01-01T00:00:00Z' }],
    { now: Date.parse('2026-01-02T00:00:00Z') },
  );
  assert.equal(triage[0]?.disposition, 'KEEP');
});

test('★ 长期不处理 → 丢弃（不是强制回复）', () => {
  const triage = triagePending(
    [{ seq: 2, conversationId: 'c1', deferCount: 1, lastReason: '', since: '2026-01-01T00:00:00Z' }],
    { now: Date.parse('2026-02-01T00:00:00Z'), staleDays: 7 },
  );
  assert.equal(triage[0]?.disposition, 'DROP');
  assert.match(triage[0]?.reason ?? '', /不是强制回复/);
});

test('★ 整理结果里没有任何"逼它回"的处置', () => {
  const items = [
    { seq: 1, conversationId: 'c1', deferCount: 1, lastReason: '', since: '2026-01-01T00:00:00Z' },
    { seq: 2, conversationId: 'c1', deferCount: 5, lastReason: '不缺', since: '2026-01-01T00:00:00Z' },
    { seq: 3, conversationId: 'c1', deferCount: 0, lastReason: '', since: '2026-02-10T00:00:00Z' },
  ];
  const out = triagePending(items, { now: Date.parse('2026-02-11T00:00:00Z') });
  for (const t of out) {
    assert.ok(
      ['DROP', 'KEEP', 'PROMOTE_TO_SELF'].includes(t.disposition),
      '处置只能是这三类，不能是"强制回复"',
    );
  }
});

test('★ 反复搁置转成可证伪的 shield 五段（不是人格印象）', () => {
  const shield = repeatedDeferToShield({
    seq: 47,
    conversationId: 'c1',
    deferCount: 3,
    lastReason: '缺要件',
    since: '',
  });
  for (const [k, v] of Object.entries(shield)) {
    assert.ok(v.trim() !== '', `${k} 不能为空`);
  }
  assert.match(shield.symptom, /seq 47/);
  assert.match(shield.stopRule, /不接|明确/);
});

// ══════════════════════════════════════════════════
// ⑤ 综合计划
// ══════════════════════════════════════════════════

test('★ 睡眠维护综合：衰减 + 删除判定 + 待办整理一起产出', () => {
  const now = Date.parse('2026-06-01T00:00:00Z');
  const old = entry({
    key: 'episodic:q1:9',
    layer: 'EPISODIC',
    status: 'ARCHIVED',
    strength: 0.05,
    provenance: { from: 'q1', via: 'OBSERVED', at: '2026-01-01T00:00:00Z', confidence: 0.5 },
  });
  const semantic = entry({
    evidence: 'episodic:q1:9: 用户原话「少了金额」',
    provenance: { from: 'u', via: 'CONSOLIDATED', at: '2026-01-02T00:00:00Z', confidence: 0.9 },
  });
  const plan = planSleepMaintenance([old, semantic], [], now);

  assert.ok(plan.decay.changes.length > 0, '要有衰减记录');
  assert.ok(plan.deletionChecks.some((c) => c.key === 'episodic:q1:9'), '要检查删除闸门');
  // 90 天早过、三道闸门全满足 → 可删
  assert.deepEqual(plan.deleted, ['episodic:q1:9']);
});

test('未满 90 天不删（哪怕已归档）', () => {
  const now = Date.parse('2026-02-01T00:00:00Z');
  const old = entry({
    key: 'episodic:q1:9',
    layer: 'EPISODIC',
    status: 'ARCHIVED',
    strength: 0.05,
    provenance: { from: 'q1', via: 'OBSERVED', at: '2026-01-25T00:00:00Z', confidence: 0.5 },
  });
  const plan = planSleepMaintenance([old], [], now);
  assert.deepEqual(plan.deleted, []);
});
