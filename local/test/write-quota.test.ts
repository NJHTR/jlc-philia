/**
 * §12.2 写配额 + 多文件 add 解析修复（验收 #16）。
 *
 * ★ 这一轮由探针发现的真 bug：
 *   多文件 `*** Add File:` 里，**除最后一个，前面的内容全丢**（contentLen=0）。
 *
 * ★ 以及设计矛盾：
 *   单文件 8 MB 与补丁总量 2 MB 互相矛盾 —— 后者先触发，
 *   前者是死代码。如实标注。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAX_FILE_BYTES, MAX_PATCH_BYTES, applyPatchTool } from '../src/tools-write.js';
import { parsePatch } from '../src/patch.js';
import { ToolError } from '../src/tools.js';

const MiB = 1024 * 1024;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'q16-'));
  return { tmp, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

async function runPatch(root: string, patch: string) {
  const tool = applyPatchTool();
  const ctx = { agentId: 'a', signal: new AbortController().signal, workspaceRoot: root };
  try {
    const r = await tool.execute({ patch }, ctx);
    return { ok: true as const, files: r.files };
  } catch (e) {
    return {
      ok: false as const,
      code: e instanceof ToolError ? e.code : 'other',
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

// ══════════════════════════════════════════════════
// ★★★ 多文件 add 丢内容（真 bug）
// ══════════════════════════════════════════════════

test('★★★ 两个 Add File 段：第一个的内容不丢', () => {
  /*
   * 〔这个 bug 是怎么发现的〕
   * 写验收 #16 的探针时，5 个文件里有 4 个报 added=0 ——
   * 我以为配额算错了，查下去发现是**解析器丢了内容**。
   *
   * 〔根因〕parsePatch 只在循环末尾把 addContent 写回 current.content，
   * 遇到新的 Add File 时 current 被换掉、addContent 被重置 ——
   * 旧文件的内容永远没写回。
   */
  const patch = [
    '*** Begin Patch',
    '*** Add File: d.txt',
    '+aaa',
    '*** Add File: e.txt',
    '+zzz',
    '*** End Patch',
  ].join('\n');

  const { files } = parsePatch(patch);
  assert.equal(files.length, 2);
  assert.equal(files[0]?.path, 'd.txt');
  assert.equal(files[0]?.kind, 'add');
  assert.ok((files[0]?.content ?? '').length > 0, `第一个文件内容不该为空，实际 ${JSON.stringify(files[0]?.content)}`);
  assert.match(files[0]?.content ?? '', /aaa/);
  assert.match(files[1]?.content ?? '', /zzz/);
});

test('★★★ 三个 Add File 段：全部内容都在', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: a.txt',
    '+1',
    '*** Add File: b.txt',
    '+2',
    '*** Add File: c.txt',
    '+3',
    '*** End Patch',
  ].join('\n');

  const { files } = parsePatch(patch);
  assert.equal(files.length, 3);
  for (const f of files) {
    assert.ok((f.content ?? '').length > 0, `${f.path} 的内容不该为空`);
  }
});

test('★★★ Add 后接 Update：add 的内容仍在', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: n.txt',
    '+new',
    '*** Update File: o.txt',
    '@@',
    '-old',
    '+newer',
    '*** End Patch',
  ].join('\n');

  const { files } = parsePatch(patch);
  const add = files.find((f) => f.kind === 'add');
  assert.notEqual(add, undefined);
  assert.match(add?.content ?? '', /new/);
  const upd = files.find((f) => f.kind === 'update');
  assert.equal(upd?.hunks.length, 1);
});

test('★★ Update 后接 Add：add 的内容仍在', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: o.txt',
    '@@',
    '-old',
    '+newer',
    '*** Add File: n.txt',
    '+new',
    '*** End Patch',
  ].join('\n');

  const { files } = parsePatch(patch);
  const add = files.find((f) => f.kind === 'add');
  assert.match(add?.content ?? '', /new/);
});

test('★★★ add 段末尾的空行被去掉（不多一个换行）', () => {
  /*
   * 〔为什么需要这条测试〕
   * 破坏验证里「flushAdd 不 pop 末尾空行」**没被抓到** ——
   * 因为我原来的断言用例（"+hello" 直接接 "*** End Patch"）里
   * 收集到的行是 ["hello"]，末尾不是空串 → pop 根本不起作用。
   *
   * 〔怎样才能观测〕
   * 补丁末尾**显式的空行**：
   *   *** Add File: x
   *   +a
   *   (空行)
   *   *** End Patch
   * 收集到 ["a", ""] → pop 掉 → "a\n"；不 pop → "a\n\n"（多一行）。
   */
  const patch = [
    '*** Begin Patch',
    '*** Add File: x.txt',
    '+a',
    '',
    '*** End Patch',
  ].join('\n');
  const { files } = parsePatch(patch);
  assert.equal(files[0]?.content, 'a\n', '不该多出一个换行');
});

