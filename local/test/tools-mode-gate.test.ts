/**
 * executeTool 的模式闸门测试（§17 第 21 步）。
 *
 * 这一步让 executeTool **自己**完成「模式闸门 → 审批」整条链，
 * 而不是把责任推给调用方。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EscalationLedger } from '../src/mode-gate.js';
import { MemoryApprovalSink } from '../src/approval.js';
import { MemoryViolationSink } from '../src/violation.js';
import {
  ToolRegistry,
  executeTool,
  type ExecuteOptions,
  type ToolDefinition,
  type ToolRunContext,
} from '../src/tools.js';

function makeDef(over: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    name: 'demo',
    description: 'demo',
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

function registry(): ToolRegistry {
  const reg = new ToolRegistry();
  reg.register(makeDef() as unknown as ToolDefinition);
  const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
  if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'demo');
  return reg;
}

const CTX: ToolRunContext = {
  agentId: 'a-code',
  signal: new AbortController().signal,
  workspaceRoot: '/w',
};

const AUDIT = { agentId: 'a-code', jlcHome: '/h' };

async function run(opts: ExecuteOptions) {
  return executeTool(registry(), 'a-code', 'demo', {}, CTX, opts);
}

// ══════════════════════════════════════════════════
// ★★★ 模式不合法 → 在审批之前就被拒
// ══════════════════════════════════════════════════

test('★★★ 非法模式名 → 拒绝，且**不打扰人**', async () => {
  /*
   * 〔这是本步最重要的性质〕
   * 非法的升权请求不该发起审批 —— 浪费人的注意力，
   * 而且人的拒绝也解决不了语义错误。
   */
  let asked = false;
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace_write', // 拼写错
    approvalAvailable: true,
    preExecute: () => ({ kind: 'ask', reason: '要写' }),
    askUser: () => {
      asked = true;
      return { kind: 'allow', by: 'u', at: 'x' };
    },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
  assert.equal(asked, false, '非法模式不该发起审批');
  assert.match(r.content, /模式名非法/);
});

test('★★★ 越梯升权 → 拒绝，且不打扰人', async () => {
  let asked = false;
  const r = await run({
    currentMode: 'workspace-write',
    requestedMode: 'read-only',
    approvalAvailable: true,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => {
      asked = true;
      return { kind: 'allow', by: 'u', at: 'x' };
    },
  });
  assert.equal(r.ok, false);
  assert.equal(asked, false, '更窄的目标不该发起审批');
});

test('★★★ 缺 justification → 拒绝，且不打扰人', async () => {
  let asked = false;
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    approvalAvailable: true,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => {
      asked = true;
      return { kind: 'allow', by: 'u', at: 'x' };
    },
  });
  assert.equal(r.ok, false);
  assert.equal(asked, false);
  assert.match(r.content, /justification/i);
});

test('★★★ 模式被拒 → 违规落盘', async () => {
  const vSink = new MemoryViolationSink();
  await run({
    currentMode: 'read-only',
    requestedMode: 'workspace_write',
    violationSink: vSink,
    audit: AUDIT,
  });
  assert.equal(vSink.size, 1);
  const e = vSink.all()[0];
  if (e?.violation.kind === 'policy') {
    assert.equal(e.violation.dimension, 'param');
  }
});

// ══════════════════════════════════════════════════
// ★★★ 合法升权 → 进审批 → 提示拼进 content
// ══════════════════════════════════════════════════

test('★★★ 合法升权 + 人批准 → 执行且 content 里有升权提示', async () => {
  const aSink = new MemoryApprovalSink();
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    justification: '装依赖',
    approvalAvailable: true,
    approvalSink: aSink,
    audit: AUDIT,
    preExecute: () => ({ kind: 'ask', reason: '要写' }),
    askUser: () => ({ kind: 'allow', by: 'u-a', at: 'x' }),
    userId: 'u-a',
  });
  assert.equal(r.ok, true);
  assert.match(r.content, /升权/, 'content 里应有升权提示');
  assert.match(r.content, /read-only/);
  assert.match(r.content, /workspace-write/);
  assert.match(r.content, /装依赖/);
  assert.equal(aSink.size, 1, '审批仍要落盘');
});

test('★★★ 合法升权但人拒绝 → 不执行', async () => {
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    justification: '装依赖',
    approvalAvailable: true,
    audit: AUDIT,
    preExecute: () => ({ kind: 'ask', reason: '要写' }),
    askUser: () => ({ kind: 'deny', by: 'u-a', reason: '不行', at: 'x' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
});

// ══════════════════════════════════════════════════
// ★★ 一次限制在真实路径上生效
// ══════════════════════════════════════════════════

test('★★★ 同一条命令第二次升权被拒（ledger 生效）', async () => {
  const ledger = new EscalationLedger();
  const base: ExecuteOptions = {
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    justification: '装依赖',
    argv: ['npm', 'install'],
    approvalAvailable: true,
    audit: AUDIT,
    escalationLedger: ledger,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => ({ kind: 'allow', by: 'u', at: 'x' }),
  };

  const first = await run(base);
  assert.equal(first.ok, true);

  const second = await run(base);
  assert.equal(second.ok, false);
  assert.match(second.content, /已经升权过一次/);
  assert.equal(ledger.size, 1);
});

// ══════════════════════════════════════════════════
// ★★ 不给 currentMode → 跳过闸门（但不能假装校验过）
// ══════════════════════════════════════════════════

test('★★ 不给 currentMode → 不做模式闸门（保持原行为）', async () => {
  const r = await run({
  preExecute: () => ({ kind: 'allow' }),
  approvalAvailable: true,
  askUser: () => ({ kind: 'allow', by: 'test', at: '2026-01-01T00:00:00Z' }),
});
  assert.equal(r.ok, true);
  assert.equal(r.content.includes('升权'), false, '不该有升权提示');
});

test('★★ 不给 currentMode 且请求了非法模式 → 仍然放行（闸门被跳过）', async () => {
  /*
   * 〔诚实说明〕不给 currentMode 就没法判"合不合法" —— 那是调用方的责任。
   * 这条测试**记录这个边界**，而不是假装它是安全的。
   */
  const r = await run({
    requestedMode: 'nonsense',
    preExecute: () => ({ kind: 'allow' }),
  });
  assert.equal(r.ok, true, '没有 currentMode 时闸门被跳过 —— 这是已知边界');
});

// ══════════════════════════════════════════════════
// ★★ effectiveMode 传给审批
// ══════════════════════════════════════════════════

test('★★★ 升到 danger-full-access 时审批看到的是 high risk', async () => {
  /*
   * 〔为什么〕effectiveMode 是闸门算出的权威值。
   * 若用调用方传的 risk.targetMode，可能不一致。
   */
  const aSink = new MemoryApprovalSink();
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'danger-full-access',
    justification: '全盘',
    approvalAvailable: true,
    approvalSink: aSink,
    audit: AUDIT,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => ({ kind: 'deny', by: 'u-a', reason: '不行', at: 'x' }),
    userId: 'u-a',
  });
  assert.equal(r.ok, false);
  assert.equal(aSink.all()[0]?.risk, 'high');
});
