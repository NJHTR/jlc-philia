/**
 * 读侧硬链接泄漏的修复（§17 第 40 步）。
 *
 * ★ 第 39 步修了**写**侧（FileFence 拒 nlink>1）。
 * 但**读**侧没有 —— `resolveInWorkspace` 只做词法检查。
 *
 * ★ 而且发现 `grep` **完全绕过** resolveInWorkspace：
 * 它遍历目录时对每个 entry 直接 readFile。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { grepTool, listTool, readFileTool, resolveInWorkspace } from '../src/tools-fs.js';
import { ToolError } from '../src/tools.js';

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'rdhl-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });

  /* 工作区外的秘密 */
  const secret = join(tmp, 'secret.txt');
  writeFileSync(secret, 'TOP-SECRET-OUTSIDE', 'utf8');

  /* 工作区内的硬链接指向它 */
  const link = join(ws, 'innocent.txt');
  linkSync(secret, link);

  /* 工作区内的普通文件 */
  const plain = join(ws, 'plain.txt');
  writeFileSync(plain, 'normal content', 'utf8');

  const ctx = { agentId: 'a', signal: new AbortController().signal, workspaceRoot: ws };

  return { tmp, ws, secret, link, plain, ctx, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ★★★ resolveInWorkspace 本身
// ══════════════════════════════════════════════════

test('★★★ resolveInWorkspace 拒绝硬链接', () => {
  const s = setup();
  try {
    assert.throws(() => resolveInWorkspace(s.ctx, 'innocent.txt'), /硬链接/);
  } finally {
    s.cleanup();
  }
});

test('★★★ resolveInWorkspace 放行普通文件', () => {
  const s = setup();
  try {
    const abs = resolveInWorkspace(s.ctx, 'plain.txt');
    assert.equal(abs, s.plain);
  } finally {
    s.cleanup();
  }
});

test('★★ resolveInWorkspace 放行不存在的路径（新建/读不存在的文件）', () => {
  /*
   * 〔为什么必须放行〕
   * 不存在的路径不可能是硬链接。若这里抛错，
   * read_file 对"文件不存在"会报 forbidden 而不是 not_found ——
   * 那是错误的错误码。
   */
  const s = setup();
  try {
    const abs = resolveInWorkspace(s.ctx, 'nope.txt');
    assert.equal(abs, join(s.ws, 'nope.txt'));
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ read_file 端到端
// ══════════════════════════════════════════════════

test('★★★ read_file 读硬链接 → forbidden（不泄漏内容）', { timeout: 30_000 }, async () => {
  const s = setup();
  try {
    const tool = readFileTool();
    await assert.rejects(
      async () => tool.execute({ path: 'innocent.txt' }, s.ctx),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ read_file 读普通文件 → 正常返回内容', { timeout: 30_000 }, async () => {
  const s = setup();
  try {
    const tool = readFileTool();
    const r = await tool.execute({ path: 'plain.txt' }, s.ctx);
    assert.match(r.lines.join('\n'), /normal content/);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ grep 的遍历绕过（最隐蔽的一条）
// ══════════════════════════════════════════════════

test('★★★ grep 遍历时不读硬链接文件（内容不泄漏）', { timeout: 30_000 }, async () => {
  /*
   * 〔为什么这条最重要〕
   * resolveInWorkspace 只在**入口**检查用户给的路径。
   * grep 会**遍历目录**，对每个 entry 直接 readFile ——
   * **不经过 resolveInWorkspace**。
   *
   * 所以：工作区里放一个硬链接文件 → grep 会遍历到它 → 直接读内容 → 泄漏。
   *
   * 这条测试搜 "TOP-SECRET" —— 只有工作区外那个秘密文件有这个词。
   * 若 grep 泄漏，它会在 innocent.txt 里找到。
   */
  const s = setup();
  try {
    const tool = grepTool();
    const r = await tool.execute({ pattern: 'TOP-SECRET', path: '.' }, s.ctx);
    assert.equal(r.matches.length, 0, `不该找到任何匹配（泄漏了 ${r.matches.length} 条）`);
  } finally {
    s.cleanup();
  }
});

test('★★★ grep 仍能搜到普通文件里的内容（没误伤）', { timeout: 30_000 }, async () => {
  const s = setup();
  try {
    const tool = grepTool();
    const r = await tool.execute({ pattern: 'normal content', path: '.' }, s.ctx);
    assert.ok(r.matches.length > 0, '普通文件里的内容应该能搜到');
    assert.equal(r.matches[0]?.path, 'plain.txt');
  } finally {
    s.cleanup();
  }
});

test('★★★ grep 直接指定硬链接路径 → 被拒', { timeout: 30_000 }, async () => {
  const s = setup();
  try {
    const tool = grepTool();
    await assert.rejects(
      async () => tool.execute({ pattern: 'TOP-SECRET', path: 'innocent.txt' }, s.ctx),
      (e: unknown) => e instanceof ToolError && e.code === 'forbidden',
    );
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ list：只暴露名字与大小，不泄漏内容（如实标注）
// ══════════════════════════════════════════════════

test('★★ list 会列出硬链接的文件名（但**不泄漏内容**）', { timeout: 30_000 }, async () => {
  /*
   * 〔这条记录一个**未修的次要问题**〕
   * list 遍历目录时会列出共链接的文件名与大小。
   * 那是"知道有个这个名字" —— 不是内容泄漏。
   *
   * 修它的代价：list 要额外 stat 每个 entry（已经 stat 了，取 nlink 就行）。
   * 但**列出文件名不等于泄漏** —— 那个文件名在工作区里本来就可见。
   *
   * 所以如实标注：**未修，因为严重性低**。
   */
  const s = setup();
  try {
    const tool = listTool();
    const r = await tool.execute({ path: '.', recursive: false }, s.ctx);
    const names = r.entries.map((e) => e.name);
    assert.ok(names.includes('innocent.txt'), 'list 会列出硬链接的名字');
    /*
     * 〔关键：确认没泄漏内容〕
     * ListEntry 只有 name / kind / size —— 没有 content 字段。
     */
    const entry = r.entries.find((e) => e.name === 'innocent.txt');
    assert.notEqual(entry, undefined);
    assert.equal('content' in (entry ?? {}), false, 'list 不带内容');
  } finally {
    s.cleanup();
  }
});
