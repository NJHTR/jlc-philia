/**
 * `apply_patch` 工具测试（A 阶段）。
 *
 * 依据 `docs/agent-page-paradigm.md §2.2「写路径只有一条：补丁」`：
 *   · 唯一的写工具是 `apply_patch`，**没有** `write_file`
 *   · 新建文件也走补丁
 *   · 审计/回滚/并发都依赖 diff
 *
 * 依据 `docs/agent-collaboration-design.md §7.2`：
 *   · `write_scope` 最高是 `workspace`，没有 `fs`
 *   · 越界必须拒绝
 *
 * ── 这组测试的重点不是"能改文件"，而是"改不了不该改的" ──
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { applyPatchTool } from '../src/tools-write.js';
import { ToolError } from '../src/tools.js';

/** 建一个临时工作区。 */
async function setup(files: Record<string, string> = {}): Promise<{
  root: string;
  ctx: { agentId: string; workspaceRoot: string; signal: AbortSignal };
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-write-'));
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path);
    await mkdir(join(abs, '..'), { recursive: true });
    await writeFile(abs, content, 'utf8');
  }
  return {
    root,
    ctx: { agentId: 'a-code', workspaceRoot: root, signal: new AbortController().signal },
    cleanup: async () => {
      await rm(root, { recursive: true, force: true });
    },
  };
}

const tool = applyPatchTool();

/** 调用工具并期望抛 ToolError。 */
async function expectToolError(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
    assert.fail('应当抛错但没有');
  } catch (e) {
    assert.ok(e instanceof ToolError, `应为 ToolError，实际 ${String(e)}`);
    assert.equal((e as ToolError).code, code);
  }
}

// ══════════════════════════════════════════════════
// ★★ 没有 write_file 这个工具
// ══════════════════════════════════════════════════

test('★★ 唯一的写工具是 apply_patch（不存在 write_file）', () => {
  assert.equal(tool.name, 'apply_patch');
  assert.notEqual(tool.name, 'write_file');
});

test('★★ 权限声明是 write + 需要审批', () => {
  assert.equal(tool.permission.workspace, 'write');
  assert.equal(tool.permission.requireApproval, true,
    '写操作默认要审批（§7.2 approval: ask 预设）');
});

test('★★ 不是幂等的（同一补丁二次应用会失败）', () => {
  assert.equal(tool.idempotent, false);
});

test('★ 副作用档位是 reversible（可反向应用）', () => {
  assert.equal(tool.sideEffect, 'reversible');
});

// ══════════════════════════════════════════════════
// ★★ 越界拒绝（§7.2：write_scope 最高 workspace）
// ══════════════════════════════════════════════════

test('★★ 拒绝绝对路径', async () => {
  const { ctx, cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute({ patch: '*** Begin Patch\n*** Add File: /etc/passwd\nx\n*** End Patch' }, ctx),
      'forbidden',
    );
  } finally {
    await cleanup();
  }
});

test('★★ 拒绝 Windows 盘符路径', async () => {
  const { ctx, cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute({ patch: '*** Begin Patch\n*** Add File: C:/Windows/x.txt\nx\n*** End Patch' }, ctx),
      'forbidden',
    );
  } finally {
    await cleanup();
  }
});

test('★★ 拒绝 ../ 越界', async () => {
  const { ctx, cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute({ patch: '*** Begin Patch\n*** Add File: ../outside.txt\nx\n*** End Patch' }, ctx),
      'forbidden',
    );
  } finally {
    await cleanup();
  }
});

