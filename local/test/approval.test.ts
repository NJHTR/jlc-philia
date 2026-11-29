/**
 * 审批测试（§17 第 9 步，验收 9）。
 *
 * 三条要害：
 *   ① **fail-closed**：timeout / unavailable 都按 deny
 *   ② **auto-review 无权批高风险**（避免"AI 批准 AI"）
 *   ③ **必须落盘**（事后能回答"谁批准了这条命令"）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MemoryApprovalSink,
  assessRisk,
  autoReviewToOutcome,
  checkAutoReviewAuthority,
  denialReason,
  gate,
  isApproved,
  routeApproval,
  type ApprovalOutcome,
  type RouteInput,
} from '../src/approval.js';

/** 默认配置。 */
const CFG = { userId: 'u-a' };

/** 造一个升权输入。 */
function escalationInput(targetMode = 'workspace-write'): RouteInput {
  return { action: 'run-command', needsEscalation: true, targetMode };
}

// ══════════════════════════════════════════════════
// ★★ 验收 9：审批不可用 → 拒绝（fail-closed）
// ══════════════════════════════════════════════════

test('★★ 验收 9：人没有给出结局 → deny（approval-unavailable）', () => {
  /*
   * 〔为什么〕"没人管"不等于"允许"。（被否决设计 #46）
   * 放行会让一次审批系统故障变成一次越权。
   */
  const r = gate(escalationInput(), CFG);
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'approval-unavailable');
});

test('★★ 验收 9：审批超时 → deny（approval-timeout）', () => {
  const outcome: ApprovalOutcome = { kind: 'timeout', afterMs: 30000 };
  const r = gate(escalationInput(), { ...CFG, userOutcome: outcome });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'approval-timeout');
});

test('★★ 验收 9：审批方不可用 → deny（approval-unavailable）', () => {
  const outcome: ApprovalOutcome = { kind: 'unavailable', why: '审批方进程已退出' };
  const r = gate(escalationInput(), { ...CFG, userOutcome: outcome });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'approval-unavailable');
});

test('★★ 验收 9：人明确拒绝 → deny（approval-denied）', () => {
  const outcome: ApprovalOutcome = {
    kind: 'deny',
    by: 'u-a',
    reason: '这个命令不该跑',
    at: '2026-01-01T00:00:00Z',
  };
  const r = gate(escalationInput(), { ...CFG, userOutcome: outcome });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'approval-denied');
});

test('★★ 只有 allow 才放行', () => {
  assert.equal(isApproved({ kind: 'allow', by: 'u-a', at: 'x' }), true);
  assert.equal(isApproved({ kind: 'deny', by: 'u-a', reason: 'r', at: 'x' }), false);
  assert.equal(isApproved({ kind: 'timeout', afterMs: 1 }), false);
  assert.equal(isApproved({ kind: 'unavailable', why: 'w' }), false);
});

test('★★ 三态说法各不相同（模型能据此调整）', () => {
  /*
   * 〔为什么要区分〕
   * denied      → 换方案，不要再试这条
   * timeout     → 审批方没响应，可以稍后再试
   * unavailable → 审批通道不存在，重试没用
   */
  const a = denialReason({ kind: 'deny', by: 'u', reason: 'r', at: 'x' });
  const b = denialReason({ kind: 'timeout', afterMs: 1000 });
  const c = denialReason({ kind: 'unavailable', why: 'w' });
  assert.notEqual(a, b);
  assert.notEqual(b, c);
  assert.match(b, /按拒绝处理/);
  assert.match(c, /重试无效/);
});

// ══════════════════════════════════════════════════
// ★★ auto-review 的权力边界
// ══════════════════════════════════════════════════

test('★★ auto-review 放行高风险 → 判为越权', () => {
  const violation = checkAutoReviewAuthority('high', { kind: 'allow', reason: '看起来没问题' });
  assert.notEqual(violation, null);
  assert.match(violation ?? '', /不得放行高风险/);
});

