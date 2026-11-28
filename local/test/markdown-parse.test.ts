/**
 * Markdown 解析器测试（R0 + R1）。
 *
 * 依据 `docs/render-design.md`：
 *   · §12 验收标准 1（每个 ✅ 元素有渲染用例）
 *   · §12 验收标准 2（每个 ⚠️ 元素有降级用例）
 *   · §12 验收标准 3（javascript:/vbscript:/file: 被拒）
 *   · §12 验收标准 4（data: 被拒）
 *   · §12 验收标准 10（未知节点仍显示文字）
 *   · §12 验收标准 12（每条降级触发都有用例）
 *
 * ── 为什么这些测试要写这么细 ──────────────────────
 *
 * 解析器是**自写的**，没有成熟库兜底。它的错误**不会抛异常**，
 * 只会渲染成错的形状——**静默错误**。
 * 唯一能拦住的是逐元素断言 AST 结构。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseMarkdown,
  checkUrl,
  MAX_INPUT_BYTES,
  MAX_DEPTH,
  type MdNode,
} from '../src/markdown-parse.js';

// ── 断言辅助 ─────────────────────────────────────

/** 取第一个块节点。 */
function first(text: string): MdNode | undefined {
  return parseMarkdown(text).nodes[0];
}

/** 取第一个段落的行内节点。 */
function inline(text: string): MdNode[] {
  const n = first(text);
  assert.equal(n?.t, 'paragraph', `期望段落，实际 ${n?.t}`);
  return n?.t === 'paragraph' ? n.children : [];
}

/** 收集树里所有指定类型的节点。 */
function collect(nodes: MdNode[], type: string): MdNode[] {
  const out: MdNode[] = [];
  const walk = (list: MdNode[]): void => {
    for (const n of list) {
      if (n.t === type) out.push(n);
      if ('children' in n) walk(n.children);
      if (n.t === 'list') for (const item of n.items) walk(item);
    }
  };
  walk(nodes);
  return out;
}

// ══════════════════════════════════════════════════
// §12.1 每个 ✅ 元素
// ══════════════════════════════════════════════════

test('段落', () => {
  assert.equal(first('hello')?.t, 'paragraph');
  const two = parseMarkdown('a\n\nb');
  assert.equal(two.nodes.length, 2);
});

test('标题 h1–h6 且级别正确', () => {
  for (let level = 1; level <= 6; level += 1) {
    const n = first('#'.repeat(level) + ' title');
    assert.equal(n?.t, 'heading');
    assert.equal(n.t === 'heading' ? n.level : 0, level);
  }
});

test('标题：结尾的 # 被去掉', () => {
  const n = first('## foo ##');
  assert.equal(n?.t, 'heading');
  if (n?.t === 'heading') {
    assert.equal(n.children.length, 1);
    assert.deepEqual(n.children[0], { t: 'text', v: 'foo' });
  }
});

test('没有空格的 # 不是标题', () => {
  assert.equal(first('#no-space')?.t, 'paragraph');
});

test('粗体', () => {
  const nodes = inline('a **b** c');
  assert.ok(collect(nodes, 'strong').length === 1);
});

test('斜体', () => {
  assert.ok(collect(inline('a *b* c'), 'emphasis').length === 1);
});

test('删除线', () => {
  assert.ok(collect(inline('a ~~b~~ c'), 'strike').length === 1);
});

test('★ 行内代码：内部符号不解析', () => {
  const nodes = inline('看 `**不是粗体**` 这段');
  const codes = collect(nodes, 'inlineCode');
  assert.equal(codes.length, 1);
  assert.equal(codes[0]?.t === 'inlineCode' ? codes[0].v : '', '**不是粗体**');
  // 必须没有 strong 节点
  assert.equal(collect(nodes, 'strong').length, 0);
});

test('行内代码：等长反引号配对', () => {
  const nodes = inline('``a ` b``');
  const codes = collect(nodes, 'inlineCode');
  assert.equal(codes.length, 1);
  assert.equal(codes[0]?.t === 'inlineCode' ? codes[0].v : '', 'a ` b');
});

