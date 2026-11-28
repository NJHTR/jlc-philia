/**
 * Phase 1 抽取测试（阶段 E2）。
 *
 * 依据：记忆设计 §1.6.4（抽取契约）、§1.6.5（防护线）
 *
 * ── 这组测试的用意 ────────────────────────────────
 *
 * 文档说得很直白：「让模型'总结一下今天学了什么'，得到一堆不可证伪的空话。
 * 这种记忆比没有更糟——它会占据索引位置却提供不了任何指导。」
 *
 * 所以本组的核心不是"能抽出东西"，而是**能不能挡住空话**。
 * 挡不住的抽取管线比没有更危险：它会给模型注入伪事实。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  admit,
  reviewCandidate,
  selectReplay,
  evidenceState,
  toLedgerInput,
  type MemoryCandidate,
  type MessageEvidence,
} from '../src/memory-extract.js';

/** 默认所有消息都"还活着"。 */
const allLive = (): boolean => true;
/** 所有消息都被删了。 */
const noneLive = (): boolean => false;

function candidate(over: Partial<MemoryCandidate> = {}): MemoryCandidate {
  return {
    category: 'rule',
    claim: '验收单缺少审计审定金额字段时，甲方会退回',
    falsifiable: '如果提交的验收单没有该字段且未被退回，则本条为假',
    layer: 'SEMANTIC',
    scope: 'PROJECT',
    scopeRef: 'jl',
    evidence: [
      {
        kind: 'message',
        conversationId: 'q1',
        seq: 12,
        messageHash: 'sha256:9f2c',
        excerpt: '用户原话：验收单少了审计审定金额',
      },
    ],
    surprise: 0.8,
    confidence: 0.3,
    importance: 4,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① ★ 挡住空话（规则③：必须具体）
// ══════════════════════════════════════════════════

test('★ 典型的不可证伪空话被拒', () => {
  const vague = [
    '要注意细节',
    '沟通很重要',
    '要认真核对',
    '要仔细检查',
    '多检查几遍',
    '保持谨慎',
    '及时沟通',
  ];
  for (const claim of vague) {
    const r = reviewCandidate(candidate({ claim }), allLive);
    assert.ok(r !== null, `「${claim}」应该被拒`);
    assert.equal(r.code, 'TOO_VAGUE', `「${claim}」应判为空话，实际 ${r.code}`);
  }
});

test('★ 没有可识别对象的 claim 被拒', () => {
  const r = reviewCandidate(candidate({ claim: '做事要有条理' }), allLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'TOO_VAGUE');
});

test('含具体对象的 claim 通过（文件/字段/数字/具体动作）', () => {
  const ok = [
    '验收单缺少审计审定金额字段时，甲方会退回',
    '`grep` 返回的 matches[].line 是 1-based',
    '任务板 t-letter 状态 stalled 表示所有候选都拒了',
    '单条消息超过 64KB 会被 appendMessage 拒绝',
  ];
  for (const claim of ok) {
    const r = reviewCandidate(candidate({ claim }), allLive);
    assert.equal(r, null, `「${claim}」不该被拒，实际 ${r?.code} ${r?.message}`);
  }
});

// ══════════════════════════════════════════════════
// ② ★ 必须可证伪（规则①）
// ══════════════════════════════════════════════════

test('★ falsifiable 为空被拒', () => {
  const r = reviewCandidate(candidate({ falsifiable: '' }), allLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'NO_FALSIFIABLE');
});

test('★ falsifiable 是 claim 的同义反复被拒', () => {
  // 把 claim 原样抄一遍再加"则本条为假"——等于没给证伪条件
  const claim = '验收单缺少审计审定金额字段时，甲方会退回';
  const r = reviewCandidate(
    candidate({ claim, falsifiable: `如果${claim}不成立，则本条为假` }),
    allLive,
  );
  assert.ok(r !== null, '同义反复应该被拒');
  assert.equal(r.code, 'TAUTOLOGY');
});

test('★ 敷衍的短 falsifiable 被拒', () => {
  const r = reviewCandidate(candidate({ falsifiable: '看情况' }), allLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'TAUTOLOGY');
});

test('真正给出反例条件的 falsifiable 通过', () => {
  const r = reviewCandidate(
    candidate({ falsifiable: '若出现一张缺该字段但未退回的验收单，则本条为假' }),
    allLive,
  );
  assert.equal(r, null);
});

// ══════════════════════════════════════════════════
// ③ ★ 必须引用原始证据（规则②）
// ══════════════════════════════════════════════════

test('★ 没有证据被拒', () => {
  const r = reviewCandidate(candidate({ evidence: [] }), allLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'NO_EVIDENCE');
});

test('★ BROKEN 证据被拒（既没原文也没 excerpt）', () => {
  const broken: MessageEvidence = {
    kind: 'message',
    conversationId: 'q1',
    seq: 12,
    messageHash: 'sha256:9f2c',
    excerpt: '',
  };
  const r = reviewCandidate(candidate({ evidence: [broken] }), noneLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'BROKEN_EVIDENCE');
});

test('原文已删但有 excerpt：允许（EXCERPT_ONLY）', () => {
  const r = reviewCandidate(candidate(), noneLive);
  assert.equal(r, null, '有 excerpt 就该放行——这正是 excerpt 存在的意义');
});

test('证据状态判定：LIVE / EXCERPT_ONLY / BROKEN', () => {
  const e: MessageEvidence = {
    kind: 'message',
    conversationId: 'q1',
    seq: 1,
    messageHash: 'h',
    excerpt: '片段',
  };
  assert.equal(evidenceState(e, allLive), 'LIVE');
  assert.equal(evidenceState(e, noneLive), 'EXCERPT_ONLY');
  assert.equal(evidenceState({ ...e, excerpt: '' }, noneLive), 'BROKEN');
});

test('任务与唤醒类证据永远 LIVE（不会被删）', () => {
  assert.equal(
    evidenceState({ kind: 'task_result', taskId: 't1', outcome: 'rejected' }, noneLive),
    'LIVE',
  );
  assert.equal(
    evidenceState({ kind: 'wake', agentId: 'a-1', seq: null, decision: 'WATCH' }, noneLive),
    'LIVE',
  );
});

// ══════════════════════════════════════════════════
// ④ ★ 三分法各自的额外要求
// ══════════════════════════════════════════════════

test('★ self 类缺 failure shield 被拒', () => {
  const r = reviewCandidate(candidate({ category: 'self' }), allLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'NO_SELF_SHIELD');
});

test('★ self 类 shield 任一段为空被拒', () => {
  const r = reviewCandidate(
    candidate({
      category: 'self',
      selfShield: {
        symptom: '赶工时漏了类型标注',
        cause: '时间压力下跳过自检',
        fix: '发言前先跑测试',
        verification: '连续三次无漏检',
        stopRule: '', // ← 空
      },
    }),
    allLive,
  );
  assert.ok(r !== null);
  assert.equal(r.code, 'NO_SELF_SHIELD');
  assert.match(r.message, /stopRule/);
});

test('★ self 类填满五段才通过', () => {
  const r = reviewCandidate(
    candidate({
      category: 'self',
      claim: '赶工时我会漏掉类型标注导致编译失败',
      selfShield: {
        symptom: '赶工时漏了类型标注',
        cause: '时间压力下跳过自检',
        fix: '发言前先跑 tsc',
        verification: '连续三次改文件后立即编译通过',
        stopRule: '若连续两次编译失败就停下重新读文件',
      },
    }),
    allLive,
  );
  assert.equal(r, null, `不该被拒：${r?.code} ${r?.message}`);
});

test('★ preference 缺用户原话被拒', () => {
  const r = reviewCandidate(candidate({ category: 'preference' }), allLive);
  assert.ok(r !== null);
  assert.equal(r.code, 'NO_USER_QUOTE');
});

test('preference 带原话通过', () => {
  const r = reviewCandidate(
    candidate({
      category: 'preference',
      claim: '对外发函前必须先列出缺少的要件清单再问人',
      userQuote: '先问我，别自己编',
      scope: 'PERSON',
      scopeRef: 'u-1',
    }),
    allLive,
  );
  assert.equal(r, null, `不该被拒：${r?.code} ${r?.message}`);
});

// ══════════════════════════════════════════════════
// ⑤ ★ 候选不能自带高置信
// ══════════════════════════════════════════════════

test('★ 候选 confidence > 0.5 被拒（置信度只来自确认）', () => {
  const r = reviewCandidate(candidate({ confidence: 0.9 }), allLive);
  assert.ok(r !== null);
  assert.match(r.message, /置信度只来自确认/);
});

// ══════════════════════════════════════════════════
// ⑥ 批量与空手而归
// ══════════════════════════════════════════════════

test('★ 空输入返回空结果（"今天没学到什么"是合法成功）', () => {
  const result = admit([], allLive);
  assert.deepEqual(result.admitted, []);
  assert.deepEqual(result.rejected, []);
});

test('批量：好坏混在一起，坏的被逐个记录原因', () => {
  const result = admit(
    [
      candidate(),
      candidate({ claim: '要注意细节' }),
      candidate({ claim: '验收单缺少字段时甲方会退回', falsifiable: '' }),
    ],
    allLive,
  );
  assert.equal(result.admitted.length, 1);
  assert.equal(result.rejected.length, 2);
  assert.equal(result.rejected[0]?.rejection.code, 'TOO_VAGUE');
  assert.equal(result.rejected[1]?.rejection.code, 'NO_FALSIFIABLE');
});

// ══════════════════════════════════════════════════
// ⑦ N2：重放筛选
// ══════════════════════════════════════════════════

test('★ 重放按 surprise 降序（意外的收获最大）', () => {
  const picked = selectReplay([
    candidate({ surprise: 0.2 }),
    candidate({ surprise: 0.9 }),
    candidate({ surprise: 0.5 }),
  ]);
  assert.deepEqual(
    picked.map((c) => c.surprise),
    [0.9, 0.5, 0.2],
  );
});

test('重放可以设阈值与上限', () => {
  const all = [candidate({ surprise: 0.1 }), candidate({ surprise: 0.9 }), candidate({ surprise: 0.8 })];
  assert.equal(selectReplay(all, { minSurprise: 0.5 }).length, 2);
  assert.equal(selectReplay(all, { limit: 1 })[0]?.surprise, 0.9);
});

// ══════════════════════════════════════════════════
// ⑧ 转账本条目
// ══════════════════════════════════════════════════

test('★ 转账本时置信度被压到 ≤0.5（硬规则②的接线）', () => {
  const input = toLedgerInput(candidate({ confidence: 0.5 }));
  assert.ok(input.confidence <= 0.5);
  assert.match(input.key, /^semantic:rule:/, 'key 要带层与类别，便于 grep');
});

test('证据被压成可读一行（供人审计）', () => {
  const input = toLedgerInput(
    candidate({
      evidence: [
        { kind: 'message', conversationId: 'q1', seq: 12, messageHash: 'h', excerpt: '他说了X' },
        { kind: 'task_result', taskId: 't7', outcome: 'rejected' },
      ],
    }),
  );
  assert.match(input.evidence, /q1#12: 他说了X/);
  assert.match(input.evidence, /task t7 rejected/);
});
