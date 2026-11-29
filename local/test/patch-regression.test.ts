/**
 * 回归测试：两个互相掩护的 bug（第 99 轮发现）。
 *
 * ══════════════════════════════════════════════════
 * bug ①：`parsePatch` 遇到新文件段时不 flush 上一个 hunk
 * ══════════════════════════════════════════════════
 *
 * 后果：多文件补丁里，**除最后一个文件外，前面的 hunks 全丢**。
 *
 * 而 `applyHunks(content, [])` 合法地返回「原内容不变」——
 * 于是"改动看着成功、文件其实没变"。**静默失效，不报错。**
 *
 * ══════════════════════════════════════════════════
 * bug ②：`apply_patch` 边算边写 → 半应用
 * ══════════════════════════════════════════════════
 *
 * bug ① 掩盖了它：前面文件的 hunks 是空的，写回去等于没改，
 * 所以看起来"原子"。修好 ① 之后半应用立刻暴露。
 *
 * **两个 bug 互相掩护** —— 这正是为什么"测试通过"不等于"功能正确"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { parsePatch } from '../src/patch.js';
import { applyPatchTool } from '../src/tools-write.js';
import { ToolError } from '../src/tools.js';

// ══════════════════════════════════════════════════
// bug ①：多文件补丁的 hunks 不能丢
// ══════════════════════════════════════════════════

test('★★ 回归 ①：多文件补丁，每个文件的 hunks 都保留', () => {
  const parsed = parsePatch(
    [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      '-旧 A',
      '+新 A',
      '*** Update File: b.txt',
      '@@',
      '-旧 B',
      '+新 B',
      '*** End Patch',
    ].join('\n'),
  );
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0]?.hunks.length, 1, 'a.txt 的 hunk 不能丢');
  assert.equal(parsed.files[1]?.hunks.length, 1, 'b.txt 的 hunk 不能丢');
  assert.equal(parsed.files[0]?.hunks[0]?.lines[0]?.text, '旧 A');
});

test('★★ 回归 ①：三个文件也都不丢', () => {
  const parsed = parsePatch(
    [
      '*** Begin Patch',
      '*** Update File: x.txt', '@@', '-x', '+X',
      '*** Update File: y.txt', '@@', '-y', '+Y',
      '*** Update File: z.txt', '@@', '-z', '+Z',
      '*** End Patch',
    ].join('\n'),
  );
  assert.deepEqual(parsed.files.map((f) => f.hunks.length), [1, 1, 1]);
});

test('★ 回归 ①：Update 段之后接 Add 段，前者的 hunks 也要保留', () => {
  const parsed = parsePatch(
    [
      '*** Begin Patch',
      '*** Update File: a.txt', '@@', '-旧', '+新',
      '*** Add File: b.txt', '+内容',
      '*** End Patch',
    ].join('\n'),
  );
  assert.equal(parsed.files[0]?.hunks.length, 1, 'Update 段的 hunk 不能丢');
  assert.equal(parsed.files[0]?.kind, 'update');
  assert.equal(parsed.files[1]?.kind, 'add');
  assert.equal(parsed.files[1]?.content, '内容\n');
});

// ══════════════════════════════════════════════════
// bug ②：原子性
// ══════════════════════════════════════════════════

const tool = applyPatchTool();

async function setup(files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), 'jlc-atomic-'));
  for (const [p, c] of Object.entries(files)) {
    await writeFile(join(root, p), c, 'utf8');
  }
  return {
    root,
    ctx: { agentId: 'a-code', workspaceRoot: root, signal: new AbortController().signal },
    cleanup: async () => rm(root, { recursive: true, force: true }),
  };
}

test('★★ 回归 ②：多文件里后一个不存在 → 前一个不被改（原子）', async () => {
  const { root, ctx, cleanup } = await setup({ 'a.txt': '原始 A\n' });
  try {
    await assert.rejects(
      () => tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: a.txt', '@@', '-原始 A', '+改了 A',
          '*** Update File: missing.txt', '@@', '-x', '+y',
          '*** End Patch',
        ].join('\n'),
      }, ctx),
      (e: unknown) => e instanceof ToolError && e.code === 'not_found',
    );
    assert.equal(
      await readFile(join(root, 'a.txt'), 'utf8'),
      '原始 A\n',
      '半应用：a.txt 不该被改',
    );
  } finally {
    await cleanup();
  }
});

test('★★ 回归 ②：后一个上下文对不上 → 前一个不被改', async () => {
  const { root, ctx, cleanup } = await setup({ 'a.txt': '原始 A\n', 'b.txt': '实际 B\n' });
  try {
    await assert.rejects(
      () => tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: a.txt', '@@', '-原始 A', '+改了 A',
          '*** Update File: b.txt', '@@', '-根本不存在', '+替换',
          '*** End Patch',
        ].join('\n'),
      }, ctx),
      (e: unknown) => e instanceof ToolError && e.code === 'invalid',
    );
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), '原始 A\n');
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), '实际 B\n');
  } finally {
    await cleanup();
  }
});

test('★★ 回归 ②：后一个路径越界 → 前一个不被改', async () => {
  const { root, ctx, cleanup } = await setup({ 'a.txt': '原始 A\n' });
  try {
    await assert.rejects(
      () => tool.execute({
        patch: [
          '*** Begin Patch',
          '*** Update File: a.txt', '@@', '-原始 A', '+改了 A',
          '*** Update File: ../out.txt', '@@', '-x', '+y',
          '*** End Patch',
        ].join('\n'),
      }, ctx),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), '原始 A\n');
  } finally {
    await cleanup();
  }
});

test('★★ 回归 ② 反向：正常的两个文件都要被改（证明不是"什么都不做"）', async () => {
  /*
   * 〔为什么这条必须有〕原子性测试容易写得"太容易通过"：
   * 一个什么都不做的实现也能让"文件原样"成立。
   * 这条证明**成功的路径确实改了文件**。
   */
  const { root, ctx, cleanup } = await setup({ 'a.txt': '原始 A\n', 'b.txt': '原始 B\n' });
  try {
    const r = await tool.execute({
      patch: [
        '*** Begin Patch',
        '*** Update File: a.txt', '@@', '-原始 A', '+改了 A',
        '*** Update File: b.txt', '@@', '-原始 B', '+改了 B',
        '*** End Patch',
      ].join('\n'),
    }, ctx);
    assert.equal(await readFile(join(root, 'a.txt'), 'utf8'), '改了 A\n');
    assert.equal(await readFile(join(root, 'b.txt'), 'utf8'), '改了 B\n');
    assert.equal(r.totalAdded, 2);
    assert.equal(r.totalRemoved, 2);
  } finally {
    await cleanup();
  }
});