test('代码块：带语言', () => {
  const n = first('```ts\nconst a = 1;\n```');
  assert.equal(n?.t, 'codeBlock');
  if (n?.t === 'codeBlock') {
    assert.equal(n.lang, 'ts');
    assert.equal(n.v, 'const a = 1;');
  }
});

test('代码块：无语言也不崩', () => {
  const n = first('```\nx\n```');
  assert.equal(n?.t, 'codeBlock');
  if (n?.t === 'codeBlock') assert.equal(n.lang, '');
});

test('★ 代码块：里面的 # 不是标题', () => {
  const n = first('```\n# not heading\n```');
  assert.equal(n?.t, 'codeBlock');
});

test('列表：无序', () => {
  const n = first('- a\n- b');
  assert.equal(n?.t, 'list');
  if (n?.t === 'list') {
    assert.equal(n.ordered, false);
    assert.equal(n.items.length, 2);
  }
});

test('列表：有序且起点保留', () => {
  const n = first('3. a\n4. b');
  assert.equal(n?.t, 'list');
  if (n?.t === 'list') {
    assert.equal(n.ordered, true);
    assert.equal(n.start, 3);
    assert.equal(n.items.length, 2);
  }
});

test('引用块', () => {
  const n = first('> quoted');
  assert.equal(n?.t, 'blockquote');
  if (n?.t === 'blockquote') {
    assert.ok(n.children.length > 0);
  }
});

test('链接', () => {
  const nodes = inline('see [docs](https://x.dev/a) here');
  const links = collect(nodes, 'link');
  assert.equal(links.length, 1);
  assert.equal(links[0]?.t === 'link' ? links[0].href : '', 'https://x.dev/a');
});

test('自动链接 <url>', () => {
  const links = collect(inline('go <https://a.b> now'), 'link');
  assert.equal(links.length, 1);
});

test('分隔线', () => {
  for (const s of ['---', '***', '___', '- - -']) {
    assert.equal(first(s)?.t, 'hr', `「${s}」应为分隔线`);
  }
});

test('硬换行（行尾两空格）产生 break 节点', () => {
  assert.ok(collect(inline('a  \nb'), 'break').length >= 1);
});

test('软换行也产生 break（保留换行的观感）', () => {
  assert.ok(collect(inline('a\nb'), 'break').length >= 1);
});

test('转义字符 \\* 显示原字符', () => {
  const nodes = inline('a \\*b\\* c');
  assert.equal(collect(nodes, 'emphasis').length, 0);
  const text = nodes.filter((n) => n.t === 'text').map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.ok(text.includes('*b*'), `实际文本: ${text}`);
});

// ══════════════════════════════════════════════════
// §12.2 ⚠️ 元素的降级
// ══════════════════════════════════════════════════

test('★ HTML 不产生任何标签节点（只会是文本）', () => {
  const nodes = inline('<script>alert(1)</script>');
  // 解析器只产出 text 节点，渲染层再转义 → 结构上不可能执行
  const types = new Set(nodes.map((n) => n.t));
  assert.ok(types.has('text'), '应当是文本');
  assert.ok(!types.has('paragraph') && !types.has('heading'));
  // 文本里保留原始尖括号（渲染层负责转义）
  const joined = nodes.map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.ok(joined.includes('<script>'), '内容不丢');
});

test('★ 图片：产出 image 节点但保留 href 供 R6 判断', () => {
  const nodes = inline('![](https://evil.com/x.png)');
  // 不应变成 link（那样会渲染成可点的 <a>）
  assert.equal(collect(nodes, 'link').length, 0, '图片不应变成链接');
  const imgs = collect(nodes, 'image');
  assert.equal(imgs.length, 1);
  // href 保留 —— 由渲染层决定是否加载（§6.3）
  assert.equal(imgs[0]?.t === 'image' ? imgs[0].href : '', 'https://evil.com/x.png');
  // alt 为空
  assert.equal(imgs[0]?.t === 'image' ? imgs[0].alt : 'x', '');
});

