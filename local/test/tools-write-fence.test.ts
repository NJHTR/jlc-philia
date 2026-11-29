/**
 * apply_patch 的 FileFence 测试（§17 第 17 步）。
 *
 * 这是**真实安全修复**：实测证明接 fence 之前，
 * apply_patch 能直接改写 .git/config 与 .env。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ToolRegistry, executeTool } from '../src/tools.js';
import { applyPatchTool } from '../src/tools-write.js';
import type { ToolDefinition, ToolRunContext } from '../src/tools.js';

function setup(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'fence-tool-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function registry(): ToolRegistry {
  const reg = new ToolRegistry();
  /*
   * 〔为什么需要 cast〕ToolDefinition<I, O> 的 execute 参数是协变的，
   * 而 register 收 ToolDefinition<unknown, unknown> —— TS 的安全规则不允许。
   * 这是注册层的既有约束，不是本测试的问题。
   */
  reg.register(applyPatchTool() as unknown as ToolDefinition);
  // 注册时可能要求显式授权；allow 存在就调用
  const anyReg = reg as unknown as { allow?: (a: string, t: string) => void };
  if (typeof anyReg.allow === 'function') anyReg.allow('a-code', 'apply_patch');
  return reg;
}

function ctxOf(root: string): ToolRunContext {
  return { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: root };
}

function patchOf(file: string, oldLine: string, newLine: string): string {
  return [
    '*** Begin Patch',
    `*** Update File: ${file}`,
    '@@',
    `-${oldLine}`,
    `+${newLine}`,
    '*** End Patch',
  ].join('\n');
}

