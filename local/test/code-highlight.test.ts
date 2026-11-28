/**
 * 代码高亮测试（R2）。
 *
 * 依据 `docs/render-design.md`：
 *   · §6.2 白名单 16 语言、非白名单不着色、行号阈值 30、截断 300 行/40KB
 *   · §7.3 产出 token 不产出 HTML
 *   · §8.4 已知限制（无法处理嵌套）—— 用测试**钉住**这些限制，免得以后被当成 bug
 *   · §12 验收标准 1（每个 ✅ 元素有渲染用例）
 *   · §12 验收标准 5（HTML 被转义而非执行）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  highlight,
  normalizeLang,
  SUPPORTED_LANGS,
  MAX_CODE_LINES,
  MAX_CODE_BYTES,
  LINE_NUMBER_THRESHOLD,
  type Token,
} from '../src/code-highlight.js';

/** 把一行 token 拼回纯文本（验证"内容不丢"）。 */
function textOf(tokens: Token[]): string {
  return tokens.map((t) => t.text).join('');
}

// ══════════════════════════════════════════════════
// 语言白名单（§6.2）
// ══════════════════════════════════════════════════

test('★ 白名单正好 16 种（与设计一致）', () => {
  assert.equal(SUPPORTED_LANGS.length, 16, `实际 ${SUPPORTED_LANGS.length}`);
});

test('白名单里的每种语言都能识别', () => {
  for (const lang of SUPPORTED_LANGS) {
    assert.equal(normalizeLang(lang), lang, `${lang} 应被识别`);
  }
});

test('★ 别名能归一（typescript→ts / py→python / rs→rust）', () => {
  assert.equal(normalizeLang('typescript'), 'ts');
  assert.equal(normalizeLang('TypeScript'), 'ts');
  assert.equal(normalizeLang('py'), 'python');
  assert.equal(normalizeLang('rs'), 'rust');
  assert.equal(normalizeLang('yml'), 'yaml');
  assert.equal(normalizeLang('golang'), 'go');
});

test('★ 非白名单语言返回 null（不着色但仍渲染）', () => {
  assert.equal(normalizeLang('cobol'), null);
  assert.equal(normalizeLang('brainfuck'), null);
  assert.equal(normalizeLang(''), null);
});

test('★ 非白名单语言：不着色但内容完整', () => {
  const code = 'const x = 1;\nlet y = 2;';
  const r = highlight(code, 'cobol');
  assert.equal(r.langKnown, false);
  assert.equal(r.lines.length, 2);
  // 全部是 plain
  for (const line of r.lines) {
    for (const tk of line) assert.equal(tk.kind, 'plain');
  }
  // 内容一字不差
  assert.equal(r.lines.map(textOf).join('\n'), code);
});

// ══════════════════════════════════════════════════
// §7.3 token 不产 HTML
// ══════════════════════════════════════════════════

test('★ 输出只有 token，没有 HTML 标签', () => {
  const r = highlight('<script>alert(1)</script>', 'ts');
  for (const line of r.lines) {
    for (const tk of line) {
      // token 的 kind 必须在已知集合里
      assert.ok(['plain', 'keyword', 'string', 'comment', 'number'].includes(tk.kind));
    }
  }
  // 文本里保留原始尖括号 —— 转义是渲染层的事
  assert.ok(r.lines.map(textOf).join('').includes('<script>'));
});

test('★ 代码里的 < > 不影响结构（不产生标签）', () => {
  const code = 'fn f<T>(x: T) -> Vec<T> { x }';
  const r = highlight(code, 'rust');
  assert.equal(r.lines.map(textOf).join(''), code, '内容一字不差');
});

// ══════════════════════════════════════════════════
// 各语言的关键字
// ══════════════════════════════════════════════════

test('ts 关键字被识别', () => {
  const r = highlight('const x = 1;', 'ts');
  const kinds = (r.lines[0] ?? []).filter((t) => t.kind === 'keyword').map((t) => t.text);
  assert.ok(kinds.includes('const'), `实际 ${JSON.stringify(kinds)}`);
});

