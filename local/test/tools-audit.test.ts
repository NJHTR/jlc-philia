/**
 * 工具层的审批与违规落盘测试（§17 第 16 步）。
 *
 * 这一步的核心问题是「**模块存在 → 真的生效**」。
 * 所以测试必须证明：值真的被写进 sink，而不是只编译通过。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MemoryApprovalSink,
} from '../src/approval.js';
import { MemoryViolationSink } from '../src/violation.js';
import {
  ToolRegistry,
  executeTool,
  type ExecuteOptions,
  type ToolDefinition,
  type ToolRunContext,
} from '../src/tools.js';

// ── 造一个最小工具 ────────────────────────────

function makeDef(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'demo',
    description: 'demo tool',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { type: 'object', properties: {}, required: [] },
    permission: { workspace: 'write', requireApproval: false },
    idempotent: false,
    sideEffect: 'reversible',
    timeoutMs: 5000,
    failureCodes: ['forbidden', 'invalid', 'transient', 'unknown'],
    kind: 'edit',
    isConcurrencySafe: () => false,
    execute: async () => ({ done: true }),
    ...over,
  };
}

function makeCtx(): ToolRunContext {
  return { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: '/w' };
}

const AUDIT = { agentId: 'a-code', jlcHome: '/h' };

// ══════════════════════════════════════════════════
// ★★ 违规落盘：真的生效
// ══════════════════════════════════════════════════

test('★★★ 前置闸门 deny → 违规 sink 里有一条', () => {
  /*
   * 〔这条是本步的核心〕「模块存在 → 真的生效」。
   * 如果 executeTool 没接 sink，这条会失败。
   */
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const vSink = new MemoryViolationSink();

  return executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'deny', reason: '不允许' }),
      violationSink: vSink,
      audit: AUDIT,
    },
  ).then((r) => {
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
    assert.equal(vSink.size, 1, '违规必须落盘');
    const e = vSink.all()[0];
    assert.equal(e?.agentId, 'a-code');
    assert.equal(e?.violation.kind, 'policy');
    if (e?.violation.kind === 'policy') {
      assert.equal(e.violation.dimension, 'tool');
    }
  });
});

test('★★★ 需要审批但没有通道 → 违规落盘', () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const vSink = new MemoryViolationSink();

  return executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: '要问一下' }),
      approvalAvailable: false,
      violationSink: vSink,
      audit: AUDIT,
    },
  ).then((r) => {
    assert.equal(r.ok, false);
    assert.equal(vSink.size, 1);
    const e = vSink.all()[0];
    if (e?.violation.kind === 'policy') {
      assert.match(e.violation.detail, /没有审批通道/);
    }
  });
});

// ══════════════════════════════════════════════════
// ★★ 审批落盘：真的生效
// ══════════════════════════════════════════════════

test('★★★ 人批准 → 工具执行且审批 sink 有一条 allow', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const aSink = new MemoryApprovalSink();

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: '要写文件' }),
      approvalAvailable: true,
      approvalSink: aSink,
      audit: AUDIT,
      userId: 'u-a',
      askUser: () => ({ kind: 'allow', by: 'u-a', at: '2026-01-01T00:00:00Z' }),
    },
  );

  assert.equal(r.ok, true, '批准后必须真的执行');
  assert.equal(aSink.size, 1, '审批必须落盘');
  assert.equal(aSink.all()[0]?.outcome, 'allow');
  assert.equal(aSink.all()[0]?.by, 'u-a');
});

test('★★★ 人拒绝 → 工具不执行且审批 sink 有一条 deny', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const aSink = new MemoryApprovalSink();
  const vSink = new MemoryViolationSink();

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: '要写文件' }),
      approvalAvailable: true,
      approvalSink: aSink,
      violationSink: vSink,
      audit: AUDIT,
      userId: 'u-a',
      askUser: () => ({ kind: 'deny', by: 'u-a', reason: '不行', at: 'x' }),
    },
  );

  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
  assert.equal(aSink.all()[0]?.outcome, 'deny');
  assert.equal(vSink.size, 1, '被拒也要记违规');
});

test('★★★ 审批超时 → 拒绝（fail-closed）且记录 timeout', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const aSink = new MemoryApprovalSink();

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: 'r' }),
      approvalAvailable: true,
      approvalSink: aSink,
      audit: AUDIT,
      askUser: () => ({ kind: 'timeout', afterMs: 30000 }),
    },
  );

  assert.equal(r.ok, false, '超时必须拒绝');
  assert.equal(aSink.all()[0]?.outcome, 'timeout');
});