test('★★ auto-review 升级高风险 → 合法', () => {
  assert.equal(
    checkAutoReviewAuthority('high', { kind: 'escalate', reason: '需要人判断' }),
    null,
  );
});

test('★ auto-review 放行低风险 → 合法', () => {
  assert.equal(
    checkAutoReviewAuthority('low', { kind: 'allow', reason: '白名单内' }),
    null,
  );
});

test('★★ 越权时返回 unavailable（不是 allow）', () => {
  /*
   * 〔为什么〕fail-closed。实现出错时不能"顺手放行"。
   */
  const outcome = autoReviewToOutcome(
    'high',
    { kind: 'allow', reason: 'x' },
    { agentId: 'a-review', at: '2026-01-01T00:00:00Z' },
  );
  assert.notEqual(outcome, null);
  assert.equal(outcome?.kind, 'unavailable');
});

test('★★ escalate 不产生结局（返回 null，表示转给人）', () => {
  const outcome = autoReviewToOutcome(
    'low',
    { kind: 'escalate', reason: '拿不准' },
    { agentId: 'a-review', at: '2026-01-01T00:00:00Z' },
  );
  assert.equal(outcome, null);
});

// ══════════════════════════════════════════════════
// ★★ 风险判定
// ══════════════════════════════════════════════════

test('★★ 命中 denyWrite → high', () => {
  const r = assessRisk({ action: 'write-file', hitsDenyRule: true });
  assert.equal(r.risk, 'high');
});

test('★★ 升到 danger-full-access → high', () => {
  const r = assessRisk(escalationInput('danger-full-access'));
  assert.equal(r.risk, 'high');
});

test('★★ 命令不在白名单 → high', () => {
  const r = assessRisk({ action: 'run-command', commandAllowed: false });
  assert.equal(r.risk, 'high');
});

test('★★ 任何升权 → high（即使目标只是 workspace-write）', () => {
  /*
   * 〔为什么升权本身就算高风险〕
   * 升权意味着"当前权限不够" —— 那正是需要人确认的时刻。
   */
  const r = assessRisk(escalationInput('workspace-write'));
  assert.equal(r.risk, 'high');
});

test('★ 白名单内不升权 → low', () => {
  const r = assessRisk({ action: 'run-command', commandAllowed: true });
  assert.equal(r.risk, 'low');
});

test('★ 写非敏感路径 → low', () => {
  const r = assessRisk({ action: 'write-file', hitsDenyRule: false });
  assert.equal(r.risk, 'low');
});

// ══════════════════════════════════════════════════
// ★★ 路由
// ══════════════════════════════════════════════════

test('★★ 高风险强制路由到人（即使配了 auto-reviewer）', () => {
  /*
   * 〔这是对 codex 的刻意收窄〕
   * 照抄 codex 会让高风险也走 auto_review → "AI 批准 AI"。
   */
  const d = routeApproval(escalationInput('danger-full-access'), {
    userId: 'u-a',
    autoReviewerAgentId: 'a-review',
  });
  assert.equal(d.reviewer.kind, 'user');
  assert.equal(d.risk, 'high');
});

test('★★ 低风险且有 auto-reviewer → auto-review', () => {
  const d = routeApproval(
    { action: 'run-command', commandAllowed: true },
    { userId: 'u-a', autoReviewerAgentId: 'a-review' },
  );
  assert.equal(d.reviewer.kind, 'auto-review');
});

test('★ 低风险但没有 auto-reviewer → 退回给人', () => {
  /*
   * 〔为什么不强行要求 auto-reviewer〕没有它时退回给人是安全的。
   */
  const d = routeApproval({ action: 'write-file', hitsDenyRule: false }, { userId: 'u-a' });
  assert.equal(d.reviewer.kind, 'user');
});

// ══════════════════════════════════════════════════
// ★★ 闸门的三种结局
// ══════════════════════════════════════════════════