test('python 关键字被识别', () => {
  const r = highlight('def f():', 'python');
  const kinds = (r.lines[0] ?? []).filter((t) => t.kind === 'keyword').map((t) => t.text);
  assert.ok(kinds.includes('def'));
});

test('rust 关键字被识别', () => {
  const r = highlight('fn main() {}', 'rust');
  const kinds = (r.lines[0] ?? []).filter((t) => t.kind === 'keyword').map((t) => t.text);
  assert.ok(kinds.includes('fn'));
});

test('sql 关键字（大写）被识别', () => {
  const r = highlight('SELECT * FROM t', 'sql');
  const kinds = (r.lines[0] ?? []).filter((t) => t.kind === 'keyword').map((t) => t.text);
  assert.ok(kinds.includes('SELECT'));
  assert.ok(kinds.includes('FROM'));
});

test('字符串被识别', () => {
  const r = highlight('const s = "hi";', 'ts');
  const strs = (r.lines[0] ?? []).filter((t) => t.kind === 'string').map((t) => t.text);
  assert.deepEqual(strs, ['"hi"']);
});

test('★ 字符串里的关键字不算关键字', () => {
  const r = highlight('const s = "const";', 'ts');
  const kws = (r.lines[0] ?? []).filter((t) => t.kind === 'keyword').map((t) => t.text);
  assert.deepEqual(kws, ['const'], '字符串里的 const 不该是关键字');
});

test('行注释被识别', () => {
  const r = highlight('// comment', 'ts');
  assert.equal(r.lines[0]?.[0]?.kind, 'comment');
});

test('python 的 # 注释被识别', () => {
  const r = highlight('# comment', 'python');
  assert.equal(r.lines[0]?.[0]?.kind, 'comment');
});

test('sql 的 -- 注释被识别', () => {
  const r = highlight('-- comment', 'sql');
  assert.equal(r.lines[0]?.[0]?.kind, 'comment');
});

test('块注释（单行闭合）被识别', () => {
  const r = highlight('/* c */ x', 'ts');
  assert.equal(r.lines[0]?.[0]?.kind, 'comment');
  assert.equal(r.lines[0]?.[0]?.text, '/* c */');
});

test('数字被识别', () => {
  const r = highlight('const n = 42;', 'ts');
  const nums = (r.lines[0] ?? []).filter((t) => t.kind === 'number').map((t) => t.text);
  assert.deepEqual(nums, ['42']);
});

test('标识符里的数字不算数字 token', () => {
  const r = highlight('const x2 = 1;', 'ts');
  const nums = (r.lines[0] ?? []).filter((t) => t.kind === 'number').map((t) => t.text);
  assert.deepEqual(nums, ['1'], 'x2 里的 2 不该单独成数字');
});

// ══════════════════════════════════════════════════
// ★ 已知限制：用测试钉住，免得以后被当成 bug
// ══════════════════════════════════════════════════

test('★ 已知限制：Rust 生命周期不误判为字符串', () => {
  // 〔为什么测这个〕如果 singleQuote 开着，'a 会被当字符字面量，后面全错色
  const r = highlight("fn f<'a>(x: &'a str) {}", 'rust');
  const strs = (r.lines[0] ?? []).filter((t) => t.kind === 'string').map((t) => t.text);
  assert.deepEqual(strs, [], `不该有字符串 token，实际 ${JSON.stringify(strs)}`);
  // 内容仍然完整
  assert.equal(textOf(r.lines[0] ?? []), "fn f<'a>(x: &'a str) {}");
});

test('★ 已知限制：模板字符串里的 ${} 不单独解析', () => {
  // 这是 §8.4 记录的限制，测试钉住当前行为
  const r = highlight('const s = `a ${b} c`;', 'ts');
  const strs = (r.lines[0] ?? []).filter((t) => t.kind === 'string').map((t) => t.text);
  assert.deepEqual(strs, ['`a ${b} c`'], '整段当作字符串（这是已知限制）');
});

test('★ 已知限制：跨行块注释不整体识别', () => {
  const r = highlight('/* start\nstill comment\n*/ end', 'ts');
  // 第一行是注释；第二行不会被识别为注释（按行处理）
  assert.equal(r.lines[0]?.[0]?.kind, 'comment');
  assert.ok(r.lines.length === 3);
});

