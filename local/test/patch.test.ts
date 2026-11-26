/**
 * 补丁解析与定位的测试。
 *
 * 重点不是"能解析"，而是三件容易做错的事：
 *   ① 行序不能丢——删除行夹在上下文行中间时仍要能定位（保序结构的动机）
 *   ② 空白容错——补丁上下文行剥掉前缀后不带缩进，文件里有缩进
 *   ③ 畸形输入要抛带关键字的错，而不是返回空结果
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parsePatch, locateHunk } from '../src/patch.js';

function patch(lines: string[]): string {
  return lines.join('\n');
}

// ── 解析 ────────────────────────────────────────────

test('解析：单文件单 hunk，行序与 op 都正确', () => {
  const p = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: src/a.ts',
    '@@ fn @@',
    ' keep',
    '-drop',
    '+add',
    '*** End Patch',
  ]));

  assert.equal(p.files.length, 1);
  assert.equal(p.files[0]?.path, 'src/a.ts');
  const h = p.files[0]?.hunks[0];
  assert.deepEqual(h?.lines, [
    { op: ' ', text: 'keep' },
    { op: '-', text: 'drop' },
    { op: '+', text: 'add' },
  ]);
  assert.equal(h?.anchor, 'fn');
});

test('解析：删除行夹在上下文行之间时，顺序必须保留（三数组结构会丢）', () => {
  const p = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: b.ts',
    '@@ x @@',
    ' ctxA',
    '-del1',
    ' ctxB',
    '-del2',
    ' ctxC',
    '+new',
    '*** End Patch',
  ]));

  const h = p.files[0]?.hunks[0];
  assert.deepEqual(
    h?.lines.map((l) => l.op),
    [' ', '-', ' ', '-', ' ', '+'],
    '顺序必须是 上下文/删除/上下文/删除/上下文/新增（三数组结构会丢这个交错）',
  );
});

test('解析：多文件，路径与 hunk 各自独立', () => {
  const p = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: one.ts',
    '@@ a @@',
    '-x',
    '+y',
    '*** Update File: two.ts',
    ' tail',
    '-p',
    '+q',
    '*** End Patch',
  ]));

  assert.deepEqual(p.files.map((f) => f.path), ['one.ts', 'two.ts']);
  assert.equal(p.files[1]?.hunks[0]?.anchor, null, '没有 @@ 时 anchor 为 null');
});

test('解析：startLine 指向 hunk 在补丁文本里的 1-based 行号', () => {
  const p = parsePatch(patch([
    '*** Begin Patch',      // 1
    '*** Update File: c.ts',// 2
    '@@ here @@',           // 3
    '-a',                   // 4
    '+b',                   // 5
    '*** End Patch',        // 6
  ]));
  assert.equal(p.files[0]?.hunks[0]?.startLine, 3);
});

test('解析：首尾空行被忽略', () => {
  const p = parsePatch('\n\n' + patch([
    '*** Begin Patch',
    '*** Update File: d.ts',
    '-a',
    '+b',
    '*** End Patch',
  ]) + '\n\n');
  assert.equal(p.files.length, 1);
});

// ── 畸形输入 ────────────────────────────────────────

test('畸形：缺少 Begin / End / 路径 / 改动 / 无法识别的行', () => {
  const cases: Array<[string, string]> = [
    [patch(['*** Update File: a.ts', '-a', '+b', '*** End Patch']), 'Begin Patch'],
    [patch(['*** Begin Patch', '*** Update File: a.ts', '-a', '+b']), 'End Patch'],
    [patch(['*** Begin Patch', '*** Update File:', '-a', '+b', '*** End Patch']), 'Update File'],
    [patch(['*** Begin Patch', '*** Update File: a.ts', '@@ x @@', ' onlyctx', '*** End Patch']), 'empty hunk'],
    [patch(['*** Begin Patch', '*** Update File: a.ts', '??? bad', '-a', '+b', '*** End Patch']), 'unexpected line'],
  ];

  for (const [text, keyword] of cases) {
    assert.throws(
      () => parsePatch(text),
      (e: unknown) => String((e as Error).message).includes(keyword),
      `应抛含 "${keyword}" 的错误`,
    );
  }
});

// ── 定位 ────────────────────────────────────────────

test('定位：有锚点且上下文匹配，返回 0-based 行号', () => {
  const content = ['function hello() {', '  const a = 1;', '  const b = 2;', '}'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: x.ts',
    '@@ function hello @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), 1, '应指向 const a = 1 那一行（0-based）');
});

test('定位：删除行夹在上下文中间也能匹配（保序结构才做得到）', () => {
  const content = [
    'line0',
    'ctxA',
    'del1',
    'ctxB',
    'del2',
    'ctxC',
    'line6',
  ].join('\n');

  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: y.ts',
    ' ctxA',
    '-del1',
    ' ctxB',
    '-del2',
    ' ctxC',
    '+replacement',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), 1, '应指向 ctxA 那一行');
});

test('定位：忽略行首尾空白（补丁上下文不带缩进，文件里带缩进）', () => {
  const content = ['function f() {', '    indented();', '}'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: z.ts',
    ' indented();',
    '+extra();',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), 1);
});

test('定位：原文变了但上下文还在，仍能定位（容忍漂移）', () => {
  const content = ['// 新增头部', '// 又一行', 'function hello() {', '  const a = 1;', '  const b = 2;', '}'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: w.ts',
    '@@ function hello @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), 3);
});

test('定位：锚点不命中但上下文唯一时，回退到全文匹配（锚点只是提示）', () => {
  const content = ['export function foo() {', '  const a = 1;', '}'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: x.ts',
    '@@ 过期的锚点文本 @@',
    ' export function foo() {',
    '-  const a = 1;',
    '+  const a = 2;',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  // 锚点 "过期的锚点文本" 在原文里不存在，但上下文序列能唯一匹配 → 应成功
  assert.equal(locateHunk(content, h), 0);
});

test('定位：锚点不命中且上下文也不匹配 → null', () => {
  const content = ['export function foo() {', '  const a = 1;', '}'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: x.ts',
    '@@ 过期的锚点 @@',
    '-  const zzz = 999;',
    '+  const zzz = 1000;',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), null);
});

test('定位：找不到返回 null，不抛错', () => {
  const content = ['nothing', 'here'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: v.ts',
    '@@ absent @@',
    '-a',
    '+b',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), null);
});

test('定位：纯新增 hunk 无上下文时，无锚点插到末尾', () => {
  const content = ['a', 'b'].join('\n');
  const h = parsePatch(patch([
    '*** Begin Patch',
    '*** Update File: u.ts',
    '+only-new',
    '*** End Patch',
  ])).files[0]?.hunks[0];

  assert.ok(h);
  assert.equal(locateHunk(content, h), 2, '应插在已有 2 行之后');
});
