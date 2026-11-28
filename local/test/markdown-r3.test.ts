/**
 * R3 测试：表格（含对齐）+ 内部引用 `file:line`。
 *
 * 依据 `docs/render-design.md`：
 *   · §6.7 表格 —— 对齐 `:--`/`--:`/`:-:`、单元格内行内节点、超多行折叠
 *   · §6.6 内部引用 —— 要求扩展名白名单、避免把 `12:36` 误判、
 *                      **代码里不识别**（这是把识别放在解析层而非渲染层的理由）
 *   · §12 验收标准 1（每个 ✅ 元素有渲染用例）
 *   · §12 验收标准 10（未知节点仍显示文字）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseMarkdown, type MdNode } from '../src/markdown-parse.js';

// ── 辅助 ─────────────────────────────────────────

function first(text: string): MdNode | undefined {
  return parseMarkdown(text).nodes[0];
}

/** 递归找某类节点。 */
function collect(nodes: MdNode[], type: string): MdNode[] {
  const out: MdNode[] = [];
  const walk = (list: MdNode[]): void => {
    for (const n of list) {
      if (n.t === type) out.push(n);
      if ('children' in n) walk(n.children);
      if (n.t === 'list') for (const item of n.items) walk(item);
      if (n.t === 'table') {
        for (const cell of n.head) walk(cell);
        for (const row of n.rows) for (const cell of row) walk(cell);
      }
    }
  };
  walk(nodes);
  return out;
}

// ══════════════════════════════════════════════════
// 表格 · 基本结构
// ══════════════════════════════════════════════════

test('★ 基本表格：表头 + 一行数据', () => {
  const n = first('| a | b |\n|---|---|\n| 1 | 2 |');
  assert.equal(n?.t, 'table');
  if (n?.t !== 'table') return;
  assert.equal(n.head.length, 2);
  assert.equal(n.rows.length, 1);
  assert.deepEqual(n.head[0], [{ t: 'text', v: 'a' }]);
  assert.deepEqual(n.rows[0]?.[0], [{ t: 'text', v: '1' }]);
});

test('表格：多行数据', () => {
  const n = first('| a |\n|---|\n| 1 |\n| 2 |\n| 3 |');
  assert.equal(n?.t, 'table');
  if (n?.t === 'table') assert.equal(n.rows.length, 3);
});

test('★ 表格：首尾的 | 可省略', () => {
  const n = first('a | b\n---|---\n1 | 2');
  assert.equal(n?.t, 'table');
  if (n?.t === 'table') {
    assert.equal(n.head.length, 2);
  }
});

// ══════════════════════════════════════════════════
// 表格 · 对齐（§6.7）
// ══════════════════════════════════════════════════

test('★ 对齐：:-- 左对齐', () => {
  const n = first('| a |\n|:--|\n| 1 |');
  assert.equal(n?.t, 'table');
  if (n?.t === 'table') assert.deepEqual(n.align, ['left']);
});

test('★ 对齐：--: 右对齐', () => {
  const n = first('| a |\n|--:|\n| 1 |');
  if (n?.t === 'table') assert.deepEqual(n.align, ['right']);
});

test('★ 对齐：:-: 居中', () => {
  const n = first('| a |\n|:-:|\n| 1 |');
  if (n?.t === 'table') assert.deepEqual(n.align, ['center']);
});

test('★ 对齐：无冒号时是 null（默认左）', () => {
  const n = first('| a |\n|---|\n| 1 |');
  if (n?.t === 'table') assert.deepEqual(n.align, [null]);
});

test('★ 对齐：三列混合', () => {
  const n = first('| a | b | c |\n|:--|--:|:-:|\n| 1 | 2 | 3 |');
  if (n?.t === 'table') assert.deepEqual(n.align, ['left', 'right', 'center']);
});

// ══════════════════════════════════════════════════
// 表格 · 单元格内行内节点
// ══════════════════════════════════════════════════

test('★ 单元格内的行内代码', () => {
  const n = first('| a |\n|---|\n| `x` |');
  if (n?.t !== 'table') return assert.fail('应为表格');
  const cell = n.rows[0]?.[0] ?? [];
  assert.equal(cell[0]?.t, 'inlineCode');
});

test('★ 单元格内的粗体', () => {
  const n = first('| a |\n|---|\n| **b** |');
  if (n?.t !== 'table') return assert.fail('应为表格');
  assert.equal(n.rows[0]?.[0]?.[0]?.t, 'strong');
});

test('★ 单元格内的链接', () => {
  const n = first('| a |\n|---|\n| [x](https://y.z) |');
  if (n?.t !== 'table') return assert.fail('应为表格');
  assert.equal(n.rows[0]?.[0]?.[0]?.t, 'link');
});

test('★ 单元格内代码里的 | 不切列', () => {
  const n = first('| a | b |\n|---|---|\n| `x|y` | z |');
  if (n?.t !== 'table') return assert.fail('应为表格');
  assert.equal(n.head.length, 2, '列数应为 2');
  assert.equal(n.rows[0]?.length, 2);
  assert.equal(n.rows[0]?.[0]?.[0]?.t, 'inlineCode');
});

test('★ 转义的 \\| 不切列', () => {
  const n = first('| a |\n|---|\n| x\\|y |');
  if (n?.t !== 'table') return assert.fail('应为表格');
  assert.equal(n.head.length, 1);
});

test('★ 行列数不一致时补空单元格（防错位）', () => {
  const n = first('| a | b | c |\n|---|---|---|\n| 1 |');
  if (n?.t !== 'table') return assert.fail('应为表格');
  assert.equal(n.rows[0]?.length, 3, '缺的列要补空');
});

