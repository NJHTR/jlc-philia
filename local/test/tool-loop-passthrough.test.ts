/**
 * `tool-loop` → `executeTool` 的透传测试（§17 第 25 步）。
 *
 * 这一步把 currentMode / ledger / sinks 从 tool-loop 传进 executeTool，
 * 让第 21 步的模式闸门在工作流里**真正生效**。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { EscalationLedger } from '../src/mode-gate.js';
import { MemoryApprovalSink } from '../src/approval.js';
import { MemoryViolationSink } from '../src/violation.js';
import { ToolRegistry, executeTool, type ToolDefinition, type ToolRunContext } from '../src/tools.js';
import type { ExecuteOptions } from '../src/tools.js';

function makeDef(): ToolDefinition {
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
// ★★★ 模式闸门经过 tool-loop 后仍然生效
// ══════════════════════════════════════════════════

test('★★★ 传 currentMode 后，非法模式被拒（闸门生效）', async () => {
  /*
   * 〔这是本步的核心验证〕
   * 第 21 步接好了闸门，但如果 tool-loop 不传 currentMode，
   * 闸门**永远不会跑** —— 这正是"接线接了一半"。
   */
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace_write', // 拼写错
    preExecute: () => ({ kind: 'allow' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
  assert.match(r.content, /模式名非法/);
});

test('★★★ 不传 currentMode 时闸门被跳过（已知边界）', async () => {
  const r = await run({
    requestedMode: 'workspace_write',
    preExecute: () => ({ kind: 'allow' }),
  });
  assert.equal(r.ok, true, '没有 currentMode 时闸门被跳过 —— 这是已知边界');
});

test('★★★ 合法升权 → 商 content 里有升权提示', async () => {
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    justification: '装着依赖',
    approvalAvailable: true,
    audit: AUDIT,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => ({ kind: 'allow', by: 'u', at: 'x' }),
  });
  assert.equal(r.ok, true);
  assert.match(r.content, /升权/);
});

// ══════════════════════════════════════════════════
// ★★★ ledger 透传
// ══════════════════════════════════════════════════

test('★★★ ledger 透传后一次限制生效', async () => {
  const ledger = new EscalationLedger();
  const opts: ExecuteOptions = {
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    justification: 'j',
    argv: ['npm', 'install'],
    approvalAvailable: true,
    audit: AUDIT,
    escalationLedger: ledger,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => ({ kind: 'allow', by: 'u', at: 'x' }),
  };
  const a = await run(opts);
  assert.equal(a.ok, true);
  const b = await run(opts);
  assert.equal(b.ok, false);
  assert.match(b.content, /已经升权过一次/);
  assert.equal(ledger.size, 1);
});

// ══════════════════════════════════════════════════
// ★★★ 审计 sink 透传
// ══════════════════════════════════════════════════

test('★★★ 审批 sink 透传后落盘', async () => {
  const aSink = new MemoryApprovalSink();
  const r = await run({
    currentMode: 'read-only',
    requestedMode: 'workspace-write',
    justification: 'j',
    approvalAvailable: true,
    approvalSink: aSink,
    audit: AUDIT,
    preExecute: () => ({ kind: 'ask', reason: 'r' }),
    askUser: () => ({ kind: 'allow', by: 'u', at: 'x' }),
  });
  assert.equal(r.ok, true);
  assert.equal(aSink.size, 1);
  assert.equal(aSink.all()[0]?.outcome, 'allow');
});

test('★★★ 违规 sink 透传后落盘', async () => {
  const vSink = new MemoryViolationSink();
  await run({
    currentMode: 'read-only',
    requestedMode: 'workspace_write',
    violationSink: vSink,
    audit: AUDIT,
    preExecute: () => ({ kind: 'allow' }),
  });
  assert.equal(vSink.size, 1);
});
