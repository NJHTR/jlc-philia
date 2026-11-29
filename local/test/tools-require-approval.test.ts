/**
 * `requireApproval` 生效测试（§17 第 28 步）。
 *
 * 实测缺口：`requireApproval` 在 5 个文件里出现 12 次，**全是在工具定义里声明**；
 * `tools.ts` 里只有类型定义 —— **没有任何代码读它发起审批**。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ToolRegistry, executeTool, type ToolDefinition, type ToolRunContext } from '../src/tools.js';

function makeDef(requireApproval: boolean): ToolDefinition {
  return {
    name: 'demo',
    description: 'demo',
    parameters: { type: 'object', properties: {}, required: [] },
    output: { type: 'object', properties: {}, required: [] },
    permission: { workspace: 'write', requireApproval },
    idempotent: false,
    sideEffect: 'reversible',
    timeoutMs: 5000,
    failureCodes: ['forbidden', 'invalid', 'transient', 'unknown'],
    kind: 'edit',
    isConcurrencySafe: () => false,
    execute: async () => ({ done: true }),
  };
}

function registry(requireApproval: boolean): ToolRegistry {
  const reg = new ToolRegistry();
  reg.register(makeDef(requireApproval) as unknown as ToolDefinition);
  const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
  if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'demo');
  return reg;
}

const CTX: ToolRunContext = {
  agentId: 'a-code',
  signal: new AbortController().signal,
  workspaceRoot: '/w',
};

async function run(requireApproval: boolean, opts: Parameters<typeof executeTool>[5]) {
  return executeTool(registry(requireApproval), 'a-code', 'demo', {}, CTX, opts ?? {});
}

// ══════════════════════════════════════════════════
// ★★★ requireApproval=true + 没有 preExecute → ask → 无通道则拒
// ══════════════════════════════════════════════════

test('★★★ requireApproval=true 且无 preExecute 且无审批通道 → 拒绝', async () => {
  /*
   * 〔这是本步修的核心缺口〕
   * 修复前：requireApproval 完全被忽略 → 直接跑。
   * 修复后：转成 ask → 没有审批通道 → fail-closed 拒绝。
   */
  const r = await run(true, {});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
  assert.match(r.content, /需要审批但没有审批通道/);
});

test('★★★ requireApproval=true 且无 preExecute 但有通道 → 走审批', async () => {
  const r = await run(true, {
    approvalAvailable: true,
    askUser: () => ({ kind: 'allow', by: 'u', at: 'x' }),
  });
  assert.equal(r.ok, true, '批准后应执行');
});

test('★★★ requireApproval=true 且通道拒绝 → 不执行', async () => {
  const r = await run(true, {
    approvalAvailable: true,
    askUser: () => ({ kind: 'deny', by: 'u', reason: '不行', at: 'x' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
});

test('★★★ requireApproval=false 且无 preExecute → 直接跑', async () => {
  const r = await run(false, {});
  assert.equal(r.ok, true);
});

// ══════════════════════════════════════════════════
// ★★★ preExecute 给了就以它为准（不被 requireApproval 覆盖）
// ══════════════════════════════════════════════════

test('★★★ preExecute 返回 allow → 即使 requireApproval=true 也放行', async () => {
  /*
   * 〔为什么这是对的〕
   * preExecute 的语义是"前置闸门" —— 返回 allow 就是**调用方已经批准了**
   * （可能已经走过审批流程）。再强制转成 ask 是重复打扰。
   *
   * 〔上一版我写错了〕
   * 我让 requireApproval 覆盖 allow → 调用方永远批不了。
   * 那会导致 run_command 在任何有人闸门的场景下都无法执行。
   */
  const r = await run(true, { preExecute: () => ({ kind: 'allow' }) });
  assert.equal(r.ok, true, '调用方已批准，不该再问');
});

test('★★ preExecute 返回 deny → 拒绝（比 requireApproval 更严）', async () => {
  const r = await run(false, { preExecute: () => ({ kind: 'deny', reason: '不许' }) });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'forbidden');
});

test('★★ preExecute 返回 ask → 走审批', async () => {
  const r = await run(false, {
    preExecute: () => ({ kind: 'ask', reason: '要问' }),
    approvalAvailable: true,
    askUser: () => ({ kind: 'allow', by: 'u', at: 'x' }),
  });
  assert.equal(r.ok, true);
});

test('★★ preExecute 返回 cancel → 取消', async () => {
  const r = await run(false, { preExecute: () => ({ kind: 'cancel' }) });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'transient');
});

// ══════════════════════════════════════════════════
// ★★ 真实的 run_command / apply_patch 都声明了 true
// ══════════════════════════════════════════════════

test('★★★ 真实的 apply_patch 声明 requireApproval=true', async () => {
  const { applyPatchTool } = await import('../src/tools-write.js');
  const def = applyPatchTool();
  assert.equal(def.permission.requireApproval, true);

  /*
   * 〔验证它真的生效〕没有 preExecute 且没有审批通道 → 应该被拒。
   */
  const reg = new ToolRegistry();
  reg.register(def as unknown as ToolDefinition);
  const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
  if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'apply_patch');

  const r = await executeTool(
    reg,
    'a-code',
    'apply_patch',
    { patch: '*** Begin Patch\n*** End Patch' },
    CTX,
    {},
  );
  assert.equal(r.ok, false);
  assert.match(r.content, /需要审批/, 'apply_patch 现在会要求审批');
});