// ══════════════════════════════════════════════════
// 截断（§6.2）
// ══════════════════════════════════════════════════

test('★ 超过 300 行被截断并报告行数', () => {
  const code = Array.from({ length: MAX_CODE_LINES + 50 }, (_, i) => 'line' + i).join('\n');
  const r = highlight(code, 'ts');
  assert.equal(r.lines.length, MAX_CODE_LINES);
  assert.equal(r.truncatedLines, 50);
});

test('★ 超过 40KB 被截断', () => {
  const longLine = 'x'.repeat(1000);
  const code = Array.from({ length: 100 }, () => longLine).join('\n');
  assert.ok(code.length > MAX_CODE_BYTES);
  const r = highlight(code, 'ts');
  const total = r.lines.map(textOf).join('\n').length;
  assert.ok(total <= MAX_CODE_BYTES + 2000, `截断后仍有 ${total} 字符`);
  assert.ok(r.truncatedLines > 0);
});

test('没超限时 truncatedLines 为 0', () => {
  assert.equal(highlight('a\nb', 'ts').truncatedLines, 0);
});

test('行号阈值是 30（与设计一致）', () => {
  assert.equal(LINE_NUMBER_THRESHOLD, 30);
});

// ══════════════════════════════════════════════════
// noTruncate（供「展开全部」用）
// ══════════════════════════════════════════════════

test('★ noTruncate 时不截断', () => {
  const code = Array.from({ length: MAX_CODE_LINES + 50 }, (_, i) => 'line' + i).join('\n');
  const r = highlight(code, 'ts', { noTruncate: true });
  assert.equal(r.lines.length, MAX_CODE_LINES + 50);
  assert.equal(r.truncatedLines, 0);
});

test('★ noTruncate 时内容一字不差', () => {
  const code = Array.from({ length: 400 }, (_, i) => 'x' + i).join('\n');
  const r = highlight(code, 'ts', { noTruncate: true });
  assert.equal(r.lines.map(textOf).join('\n'), code);
});

test('★ noTruncate 也不受字节限制', () => {
  const code = 'y'.repeat(MAX_CODE_BYTES + 500);
  const r = highlight(code, 'ts', { noTruncate: true });
  assert.ok(r.lines.map(textOf).join('\n').length >= code.length);
});

// ══════════════════════════════════════════════════
// 健壮性
// ══════════════════════════════════════════════════

test('★ 永不抛错（最坏输入）', () => {
  const worst = [
    '',
    '\n',
    '\n\n\n',
    '"',
    "'",
    '`',
    '/*',
    '/*/',
    '//',
    '\\',
    '\\"',
    '\u0000',
    'a'.repeat(10000),
    Array.from({ length: 500 }, () => 'x').join('\n'),
  ];
  for (const w of worst) {
    assert.doesNotThrow(() => highlight(w, 'ts'), `输入 ${JSON.stringify(w.slice(0, 20))}`);
  }
});

test('空代码返回一行空 token（不丢行）', () => {
  const r = highlight('', 'ts');
  assert.equal(r.lines.length, 1);
  assert.equal(textOf(r.lines[0] ?? []), '');
});

test('★ 所有输入都能原样拼回（内容永不丢）', () => {
  const samples = [
    'const a = "x"; // c\nlet b = 1;',
    'fn main() {\n    println!("hi");\n}',
    'SELECT * FROM t WHERE x = 1;',
    '#include <stdio.h>',
    '\t\tindented\n\nblank above',
  ];
  for (const s of samples) {
    for (const lang of ['ts', 'rust', 'sql', 'cobol']) {
      const r = highlight(s, lang);
      const rebuilt = r.lines.map(textOf).join('\n');
      if (r.truncatedLines === 0) {
        assert.equal(rebuilt, s, `${lang} 内容不一致`);
      }
    }
  }
});

test('空行保留为一个 token', () => {
  const r = highlight('a\n\nb', 'ts');
  assert.equal(r.lines.length, 3);
  assert.equal(textOf(r.lines[1] ?? []), '');
});
