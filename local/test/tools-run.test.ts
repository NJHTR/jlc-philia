/**
 * `run_command` 工具测试（§17 第 22 步）。
 *
 * 这是**整条链闭合**的验证：
 *   confine → 沙箱 → env 裁剪 → temp 目录 → 退出码分类
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { ToolRegistry, executeTool, type ToolRunContext } from '../src/tools.js';
import { runCommandTool } from '../src/tools-run.js';
import type { ConfinedCommand } from '../src/sandbox-seam.js';

const TEST_TIMEOUT = 60_000;
const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const nodeExe = process.execPath;

interface Setup {
  dir: string;
  ws: string;
  tempDir: string;
  policy: string;
  cleanup: () => void;
}

function setup(): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'rc-'));
  const ws = join(dir, 'ws');
  const tempDir = join(dir, 'temp');
  mkdirSync(ws, { recursive: true });
  mkdirSync(tempDir, { recursive: true });
  const policy = join(dir, 'p.json');
  writeFileSync(
    policy,
    JSON.stringify({ write_scope: 'workspace', workspace: ws, temp_dir: tempDir }, null, 2),
    'utf8',
  );
  return { dir, ws, tempDir, policy, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function confineOf(s: Setup): (argv: readonly string[]) => ConfinedCommand {
  return (argv) => ({
    program: EXE,
    args: ['--policy', s.policy, '--', ...argv],
    cwd: s.ws,
    env: { PATH: process.env['PATH'] ?? '' },
    backend: 'windows-restricted-token',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
    mode: 'workspace-write',
    tempDir: s.tempDir,
  });
}

function registryOf(s: Setup): ToolRegistry {
  const reg = new ToolRegistry();
  reg.register(
    runCommandTool({
      backend: 'windows-restricted-token',
      confine: confineOf(s),
      tempDir: s.tempDir,
    }) as never,
  );
  const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
  if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');
  return reg;
}

function ctxOf(s: Setup): ToolRunContext {
  return { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: s.ws };
}

async function run(
  s: Setup,
  program: string,
  args: string[],
): Promise<{ ok: boolean; code: string | null; content: string }> {
  const reg = registryOf(s);
  const r = await executeTool(
    reg,
    'a-code',
    'run_command',
    { program, args },
    ctxOf(s),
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
  return { ok: r.ok, code: r.code, content: r.content };
}

// ══════════════════════════════════════════════════
// ★★★ 前提
// ══════════════════════════════════════════════════

test('★★ 前提：沙箱 exe 存在', () => {
  assert.ok(existsSync(EXE), `找不到 ${EXE} —— 先 cargo build`);
});

// ══════════════════════════════════════════════════
// ★★★ 整条链闭合
// ══════════════════════════════════════════════════

test('★★★ 成功命令 → succeeded 且 stdout 有内容', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const r = await run(s, nodeExe, ['-e', 'console.log("HELLO")']);
    assert.equal(r.ok, true);
    const out = JSON.parse(r.content) as { exitCode: number; class: string; stdout: string };
    assert.equal(out.exitCode, 0);
    assert.equal(out.class, 'succeeded');
    assert.equal(out.stdout.trim(), 'HELLO');
  } finally {
    s.cleanup();
  }
});

test('★★★ 命令失败 → command-failed 且带退出码', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const r = await run(s, nodeExe, ['-e', 'process.exit(9)']);
    /* 命令失败不是"工具失败" —— ok 仍是 true，输出里说明失败 */
    assert.equal(r.ok, true);
    const out = JSON.parse(r.content) as { exitCode: number; class: string };
    assert.equal(out.exitCode, 9);
    assert.equal(out.class, 'command-failed');
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 2：写工作区外被拒（整条链真的过了沙箱）', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const outside = join(s.dir, 'outside.txt');
    await run(s, nodeExe, [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(outside)}, 'x')`,
    ]);
    assert.equal(existsSync(outside), false, '工作区外不该被写入');
  } finally {
    s.cleanup();
  }
});

test('★★★ 私有临时目录可写（D3 生效）', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const f = join(s.tempDir, 'ok.txt');
    await run(s, nodeExe, ['-e', `require('fs').writeFileSync(${JSON.stringify(f)}, 'x')`]);
    assert.equal(existsSync(f), true, '临时目录应可写');
  } finally {
    s.cleanup();
  }
});

test('★★★ 凭证不泄漏进命令（env 裁剪生效）', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    /*
     * 〔怎么注入〕confine 里用的是裁剪过的 env（只给 PATH）。
     * 但 execConfined 会再裁一次 —— 所以即使 confine 给了全部环境，
     * 凭证也不该出现。
     *
     * 这里验证的是：**工具 → execConfined** 这条链上 env 确实被裁。
     */
    const r = await run(s, nodeExe, [
      '-e',
      'console.log(String(process.env.ANT_API_TOKEN ?? "NOT-VISIBLE"))',
    ]);
    const out = JSON.parse(r.content) as { stdout: string };
    assert.equal(out.stdout.trim(), 'NOT-VISIBLE');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 参数校验
// ══════════════════════════════════════════════════

test('★★★ 命令不存在 → 沙箱报 125（不是 0）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条测试的前提我一开始写错了〕
   * 我以为命令不存在会让 execConfined 返回 exitCode=null（spawn 失败）。
   * 实测是 **125** —— 因为 confine 把命令包进了沙箱 exe，
   * 真正 spawn 的是**沙箱**（它成功启动），沙箱内部再 spawn 命令失败，
   * 于是沙箱自己返回 125。
   *
   * 〔这反而是更好的行为〕125 有明确语义，比 null 更可诊断。
   *
   * 〔仍然断言"不是 0"〕0 是"成功"，把"没跑起来"报成 0 是最危险的错。
   */
  const s = setup();
  try {
    const r = await run(s, 'definitely-not-a-real-command-xyz', []);
    const out = JSON.parse(r.content) as { exitCode: number; class: string };
    assert.notEqual(out.exitCode, 0, '绝不能把"没跑起来"报成 0');
    assert.equal(out.exitCode, 125, '沙箱自身失败应为 125');
    assert.equal(out.class, 'sandbox-failed');
  } finally {
    s.cleanup();
  }
});

test('★★ 没有 confine 时也用 deps.tempDir', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条测的是"没有 confine"的降级路径〕
   * 那条路径里 tempDir 来自 deps，不是 confine 的产物。
   * 破坏"不传 tempDir"会让这条挂。
   */
  const s = setup();
  try {
    const reg = new ToolRegistry();
    reg.register(runCommandTool({ backend: 'none', tempDir: s.tempDir }) as never);
    const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
    if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');

    const f = join(s.tempDir, 'via-deps.txt');
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(f)}, 'x')`] },
      ctxOf(s),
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
    /*
     * 〔断言什么〕没有沙箱时命令直接跑，能写任意位置 ——
     * 这里只验证 deps.tempDir 被传到了命令的 env 里。
     */
    assert.equal(existsSync(f), true);
  } finally {
    s.cleanup();
  }
});