test('★★ 人的 allow → 闸门放行', () => {
  const outcome: ApprovalOutcome = { kind: 'allow', by: 'u-a', at: 'x' };
  const r = gate(escalationInput(), { ...CFG, userOutcome: outcome });
  assert.equal(r.kind, 'allow');
  if (r.kind === 'allow') {
    assert.equal(r.by, 'u-a');
    assert.equal(r.auto, false);
  }
});

test('★★ auto-review 放行低风险 → 闸门放行且标 auto', () => {
  const r = gate(
    { action: 'run-command', commandAllowed: true },
    {
      userId: 'u-a',
      autoReviewerAgentId: 'a-review',
      autoReviewVerdict: { kind: 'allow', reason: '白名单内' },
    },
  );
  assert.equal(r.kind, 'allow');
  if (r.kind === 'allow') assert.equal(r.auto, true);
});

test('★★ auto-review 升级 → escalate-to-user', () => {
  const r = gate(
    { action: 'run-command', commandAllowed: true },
    {
      userId: 'u-a',
      autoReviewerAgentId: 'a-review',
      autoReviewVerdict: { kind: 'escalate', reason: '拿不准' },
    },
  );
  assert.equal(r.kind, 'escalate-to-user');
});

test('★★ auto-review 没响应 → deny（fail-closed）', () => {
  const r = gate(
    { action: 'run-command', commandAllowed: true },
    { userId: 'u-a', autoReviewerAgentId: 'a-review' },
  );
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.code, 'approval-unavailable');
});

test('★★ 高风险 + auto-review 试图放行 → 闸门仍然拒绝', () => {
  /*
   * 〔端到端验证权力边界〕
   * 即使调用方硬塞了一个 allow 裁决，闸门也必须拒绝。
   */
  const r = gate(escalationInput('danger-full-access'), {
    userId: 'u-a',
    autoReviewerAgentId: 'a-review',
    autoReviewVerdict: { kind: 'allow', reason: '我觉得可以' },
  });
  /*
   * 注意：高风险会**先被路由到人**，所以这里的 autoReviewVerdict 不生效；
   * 人没给结局 → unavailable。这本身也是一条正确路径。
   */
  assert.equal(r.kind, 'deny');
});

// ══════════════════════════════════════════════════
// ★ 审批落盘
// ══════════════════════════════════════════════════

test('★★ 落盘：每次审批都有一条记录（含被拒的）', () => {
  const sink = new MemoryApprovalSink();
  sink.record({
    ts: '2026-01-01T00:00:00Z',
    agentId: 'a-code',
    tool: 'run_command',
    argv: ['npm', 'install'],
    reviewer: 'user:u-a',
    risk: 'high',
    outcome: 'deny',
    by: 'u-a',
    reason: '不需要装依赖',
  });
  sink.record({
    ts: '2026-01-01T00:01:00Z',
    agentId: 'a-code',
    tool: 'apply_patch',
    reviewer: 'auto-review:a-review',
    risk: 'low',
    outcome: 'allow',
    by: 'auto-review:a-review',
  });

  assert.equal(sink.size, 2);
  assert.equal(sink.all()[0]?.outcome, 'deny', '被拒的也要记');
  assert.equal(sink.all()[0]?.seq, 1);
  assert.equal(sink.all()[1]?.seq, 2, '序号单调递增');
});

test('★★ 落盘记录能回答"谁批准了这条命令"', () => {
  const sink = new MemoryApprovalSink();
  sink.record({
    ts: '2026-01-01T00:00:00Z',
    agentId: 'a-code',
    tool: 'run_command',
    argv: ['rm', '-rf', '/tmp/x'],
    reviewer: 'user:u-a',
    risk: 'high',
    outcome: 'allow',
    by: 'u-a',
  });
  const e = sink.all()[0];
  assert.equal(e?.by, 'u-a');
  assert.equal(e?.outcome, 'allow');
  assert.deepEqual(e?.argv, ['rm', '-rf', '/tmp/x']);
});