// ══════════════════════════════════════════════════
// 表格 · 不该误判
// ══════════════════════════════════════════════════

test('★ 含竖线的普通文本不是表格', () => {
  assert.equal(first('a | b 只是文字')?.t, 'paragraph');
});

test('★ 只有表头没有分隔行不是表格', () => {
  assert.equal(first('| a | b |\n| 1 | 2 |')?.t, 'paragraph');
});

test('★ 分隔行没有 - 不是表格', () => {
  assert.equal(first('| a |\n|:--:|')?.t, 'table'); // 有 -
  assert.equal(first('| a |\n|||')?.t, 'paragraph'); // 没有 -
});

test('★ 表格不会吞掉后面的段落', () => {
  const nodes = parseMarkdown('| a |\n|---|\n| 1 |\n\n后面一段').nodes;
  assert.equal(nodes.length, 2);
  assert.equal(nodes[0]?.t, 'table');
  assert.equal(nodes[1]?.t, 'paragraph');
});

// ══════════════════════════════════════════════════
// 内部引用（§6.6）
// ══════════════════════════════════════════════════

test('★ 识别 file:line', () => {
  const refs = collect(parseMarkdown('看 docs/README.md:36 这行').nodes, 'internalRef');
  assert.equal(refs.length, 1);
  const r = refs[0];
  assert.equal(r?.t === 'internalRef' ? r.path : '', 'docs/README.md');
  assert.equal(r?.t === 'internalRef' ? r.line : 0, 36);
  assert.equal(r?.t === 'internalRef' ? r.raw : '', 'docs/README.md:36');
});

test('★ 多种扩展名都能识别', () => {
  for (const ext of ['md', 'ts', 'vue', 'rs', 'py', 'json', 'sql']) {
    const refs = collect(parseMarkdown(`a/x.${ext}:12`).nodes, 'internalRef');
    assert.equal(refs.length, 1, `${ext} 未识别`);
  }
});

test('★ 前面有空格/括号也能识别', () => {
  assert.equal(collect(parseMarkdown('（docs/a.md:1）').nodes, 'internalRef').length, 1);
  assert.equal(collect(parseMarkdown('见 docs/a.md:1，然后').nodes, 'internalRef').length, 1);
});

test('★ 带数字的文件名', () => {
  const refs = collect(parseMarkdown('version1.2.md:3').nodes, 'internalRef');
  assert.equal(refs.length, 1);
  assert.equal(refs[0]?.t === 'internalRef' ? refs[0].path : '', 'version1.2.md');
});

// ── 不该误判 ──

test('★ 时间 12:36 不误判', () => {
  assert.equal(collect(parseMarkdown('12:36 开会').nodes, 'internalRef').length, 0);
});

test('★ 比分 3:1 不误判', () => {
  assert.equal(collect(parseMarkdown('比分 3:1').nodes, 'internalRef').length, 0);
});

test('★ 行号为 0 不识别', () => {
  assert.equal(collect(parseMarkdown('a.md:0').nodes, 'internalRef').length, 0);
});

test('★ 扩展名不在白名单不识别', () => {
  assert.equal(collect(parseMarkdown('a.xyz:1').nodes, 'internalRef').length, 0);
  assert.equal(collect(parseMarkdown('a.exe:1').nodes, 'internalRef').length, 0);
});

// ── ★ 代码里不识别（这是把识别放在解析层的理由）──

test('★★ 行内代码里的路径不变成引用', () => {
  assert.equal(collect(parseMarkdown('`a.md:1`').nodes, 'internalRef').length, 0);
});

test('★★ 代码块里的路径不变成引用', () => {
  assert.equal(collect(parseMarkdown('```\na.md:1\n```').nodes, 'internalRef').length, 0);
});

test('★★ 表格单元格里的路径仍然识别（表格不是代码）', () => {
  const nodes = parseMarkdown('| a |\n|---|\n| x.md:5 |').nodes;
  assert.equal(collect(nodes, 'internalRef').length, 1);
});

// ══════════════════════════════════════════════════
// 契约完整性
// ══════════════════════════════════════════════════

test('★ 新增节点也在契约白名单内', () => {
  const allowed = new Set([
    'text', 'paragraph', 'heading', 'strong', 'emphasis', 'strike',
    'inlineCode', 'codeBlock', 'link', 'image', 'internalRef',
    'list', 'blockquote', 'table', 'hr', 'break',
  ]);
  const sample = [
    '| a | b |',
    '|:--|--:|',
    '| 1 | `x` |',
    '',
    '看 docs/a.md:1',
  ].join('\n');
  const walk = (list: MdNode[]): void => {
    for (const n of list) {
      assert.ok(allowed.has(n.t), `未知节点 ${n.t}`);
      if ('children' in n) walk(n.children);
      if (n.t === 'list') for (const item of n.items) walk(item);
      if (n.t === 'table') {
        for (const c of n.head) walk(c);
        for (const row of n.rows) for (const c of row) walk(c);
      }
    }
  };
  walk(parseMarkdown(sample).nodes);
});

test('★ 表格与引用都不抛错（最坏输入）', () => {
  const worst = [
    '|',
    '||',
    '|---|',
    '| a |\n|',
    '| a |\n|---|\n|',
    '|'.repeat(50),
    '|---|'.repeat(20),
    'a.md:',
    'a.md:999999999999',
    '.md:1',
    '/:1',
  ];
  for (const w of worst) {
    assert.doesNotThrow(() => parseMarkdown(w), `输入 ${JSON.stringify(w.slice(0, 20))}`);
  }
});