test('图片的 alt 文本保留在 image 节点里', () => {
  const imgs = collect(inline('![描述](https://x.com/a.png)'), 'image');
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0]?.t === 'image' ? imgs[0].alt : '', '描述');
});

test('★ 图片不再伪装成斜体（语义正确）', () => {
  const nodes = inline('![描述](https://x.com/a.png)');
  assert.equal(collect(nodes, 'emphasis').length, 0, '图片不是斜体');
  assert.equal(collect(nodes, 'strong').length, 0);
});

test('未闭合行内码：反引号原样保留', () => {
  const nodes = inline('这是 `未闭合');
  assert.equal(collect(nodes, 'inlineCode').length, 0);
  const joined = nodes.map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.ok(joined.includes('`'), '反引号不能丢');
});

test('未闭合代码块：一直吃到结尾', () => {
  const n = first('```js\nconst a = 1');
  assert.equal(n?.t, 'codeBlock');
  if (n?.t === 'codeBlock') assert.equal(n.v, 'const a = 1');
});

test('未闭合粗体：标记原样保留，不做半截加粗', () => {
  const nodes = inline('**未闭合');
  assert.equal(collect(nodes, 'strong').length, 0);
  const joined = nodes.map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.ok(joined.includes('**'));
});

test('★ 空消息 / 只有空白：不产出节点', () => {
  assert.deepEqual(parseMarkdown('').nodes, []);
  assert.deepEqual(parseMarkdown('   \n  \n').nodes, []);
});

// ══════════════════════════════════════════════════
// §12.3 / §12.4 URL 白名单
// ══════════════════════════════════════════════════

test('★ javascript: 被拒', () => {
  const v = checkUrl('javascript:alert(1)');
  assert.equal(v.ok, false);
  assert.equal(v.ok === false ? v.reason : '', 'scheme');
});

test('★ vbscript: 被拒', () => {
  assert.equal(checkUrl('vbscript:msgbox').ok, false);
});

test('★ file: 被拒', () => {
  assert.equal(checkUrl('file:///etc/passwd').ok, false);
});

test('★ data: 被拒（含 data:text/html）', () => {
  const v = checkUrl('data:text/html;base64,PHNjcmlwdD4=');
  assert.equal(v.ok, false);
  assert.equal(v.ok === false ? v.reason : '', 'data');
});

test('data:image 也被拒（图片走 R6 的专门路径）', () => {
  assert.equal(checkUrl('data:image/png;base64,AAAA').ok, false);
});

test('http / https / mailto 允许', () => {
  assert.equal(checkUrl('http://a.b').ok, true);
  assert.equal(checkUrl('https://a.b').ok, true);
  assert.equal(checkUrl('mailto:a@b.c').ok, true);
});

test('相对路径与锚点允许', () => {
  for (const u of ['/x', './x', '../x', '#frag']) {
    assert.equal(checkUrl(u).ok, true, `「${u}」应允许`);
  }
});

test('大小写协议名也能识别', () => {
  assert.equal(checkUrl('JavaScript:alert(1)').ok, false);
  assert.equal(checkUrl('HTTPS://a.b').ok, true);
});

test('空 href 被拒', () => {
  assert.equal(checkUrl('').ok, false);
  assert.equal(checkUrl('   ').ok, false);
});

// ══════════════════════════════════════════════════
// §12.8 / §12.12 体积与深度降级
// ══════════════════════════════════════════════════

test('★ 超过 256KB 降级为纯文本', () => {
  const big = 'a'.repeat(MAX_INPUT_BYTES + 10);
  const r = parseMarkdown(big);
  assert.equal(r.degraded, 'too-large');
  assert.equal(r.nodes.length, 1);
  assert.equal(r.nodes[0]?.t, 'paragraph');
});

test('★ 超深嵌套不崩（20 层上限）', () => {
  const deep = '>'.repeat(MAX_DEPTH + 15) + ' x';
  const r = parseMarkdown(deep);
  assert.equal(r.degraded, null, '不应降级，只是截断');
  assert.ok(r.nodes.length > 0);
});