test('★★ 单文件 add（回归，不该被改坏）', () => {
  const patch = ['*** Begin Patch', '*** Add File: s.txt', '+hello', '*** End Patch'].join('\n');
  const { files } = parsePatch(patch);
  assert.equal(files[0]?.content, 'hello\n');
});

test('★★★ 多文件 add 真的写到磁盘上', { timeout: 60_000 }, async () => {
  const s = setup();
  try {
    const patch = [
      '*** Begin Patch',
      '*** Add File: one.txt',
      '+first',
      '*** Add File: two.txt',
      '+second',
      '*** End Patch',
    ].join('\n');
    const r = await runPatch(s.tmp, patch);
    assert.equal(r.ok, true);
    assert.equal(readFileSync(join(s.tmp, 'one.txt'), 'utf8'), 'first\n');
    assert.equal(readFileSync(join(s.tmp, 'two.txt'), 'utf8'), 'second\n');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 单文件大小上限
// ══════════════════════════════════════════════════

test('★★★ 超过单文件上限 → invalid', { timeout: 60_000 }, async () => {
  const s = setup();
  try {
    const big = 'x'.repeat(MAX_FILE_BYTES + 1);
    const r = await runPatch(
      s.tmp,
      ['*** Begin Patch', '*** Add File: big.txt', '+' + big, '*** End Patch'].join('\n'),
    );
    assert.equal(r.ok, false);
    if (!r.ok) {
      assert.equal(r.code, 'invalid');
      /*
       * 〔诚实标注〕这条实际上会先命中**补丁总量**上限，
       * 因为 8 MB 的 diff > 2 MB。
       * 所以断言只检查"被拒且是 invalid"，不检查具体文案。
       */
      assert.match(r.message, /过大/);
    }
    assert.equal(existsSync(join(s.tmp, 'big.txt')), false, '不该留下半写的文件');
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 16：单文件超限被拒（经补丁总量上限；见 §12.2.1）', { timeout: 60_000 }, async () => {
  const s = setup();
  try {
    /* 5 个文件，每个 500 KB → 合计 2.5 MB > 2 MB */
    const lines = ['*** Begin Patch'];
    for (let i = 0; i < 5; i += 1) {
      lines.push(`*** Add File: m${i}.txt`);
      lines.push('+' + 'y'.repeat(500 * 1024));
    }
    lines.push('*** End Patch');
    const r = await runPatch(s.tmp, lines.join('\n'));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, 'invalid');
    for (let i = 0; i < 5; i += 1) {
      assert.equal(existsSync(join(s.tmp, `m${i}.txt`)), false, `m${i}.txt 不该被写`);
    }
  } finally {
    s.cleanup();
  }
});

test('★★★ 小而合法的补丁通过（配额不误伤）', { timeout: 60_000 }, async () => {
  const s = setup();
  try {
    const r = await runPatch(
      s.tmp,
      ['*** Begin Patch', '*** Add File: ok.txt', '+hello world', '*** End Patch'].join('\n'),
    );
    assert.equal(r.ok, true);
    assert.equal(readFileSync(join(s.tmp, 'ok.txt'), 'utf8'), 'hello world\n');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 常量值
// ══════════════════════════════════════════════════

test('★★ 配额常量与 §12.2 一致', () => {
  assert.equal(MAX_FILE_BYTES, 8 * MiB, '§12.2: 单文件 8 MB');
  assert.equal(MAX_PATCH_BYTES, 2 * MiB, '§12.2: 补丁总量 2 MB');
});

test('★★★ 单文件上限 > 补丁总量上限 → 前者不可达（设计矛盾的固化断言）', () => {
  /*
   * 〔为什么把这个矛盾写成断言〕
   * 它不是 bug，是设计的**已知矛盾**。
   * 写成断言后，将来若有人改了数字（让单文件 ≤ 补丁总量），
   * 这条会挂 —— 提醒他"那单文件这条终于可达了，应更新文档"。
   */
  assert.ok(
    MAX_FILE_BYTES > MAX_PATCH_BYTES,
    '当前单文件上限大于补丁总量上限 —— 这正是它不可达的原因（见 §12.2.1）',
  );
});