test('★★★ 审批方不可用 → 拒绝且记录 unavailable', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const aSink = new MemoryApprovalSink();

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: 'r' }),
      approvalAvailable: true,
      approvalSink: aSink,
      audit: AUDIT,
      askUser: () => ({ kind: 'unavailable', why: '审批进程退出' }),
    },
  );

  assert.equal(r.ok, false);
  assert.equal(aSink.all()[0]?.outcome, 'unavailable');
});

test('★★★ askUser 抛错 → 按不可用拒绝（fail-closed）', async () => {
  /*
   * 〔为什么〕审批通道崩了不能变成"放行"。
   */
  const reg = new ToolRegistry();
  reg.register(makeDef());

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: 'r' }),
      approvalAvailable: true,
      audit: AUDIT,
      askUser: () => { throw new Error('通道崩了'); },
    },
  );

  assert.equal(r.ok, false);
});

// ══════════════════════════════════════════════════
// ★★ auto-review 路由
// ══════════════════════════════════════════════════

test('★★★ 低风险路由给 auto-review，它放行 → 执行', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const aSink = new MemoryApprovalSink();

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: 'r' }),
      approvalAvailable: true,
      approvalSink: aSink,
      audit: AUDIT,
      autoReviewerAgentId: 'a-review',
      risk: { commandAllowed: true },
      autoReview: () => ({ kind: 'allow', reason: '白名单内' }),
    },
  );

  assert.equal(r.ok, true);
  assert.equal(aSink.all()[0]?.risk, 'low');
  assert.match(String(aSink.all()[0]?.reviewer), /auto-review/);
});

test('★★★ 高风险强制给人（即使配了 auto-reviewer）', async () => {
  /*
   * 〔这条钉住"AI 不能批准 AI"〕
   * 高风险时 autoReview 回调**不该被调用**。
   */
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const aSink = new MemoryApprovalSink();
  let autoReviewCalled = false;

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: 'r' }),
      approvalAvailable: true,
      approvalSink: aSink,
      audit: AUDIT,
      autoReviewerAgentId: 'a-review',
      risk: { needsEscalation: true, targetMode: 'danger-full-access' },
      autoReview: () => {
        autoReviewCalled = true;
        return { kind: 'allow', reason: '我看可以' };
      },
      askUser: () => ({ kind: 'deny', by: 'u-a', reason: '不行', at: 'x' }),
    },
  );

  assert.equal(autoReviewCalled, false, '高风险不该走 auto-review');
  assert.equal(r.ok, false);
  assert.equal(aSink.all()[0]?.risk, 'high');
  assert.match(String(aSink.all()[0]?.reviewer), /^user:/);
});

test('★★ auto-review 升级给人 → 工具不执行', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const vSink = new MemoryViolationSink();

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'ask', reason: 'r' }),
      approvalAvailable: true,
      violationSink: vSink,
      audit: AUDIT,
      autoReviewerAgentId: 'a-review',
      risk: { commandAllowed: true },
      autoReview: () => ({ kind: 'escalate', reason: '拿不准' }),
    },
  );

  assert.equal(r.ok, false);
  assert.equal(vSink.size, 1);
});

// ══════════════════════════════════════════════════
// ★ 没有 sink 时不崩
// ══════════════════════════════════════════════════

test('★★ 没有配置 sink 时正常执行（审计失败不影响业务）', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'allow' }),
      /*
       * ★ 第 28 步：run_command/apply_patch 声明 requireApproval: true，
       * 现在 executeTool 会真的转成 ask —— 必须给审批通道。
       */
      approvalAvailable: true,
      askUser: () => ({ kind: 'allow', by: 'test', at: '2026-01-01T00:00:00Z' }),
    },
  );

  assert.equal(r.ok, true);
});

test('★★ sink 抛错时工具仍正常（审计坏了不导致业务停摆）', async () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const brokenSink = {
    record: () => { throw new Error('磁盘满了'); },
  };

  const r = await executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'deny', reason: 'x' }),
      violationSink: brokenSink,
      audit: AUDIT,
    },
  );

  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden', '审计抛错不该改变判定结果');
});

// ══════════════════════════════════════════════════
// ★ 允许路径不该记违规
// ══════════════════════════════════════════════════

test('★★ 直接 allow 的调用不产生违规记录', () => {
  const reg = new ToolRegistry();
  reg.register(makeDef());
  const vSink = new MemoryViolationSink();

  return executeTool(
    reg, 'a-code', 'demo', {},
    makeCtx(),
    {
      preExecute: () => ({ kind: 'allow' }),
      violationSink: vSink,
      audit: AUDIT,
    },
  ).then((r) => {
    assert.equal(r.ok, true);
    assert.equal(vSink.size, 0, '允许的调用不该记违规');
  });
});