test('★★ 没有工作区授权 → forbidden', async () => {
  const { cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute(
        { patch: '*** Begin Patch\n*** Add File: a.txt\nx\n*** End Patch' },
        { agentId: 'a-code', workspaceRoot: null, signal: new AbortController().signal },
      ),
      'forbidden',
    );
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 新建文件
// ══════════════════════════════════════════════════

test('★★ Add File 新建文件', async () => {
  const { root, ctx, cleanup } = await setup();
  try {
    const patch = [
      '*** Begin Patch',
      '*** Add File: docs/new.md',
      '# 标题',
      '',
      '正文',
      '*** End Patch',
    ].join('\n');
    const r = await tool.execute({ patch }, ctx);
    const content = await readFile(join(root, 'docs/new.md'), 'utf8');
    assert.ok(content.includes('# 标题'));
    assert.ok(content.includes('正文'));
    assert.equal(r.files[0]?.created, true);
    assert.equal(r.files[0]?.path, 'docs/new.md');
  } finally {
    await cleanup();
  }
});

test('★★ Add File 拒绝覆盖已有文件（防止绕过"不能整文件覆盖"）', async () => {
  const { ctx, cleanup } = await setup({ 'a.txt': '原有内容' });
  try {
    await expectToolError(
      () => tool.execute({ patch: '*** Begin Patch\n*** Add File: a.txt\n新内容\n*** End Patch' }, ctx),
      'invalid',
    );
  } finally {
    await cleanup();
  }
});

test('★ 新建时自动建父目录', async () => {
  const { root, ctx, cleanup } = await setup();
  try {
    await tool.execute({ patch: '*** Begin Patch\n*** Add File: a/b/c/d.txt\nx\n*** End Patch' }, ctx);
    const info = await stat(join(root, 'a/b/c/d.txt'));
    assert.ok(info.isFile());
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 修改文件
// ══════════════════════════════════════════════════

test('★★ Update File 修改一行', async () => {
  const { root, ctx, cleanup } = await setup({
    'a.txt': '第一行\n第二行\n第三行\n',
  });
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' 第一行',
      '-第二行',
      '+改了第二行',
      ' 第三行',
      '*** End Patch',
    ].join('\n');
    await tool.execute({ patch }, ctx);
    const content = await readFile(join(root, 'a.txt'), 'utf8');
    /*
     * 〔为什么要精确比较〕第一版断言 `!content.includes('第二行\n')` ——
     * 但「改了第二行\n」**包含**「第二行\n」这个子串，断言必然失败。
     * 那是**断言写错**，不是实现错。精确比较才可靠。
     */
    assert.equal(content, '第一行\n改了第二行\n第三行\n');
  } finally {
    await cleanup();
  }
});

test('★★ 修改不存在的文件 → not_found', async () => {
  const { ctx, cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute(
        { patch: '*** Begin Patch\n*** Update File: nope.txt\n@@\n-x\n+y\n*** End Patch' },
        ctx,
      ),
      'not_found',
    );
  } finally {
    await cleanup();
  }
});

test('★★ 上下文对不上 → invalid（不是静默跳过）', async () => {
  const { root, ctx, cleanup } = await setup({ 'a.txt': '实际内容\n' });
  try {
    await expectToolError(
      () => tool.execute(
        { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-根本不存在\n+替换\n*** End Patch' },
        ctx,
      ),
      'invalid',
    );
    // 文件必须没被改
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), '实际内容\n');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 原子性：要么全成，要么不做
// ══════════════════════════════════════════════════

test('★★ 多文件补丁：后一个失败则前一个也不落盘', async () => {
  /*
   * 构造：第一个文件合法，第二个文件不存在。
   * 如果实现是"边解析边写"，第一个文件会被改掉 —— 那是半应用状态。
   */
  const { root, ctx, cleanup } = await setup({
    'a.txt': '原始 A\n',
  });
  try {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-原始 A',
      '+改了 A',
      '*** Update File: missing.txt',
      '@@',
      '-x',
      '+y',
      '*** End Patch',
    ].join('\n');
    await expectToolError(() => tool.execute({ patch }, ctx), 'not_found');
    // a.txt 必须还是原样
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), '原始 A\n',
      '半应用状态：a.txt 不该被改');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// 输出与 diff
// ══════════════════════════════════════════════════

test('★ 输出含 added/removed 统计', async () => {
  const { ctx, cleanup } = await setup({ 'a.txt': 'a\nb\n' });
  try {
    const r = await tool.execute(
      { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n a\n-b\n+c\n+d\n*** End Patch' },
      ctx,
    );
    assert.equal(r.totalRemoved, 1);
    assert.equal(r.totalAdded, 2);
  } finally {
    await cleanup();
  }
});

test('★ 输出含 diff（审计需要）', async () => {
  const { ctx, cleanup } = await setup({ 'a.txt': 'a\n' });
  try {
    const r = await tool.execute(
      { patch: '*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** End Patch' },
      ctx,
    );
    assert.ok(r.diff.includes('a.txt'));
    assert.ok(r.diff.includes('-a'));
    assert.ok(r.diff.includes('+b'));
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// 坏补丁
// ══════════════════════════════════════════════════

test('★ 缺少 Begin/End 标记 → invalid', async () => {
  const { ctx, cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute({ patch: '*** Add File: a.txt\nx' }, ctx),
      'invalid',
    );
  } finally {
    await cleanup();
  }
});

test('★ 空补丁 → invalid', async () => {
  const { ctx, cleanup } = await setup();
  try {
    await expectToolError(
      () => tool.execute({ patch: '*** Begin Patch\n*** End Patch' }, ctx),
      'invalid',
    );
  } finally {
    await cleanup();
  }
});

test('★★ 新建段的 + 前缀被去掉（codex 格式要求带前缀）', async () => {
  /*
   * 〔第一版这里断言的是"带前缀 → invalid"，那是错的〕
   * codex / easyCode 的 apply_patch 里，Add File 段的每一行**是带 + 的**：
   *
   *     *** Add File: docs/x.md
   *     +# 标题
   *     +正文
   *
   * 所以正确行为是**去掉前缀**。断言"拒绝"会误杀正确的补丁格式。
   */
  const { root, ctx, cleanup } = await setup();
  try {
    const patch = [
      '*** Begin Patch',
      '*** Add File: docs/x.md',
      '+# 标题',
      '+正文',
      '*** End Patch',
    ].join('\n');
    await tool.execute({ patch }, ctx);
    const content = await readFile(join(root, 'docs/x.md'), 'utf8');
    assert.equal(content, '# 标题\n正文\n', '前缀应被去掉');
  } finally {
    await cleanup();
  }
});

test('★ 新建段不带前缀也接受（手写补丁）', async () => {
  const { root, ctx, cleanup } = await setup();
  try {
    const patch = [
      '*** Begin Patch',
      '*** Add File: b.txt',
      '直接写内容',
      '*** End Patch',
    ].join('\n');
    await tool.execute({ patch }, ctx);
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), '直接写内容\n');
  } finally {
    await cleanup();
  }
});