test('超深行内强调不崩', () => {
  const deep = '*'.repeat(2) + 'x' + '*'.repeat(2);
  assert.doesNotThrow(() => parseMarkdown(deep));
});

test('嵌套列表/引用混合不崩', () => {
  const complex = '> - a\n> - b\n\n- c\n  续行\n- d';
  assert.doesNotThrow(() => parseMarkdown(complex));
});

// ══════════════════════════════════════════════════
// 不猜：表外语法的降级
// ══════════════════════════════════════════════════

test('★ 表情短码原样显示（不猜）', () => {
  const joined = inline(':smile:').map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.equal(joined, ':smile:');
});

test('★ 数学公式原样显示（不猜）', () => {
  const joined = inline('$x^2$').map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.equal(joined, '$x^2$');
});

test('★ 脚注标记原样显示', () => {
  const joined = inline('文字[^1]').map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.ok(joined.includes('[^1]'));
});

test('★ snake_case 不被当成斜体', () => {
  const nodes = inline('变量 snake_case_name 保持');
  assert.equal(collect(nodes, 'emphasis').length, 0, 'a_b_c 不该变斜体');
  assert.equal(collect(nodes, 'strong').length, 0);
});

test('★ 时间 12:36 不被误判成内部引用（解析层不做内部引用）', () => {
  const joined = inline('12:36 开会').map((n) => (n.t === 'text' ? n.v : '')).join('');
  assert.equal(joined, '12:36 开会');
});

// ══════════════════════════════════════════════════
// 结构契约（§11.2 / §11.3）
// ══════════════════════════════════════════════════

test('★ 所有节点的 t 都在契约内', () => {
  const allowed = new Set([
    'text',
    'paragraph',
    'heading',
    'strong',
    'emphasis',
    'strike',
    'inlineCode',
    'codeBlock',
    'link',
    'image',
    'list',
    'blockquote',
    'hr',
    'break',
  ]);
  const sample = [
    '# h',
    'para with **b** and *i* and `c` and [l](https://x.y)',
    '- a\n- b',
    '> quote',
    '---',
    '```js\ncode\n```',
    '~~s~~',
  ].join('\n\n');
  const walk = (list: MdNode[]): void => {
    for (const n of list) {
      assert.ok(allowed.has(n.t), `未知节点类型 ${n.t}`);
      if ('children' in n) walk(n.children);
      if (n.t === 'list') for (const item of n.items) walk(item);
    }
  };
  walk(parseMarkdown(sample).nodes);
});

test('★ 解析结果里绝不出现 HTML 字符串（结构上不可能注入）', () => {
  const sample = '# <img src=x onerror=alert(1)>\n\npara <script>alert(2)</script>';
  const json = JSON.stringify(parseMarkdown(sample).nodes);
  // 节点里可以有尖括号（作为文本），但绝不能有 "t":"html" 之类的可执行节点
  assert.ok(!json.includes('"t":"html"'));
  assert.ok(!json.includes('"t":"script"'));
});

test('★ 解析器永不抛错（最坏输入）', () => {
  const worst = [
    '',
    ' ',
    '```',
    '```js',
    '[](  )',
    '[a](b',
    '***',
    '>>>>>>',
    '||||',
    '\u0000\u0001',
    '\u202eabc',
    'a'.repeat(1000),
    '*'.repeat(200),
    '`'.repeat(50),
  ];
  for (const w of worst) {
    assert.doesNotThrow(() => parseMarkdown(w), `输入 ${JSON.stringify(w.slice(0, 20))} 抛错`);
  }
});

test('★ 大输入（< 256KB）也能在合理时间内解析', () => {
  const para = '这是一段中文文字，带 `代码` 和 **粗体**。\n\n';
  const input = para.repeat(500);
  assert.ok(input.length < MAX_INPUT_BYTES);
  const start = Date.now();
  const r = parseMarkdown(input);
  const cost = Date.now() - start;
  assert.equal(r.degraded, null);
  assert.ok(cost < 2000, `解析耗时 ${cost}ms 过长`);
});