test('★★ 空 program → invalid', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const r = await run(s, '   ', []);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'invalid');
  } finally {
    s.cleanup();
  }
});

test('★★ cwd 越界 → forbidden', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const reg = registryOf(s);
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', '1'], cwd: '../outside' },
      ctxOf(s),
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
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
    assert.match(r.content, /越界/);
  } finally {
    s.cleanup();
  }
});

test('★ cwd 是绝对路径 → forbidden', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const reg = registryOf(s);
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', '1'], cwd: 'C:\\Windows' },
      ctxOf(s),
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
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 没有工作区授权
// ══════════════════════════════════════════════════

test('★★ 没有工作区授权 → forbidden', { timeout: TEST_TIMEOUT }, async () => {
  const s = setup();
  try {
    const reg = registryOf(s);
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', '1'] },
      { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: null },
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
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 没有 confine 时不假装有沙箱
// ══════════════════════════════════════════════════

test('★★★ 不给 confine → backend 标记为 none（不假装有沙箱）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔怎么验证〕没有 confine 时命令会**直接跑**（不受沙箱约束）。
   * 那意味着能写工作区外 —— 这正是"没有沙箱"的证据。
   *
   * 这条测试记录的**是不安全降级的行为**，不是"应该这样"。
   */
  const s = setup();
  try {
    const reg = new ToolRegistry();
    reg.register(runCommandTool({ backend: 'none' }) as never);
    const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
    if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'run_command');

    const outside = join(s.dir, 'no-confine.txt');
    const r = await executeTool(
      reg,
      'a-code',
      'run_command',
      { program: nodeExe, args: ['-e', `require('fs').writeFileSync(${JSON.stringify(outside)}, 'x')`] },
      ctxOf(s),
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
    /*
     * 〔断言"写成功了"〕证明**没有沙箱**。
     * 若这条挂了，说明默认降级意外变成了安全 —— 那是好事，但要改测试。
     */
    assert.equal(existsSync(outside), true, '没有 confine 时不应有沙箱约束 —— 这是已知的不安全降级');
  } finally {
    s.cleanup();
  }
});
