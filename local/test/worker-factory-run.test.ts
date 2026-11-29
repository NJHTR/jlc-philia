/**
 * `buildRunCommand` 装配测试（§17 第 24 步）。
 *
 * 这一步把沙箱链接进 worker-factory 的真实装配。
 *
 * ★ 为什么要抽成函数：worker 不暴露 tools，
 *   内联装配的话"有没有挂 run_command"从外部完全不可观测 ——
 *   那正是第 130 轮问题的影子。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { buildRunCommand } from '../src/worker-factory.js';
import { ToolRegistry, executeTool, type ToolRunContext } from '../src/tools.js';

const TEST_TIMEOUT = 60_000;
const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const nodeExe = process.execPath;

function setup(): { root: string; ws: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'wfr-'));
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  return { root, ws, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ★★★ 挂载条件
// ══════════════════════════════════════════════════

test('★★★ writeScope=none → 不挂 run_command', () => {
  /*
   * 〔为什么〕read-only 下不该有执行能力。
   * 把工具藏起来比"挂上去再拒绝"更清楚：模型看不到就不会试图用。
   */
  const s = setup();
  try {
    assert.equal(buildRunCommand(s.root, 'a', s.ws, 'none'), null);
  } finally {
    s.cleanup();
  }
});

test('★★★ writeScope=read-only（若有）→ 不挂', () => {
  const s = setup();
  try {
    assert.equal(buildRunCommand(s.root, 'a', s.ws, 'read-only'), null);
  } finally {
    s.cleanup();
  }
});

test('★★★ workspaceRoot=null → 不挂', () => {
  const s = setup();
  try {
    assert.equal(buildRunCommand(s.root, 'a', null, 'workspace'), null);
  } finally {
    s.cleanup();
  }
});

test('★★★ writeScope=workspace → 挂上', () => {
  const s = setup();
  try {
    const w = buildRunCommand(s.root, 'a', s.ws, 'workspace');
    assert.notEqual(w, null);
    if (w !== null) {
      assert.equal(w.tool.name, 'run_command');
      /*
       * 〔为什么断言要这么紧〕
       * 一开始只断言 `startsWith(root)` —— 破坏"用固定路径 <root>/sandbox-tmp"
       * 仍然成立，于是抓不到。
       *
       * 收紧到"必须含 agentId"：session-temp 的命名是 `<agentId>-<sessionId>`。
       * 用固定路径就没有 agentId → 挂。
       */
      assert.ok(
        w.tempDir.includes('a-'),
        `临时目录应含 agentId（实际 ${w.tempDir}）`,
      );
      assert.ok(existsSync(w.tempDir), '临时目录应被创建');
    }
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 真实执行：整条链装配后能跑
// ══════════════════════════════════════════════════

test('★★★ 装配后的 run_command 真的能跑命令', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  const oldExe = process.env['JLC_SANDBOX_EXE'];
  process.env['JLC_SANDBOX_EXE'] = EXE;
  try {
    const w = buildRunCommand(s.root, 'a-code', s.ws, 'workspace');
    assert.notEqual(w, null);
    if (w === null) return;

    /*
     * 〔为什么要等一下〕confine 的 template 是异步填的。
     * 装配里有一个 ready Promise，但没暴露出来 —— 见下一轮的待改进项。
     */
    await new Promise((r) => setTimeout(r, 300));

    const reg = new ToolRegistry();
    reg.register(w.tool as never);
    const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
    if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');

    const ctx: ToolRunContext = {
      agentId: 'a-code',
      signal: new AbortController().signal,
      workspaceRoot: s.ws,
    };
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', 'console.log("WF-OK")'] },
      ctx,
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
    const out = JSON.parse(r.content) as { stdout: string; class: string };
    assert.equal(out.stdout.trim(), 'WF-OK');
    assert.equal(out.class, 'succeeded');
  } finally {
    if (oldExe === undefined) delete process.env['JLC_SANDBOX_EXE'];
    else process.env['JLC_SANDBOX_EXE'] = oldExe;
    s.cleanup();
  }
});

test('★★★ 装配后的 run_command 能挡住写工作区外', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  const oldExe = process.env['JLC_SANDBOX_EXE'];
  process.env['JLC_SANDBOX_EXE'] = EXE;
  try {
    const w = buildRunCommand(s.root, 'a-code', s.ws, 'workspace');
    if (w === null) {
      assert.fail('应该挂上');
      return;
    }
    await new Promise((r) => setTimeout(r, 300));

    const reg = new ToolRegistry();
    reg.register(w.tool as never);
    const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
    if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');

    const outside = join(s.root, 'outside.txt');
    await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(outside)}, 'x')`] },
      { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: s.ws },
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
    assert.equal(existsSync(outside), false, '工作区外不该被写入');
  } finally {
    if (oldExe === undefined) delete process.env['JLC_SANDBOX_EXE'];
    else process.env['JLC_SANDBOX_EXE'] = oldExe;
    s.cleanup();
  }
});

test('★★★ 装配后的 run_command 能写私有临时目录', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  const oldExe = process.env['JLC_SANDBOX_EXE'];
  process.env['JLC_SANDBOX_EXE'] = EXE;
  try {
    const w = buildRunCommand(s.root, 'a-code', s.ws, 'workspace');
    if (w === null) {
      assert.fail('应该挂上');
      return;
    }
    await new Promise((r) => setTimeout(r, 300));

    const reg = new ToolRegistry();
    reg.register(w.tool as never);
    const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
    if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');

    const f = join(w.tempDir, 'wf-temp.txt');
    await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(f)}, 'x')`] },
      { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: s.ws },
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
    assert.equal(existsSync(f), true, '临时目录应可写');
  } finally {
    if (oldExe === undefined) delete process.env['JLC_SANDBOX_EXE'];
    else process.env['JLC_SANDBOX_EXE'] = oldExe;
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 沙箱不可用 → fail-closed
// ══════════════════════════════════════════════════

test('★★★ 沙箱 exe 不存在 → 调用时报错而不是静默无隔离跑', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这是不变式 1〕绝不静默无隔离运行。
   *
   * 〔怎么验证〕把 exePath 指到不存在的位置。
   * confine 会抛"策略尚未就绪"（因为 template 永远是 null）。
   */
  const s = setup();
  const oldExe = process.env['JLC_SANDBOX_EXE'];
  process.env['JLC_SANDBOX_EXE'] = join(s.root, 'no-such-sandbox.exe');
  try {
    const w = buildRunCommand(s.root, 'a-code', s.ws, 'workspace');
    if (w === null) {
      assert.fail('应该挂上');
      return;
    }
    await new Promise((r) => setTimeout(r, 300));

    const reg = new ToolRegistry();
    reg.register(w.tool as never);
    const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
    if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');

    const outside = join(s.root, 'should-not-exist.txt');
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(outside)}, 'x')`] },
      { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: s.ws },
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
    /*
     * 〔断言什么〕命令必须**失败**，且文件不能被写。
     * 后者才是硬证据：若静默降级到无沙箱，文件会被写出来。
     */
    assert.equal(existsSync(outside), false, '沙箱不可用时不能无隔离跑');
    assert.equal(r.ok, false, '命令应该失败（fail-closed）');
  } finally {
    if (oldExe === undefined) delete process.env['JLC_SANDBOX_EXE'];
    else process.env['JLC_SANDBOX_EXE'] = oldExe;
    s.cleanup();
  }
});