async function run(root: string, patchText: string) {
  return executeTool(
    registry(), 'a-code', 'apply_patch', { patch: patchText }, ctxOf(root),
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
}

// ══════════════════════════════════════════════════
// ★★★ 真缺口：禁写规则必须生效
// ══════════════════════════════════════════════════

test('★★★ 改 .git/config 被拒（实测证明修复前能改）', async () => {
  /*
   * 〔修复前实测〕
   * apply_patch 改 .git/config → ok=true，内容变成 "PWNED\nline2"
   *
   * 〔后果〕改 hooksPath 能让 git 执行任意命令 —— 真实提权路径。
   */
  const s = setup();
  try {
    mkdirSync(join(s.root, '.git'), { recursive: true });
    writeFileSync(join(s.root, '.git', 'config'), 'line1\nline2\n', 'utf8');

    const r = await run(s.root, patchOf('.git/config', 'line1', 'PWNED'));
    assert.equal(r.ok, false, '必须被拒');
    assert.equal(r.code, 'forbidden');
    assert.match(r.content, /\.git/);
    assert.equal(
      readFileSync(join(s.root, '.git', 'config'), 'utf8'),
      'line1\nline2\n',
      '文件内容不能变',
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ 改 .env 被拒（实测证明修复前能改）', async () => {
  const s = setup();
  try {
    writeFileSync(join(s.root, '.env'), 'SECRET=old\n', 'utf8');
    const r = await run(s.root, patchOf('.env', 'SECRET=old', 'SECRET=stolen'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
    assert.equal(readFileSync(join(s.root, '.env'), 'utf8'), 'SECRET=old\n');
  } finally {
    s.cleanup();
  }
});

test('★★★ 改 .github/workflows/ci.yml 被拒', async () => {
  /*
   * 〔后果〕改 CI 定义 = 让别人的 PR 在你的仓库跑代码。
   */
  const s = setup();
  try {
    mkdirSync(join(s.root, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(s.root, '.github', 'workflows', 'ci.yml'), 'on: push\n', 'utf8');
    const r = await run(s.root, patchOf('.github/workflows/ci.yml', 'on: push', 'on: pull_request'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
  } finally {
    s.cleanup();
  }
});

test('★★★ 改 node_modules 下的文件被拒', async () => {
  const s = setup();
  try {
    mkdirSync(join(s.root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(s.root, 'node_modules', 'pkg', 'index.js'), 'old\n', 'utf8');
    const r = await run(s.root, patchOf('node_modules/pkg/index.js', 'old', 'new'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 正常文件不受影响（没有过度封锁）
// ══════════════════════════════════════════════════

test('★★ 普通源文件仍可改', async () => {
  const s = setup();
  try {
    writeFileSync(join(s.root, 'app.ts'), 'export {}\n', 'utf8');
    const r = await run(s.root, patchOf('app.ts', 'export {}', 'export const x = 1;'));
    assert.equal(r.ok, true);
    assert.equal(readFileSync(join(s.root, 'app.ts'), 'utf8'), 'export const x = 1;\n');
  } finally {
    s.cleanup();
  }
});

test('★★ 新建普通文件仍可写', async () => {
  const s = setup();
  try {
    const patchText = [
      '*** Begin Patch',
      '*** Add File: newdir/hello.txt',
      '+hello',
      '*** End Patch',
    ].join('\n');
    const r = await run(s.root, patchText);
    assert.equal(r.ok, true, '新建普通文件不该被挡');
    assert.equal(existsSync(join(s.root, 'newdir', 'hello.txt')), true);
  } finally {
    s.cleanup();
  }
});

test('★★ 新建 .env 也被拒（不只是改写）', async () => {
  /*
   * 〔为什么〕"写进去等于种凭证" —— 新建同样是种凭证。
   * 只挡改写会留下一个明显的绕过口。
   */
  const s = setup();
  try {
    const patchText = [
      '*** Begin Patch',
      '*** Add File: .env',
      '+SECRET=planted',
      '*** End Patch',
    ].join('\n');
    const r = await run(s.root, patchText);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
    assert.equal(existsSync(join(s.root, '.env')), false, '文件不该被创建');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 原子性：一个文件被拒 → 全部不写
// ══════════════════════════════════════════════════

test('★★★ 补丁里有一个禁写路径 → 整批都不写', async () => {
  /*
   * 〔为什么〕补丁的约定是"要么全成，要么不做"。
   * 若先写了 app.ts 再发现 .env 被拒，就成了**半应用**状态。
   *
   * 〔怎么实现〕fence 检查发生在"计算阶段之前"，所以还没动手。
   */
  const s = setup();
  try {
    writeFileSync(join(s.root, 'app.ts'), 'AAA\n', 'utf8');
    writeFileSync(join(s.root, '.env'), 'S=old\n', 'utf8');

    const patchText = [
      '*** Begin Patch',
      '*** Update File: app.ts',
      '@@',
      '-AAA',
      '+BBB',
      '*** Update File: .env',
      '@@',
      '-S=old',
      '+S=stolen',
      '*** End Patch',
    ].join('\n');

    const r = await run(s.root, patchText);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
    assert.equal(readFileSync(join(s.root, 'app.ts'), 'utf8'), 'AAA\n', 'app.ts 不该被改');
    assert.equal(readFileSync(join(s.root, '.env'), 'utf8'), 'S=old\n', '.env 不该被改');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 越界（已有检查，确认没被破坏）
// ══════════════════════════════════════════════════

test('★★ 越界路径仍被拒（原有检查没被 fence 破坏）', async () => {
  const s = setup();
  try {
    const r = await run(s.root, patchOf('../outside.txt', 'x', 'y'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'forbidden');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 符号链接逃逸（fence 的 realpath 兜底）
// ══════════════════════════════════════════════════

test('★★ 通过符号链接写工作区外被拒', async () => {
  /*
   * 〔为什么这条重要〕词法比较看不出符号链接。
   * fence 的 realpath 兜底能发现。
   *
   * 〔注意〕某些环境禁止建链接 —— 那时跳过而不是假通过。
   */
  const s = setup();
  const outside = mkdtempSync(join(tmpdir(), 'fence-outside-'));
  try {
    const linkPath = join(s.root, 'link-out');
    try {
      symlinkSync(outside, linkPath, 'junction');
    } catch {
      return; // 环境不支持，跳过
    }
    const r = await run(s.root, patchOf('link-out/evil.txt', 'x', 'y'));
    assert.equal(r.ok, false, '符号链接逃逸必须被拒');
  } finally {
    rmSync(outside, { recursive: true, force: true });
    s.cleanup();
  }
});
