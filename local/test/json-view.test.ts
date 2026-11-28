/**
 * JSON 视图测试（R4）。
 *
 * 依据 `docs/render-design.md §6.1`：
 *   · 缩进 2、**键按原顺序**（不排序）
 *   · 深度 > 3 折叠（这里测 `collapsible` 标记，深度判断在渲染层）
 *   · 五类着色
 *   · MAX_JSON_NODES = 500 截断
 *   · **循环引用降级**并标注"无法序列化"
 *   · **非有限数字标注 `null (Infinity)`**
 *   · 长字符串 > 200 字符折叠
 *
 * §12 验收标准 7：循环引用 JSON 不崩。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildJsonView,
  jsonViewToText,
  MAX_JSON_NODES,
  JSON_COLLAPSE_DEPTH,
  JSON_LONG_STRING,
  type JsonLine,
} from '../src/json-view.js';

/** 一行的纯文本（用于断言内容）。 */
function text(line: JsonLine): string {
  return line.tokens.map((t) => t.text).join('');
}

/** 全部行拼成文本。 */
function allText(lines: JsonLine[]): string {
  return lines.map(text).join('\n');
}

/** 找某类 token。 */
function tokensOf(lines: JsonLine[], kind: string): string[] {
  const out: string[] = [];
  for (const l of lines) for (const t of l.tokens) if (t.kind === kind) out.push(t.text);
  return out;
}

// ══════════════════════════════════════════════════
// 基本结构
// ══════════════════════════════════════════════════

test('标量：字符串', () => {
  const r = buildJsonView('hi');
  assert.equal(r.degraded, null);
  assert.equal(r.lines.length, 1);
  assert.equal(text(r.lines[0]!), '"hi"');
  assert.equal(tokensOf(r.lines, 'string')[0], '"hi"');
});

test('标量：数字', () => {
  const r = buildJsonView(42);
  assert.equal(tokensOf(r.lines, 'number')[0], '42');
});

test('标量：布尔', () => {
  assert.equal(tokensOf(buildJsonView(true).lines, 'boolean')[0], 'true');
  assert.equal(tokensOf(buildJsonView(false).lines, 'boolean')[0], 'false');
});

test('标量：null', () => {
  assert.equal(tokensOf(buildJsonView(null).lines, 'null')[0], 'null');
});

test('★ 空对象 / 空数组是单行', () => {
  const o = buildJsonView({});
  assert.equal(o.lines.length, 1);
  assert.equal(text(o.lines[0]!), '{}');
  assert.equal(o.lines[0]!.collapsible, false);

  const a = buildJsonView([]);
  assert.equal(text(a.lines[0]!), '[]');
});

test('★ 对象的容器首行可折叠、带子项数', () => {
  const r = buildJsonView({ a: 1, b: 2 });
  const first = r.lines[0]!;
  assert.equal(first.collapsible, true);
  assert.equal(first.childCount, 2);
  assert.equal(text(first), '{');
});

test('★ 数组的容器首行可折叠', () => {
  const r = buildJsonView([1, 2, 3]);
  assert.equal(r.lines[0]!.collapsible, true);
  assert.equal(r.lines[0]!.childCount, 3);
  assert.equal(text(r.lines[0]!), '[');
});

test('对象完整输出（含缩进层级）', () => {
  const r = buildJsonView({ a: 1 });
  assert.equal(r.lines.length, 3);
  assert.deepEqual(r.lines.map((l) => l.depth), [0, 1, 0]);
  assert.equal(text(r.lines[0]!), '{');
  assert.equal(text(r.lines[1]!), '"a": 1');
  assert.equal(text(r.lines[2]!), '}');
});

// ══════════════════════════════════════════════════
// ★ 键序（§6.1：不排序）
// ══════════════════════════════════════════════════

test('★★ 键保持原顺序（不排序）', () => {
  // 刻意用非字典序
  const r = buildJsonView({ z: 1, a: 2, m: 3 });
  const keys = tokensOf(r.lines, 'key');
  assert.deepEqual(keys, ['"z"', '"a"', '"m"'], '排序会丢语义');
});

test('★ 数字键（数组下标）不冒充 key token', () => {
  const r = buildJsonView([10, 20]);
  assert.deepEqual(tokensOf(r.lines, 'key'), [], '数组不该有 key token');
});

// ══════════════════════════════════════════════════
// 五类着色
// ══════════════════════════════════════════════════

test('★ 五类 token 都能出现', () => {
  const r = buildJsonView({ k: 's', n: 1, b: true, z: null });
  const kinds = new Set<string>();
  for (const l of r.lines) for (const t of l.tokens) kinds.add(t.kind);
  for (const want of ['key', 'string', 'number', 'boolean', 'null', 'punct']) {
    assert.ok(kinds.has(want), `缺少 ${want}`);
  }
});

// ══════════════════════════════════════════════════
// ★ 循环引用（§6.1 / §12.7）
// ══════════════════════════════════════════════════

test('★★ 循环引用降级，不崩', () => {
  const a: Record<string, unknown> = { name: 'a' };
  a['self'] = a;
  const r = buildJsonView(a);
  assert.equal(r.degraded, 'circular');
  assert.deepEqual(r.lines, []);
});

test('★★ 间接循环也降级', () => {
  const a: Record<string, unknown> = {};
  const b: Record<string, unknown> = { a };
  a['b'] = b;
  assert.equal(buildJsonView(a).degraded, 'circular');
});

test('★★ 循环引用不抛错（只是标记）', () => {
  const a: Record<string, unknown> = {};
  a['self'] = a;
  assert.doesNotThrow(() => buildJsonView(a));
});

test('★ 同一对象被引用两次但不是循环 —— 不降级', () => {
  /*
   * 〔为什么这条重要〕WeakSet 在"离开"时要 delete，
   * 否则 `{a: shared, b: shared}` 会被误判成循环引用。
   */
  const shared = { x: 1 };
  const r = buildJsonView({ a: shared, b: shared });
  assert.equal(r.degraded, null);
  assert.equal(tokensOf(r.lines, 'number').length, 2, '两份都要输出');
});

test('★★ 降级文本里有"无法序列化"', () => {
  const a: Record<string, unknown> = {};
  a['self'] = a;
  assert.match(jsonViewToText(a), /无法序列化/);
});

// ══════════════════════════════════════════════════
// ★ 非有限数字（§6.1）
// ══════════════════════════════════════════════════

test('★★ Infinity 标成 null 但附注 (Infinity)', () => {
  const r = buildJsonView({ x: Infinity });
  const t = allText(r.lines);
  assert.ok(t.includes('null'), '主体是 null');
  assert.ok(t.includes('Infinity'), '必须标注原值，否则会被误解成真的 null');
  assert.ok(tokensOf(r.lines, 'note').some((n) => n.includes('Infinity')));
});

test('★★ NaN 同样标注', () => {
  const t = allText(buildJsonView({ x: NaN }).lines);
  assert.ok(t.includes('null'));
  assert.ok(t.includes('NaN'));
});

test('-Infinity 同样标注', () => {
  const t = allText(buildJsonView({ x: -Infinity }).lines);
  assert.ok(t.includes('null'));
  assert.ok(t.includes('-Infinity'));
});

test('普通数字不带附注', () => {
  const r = buildJsonView({ x: 1 });
  assert.deepEqual(tokensOf(r.lines, 'note'), []);
});

// ══════════════════════════════════════════════════
// ★ 长字符串折叠（§6.1）
// ══════════════════════════════════════════════════

test('★ 长字符串折叠并给总字数', () => {
  const long = 'x'.repeat(500);
  const r = buildJsonView({ s: long });
  const notes = tokensOf(r.lines, 'note');
  assert.equal(notes.length, 1);
  assert.ok(notes[0]!.includes('共 500 字'));
});

test('★ 短字符串不折叠', () => {
  const r = buildJsonView({ s: 'x'.repeat(JSON_LONG_STRING) });
  assert.deepEqual(tokensOf(r.lines, 'note'), []);
});

test('★ 折叠后内容不永久丢失（原值仍在 note 的字数里可推断）', () => {
  const long = 'y'.repeat(300);
  const r = buildJsonView({ s: long });
  assert.ok(allText(r.lines).includes('共 300 字'));
});

// ══════════════════════════════════════════════════
// ★ 节点上限（§6.1）
// ══════════════════════════════════════════════════

test('★★ 超过 500 节点就截断并标记', () => {
  const big = Array.from({ length: MAX_JSON_NODES + 100 }, (_, i) => i);
  const r = buildJsonView(big);
  assert.equal(r.truncated, true);
  assert.ok(r.lines.length < big.length + 2, '不应输出全部行');
});

test('未超限时不截断', () => {
  const r = buildJsonView(Array.from({ length: 10 }, (_, i) => i));
  assert.equal(r.truncated, false);
});

test('★ 上限是 500（与设计一致）', () => {
  assert.equal(MAX_JSON_NODES, 500);
});

test('★ 折叠深度常量是 3（与设计一致）', () => {
  assert.equal(JSON_COLLAPSE_DEPTH, 3);
});

// ══════════════════════════════════════════════════
// 嵌套与路径
// ══════════════════════════════════════════════════

test('★ 嵌套对象的 depth 递增', () => {
  const r = buildJsonView({ a: { b: 1 } });
  const depths = r.lines.map((l) => l.depth);
  assert.deepEqual(depths, [0, 1, 2, 1, 0]);
});

test('★ 每行带 path（用于记住展开状态）', () => {
  const r = buildJsonView({ a: { b: 1 } });
  const paths = r.lines.map((l) => l.path);
  assert.deepEqual(paths[0], []);
  assert.deepEqual(paths[1], ['a']);
  assert.deepEqual(paths[2], ['a', 'b']);
});

test('★ 数组的 path 用数字下标', () => {
  const r = buildJsonView({ list: [1] });
  const paths = r.lines.map((l) => l.path);
  assert.deepEqual(paths[2], ['list', 0]);
});

test('★ 深层嵌套不崩（硬上限 40）', () => {
  let deep: unknown = 1;
  for (let i = 0; i < 100; i += 1) deep = { a: deep };
  const r = buildJsonView(deep);
  assert.equal(r.degraded, null);
  assert.ok(r.lines.length > 0);
  assert.ok(allText(r.lines).includes('过深'));
});

// ══════════════════════════════════════════════════
// 健壮性
// ══════════════════════════════════════════════════

test('★ 永不抛错（最坏输入）', () => {
  const worst: unknown[] = [
    undefined,
    null,
    0,
    '',
    Symbol('s'),
    () => 1,
    new Map(),
    new Set(),
    new Date(),
    Object.create(null),
    { ['__proto__']: 1 },
    Array.from({ length: 1000 }, (_, i) => ({ i })),
  ];
  for (const [i, w] of worst.entries()) {
    /*
     * 〔为什么不用 String(w) 做提示〕
     * `Object.create(null)` 没有 toString，`String()` 会抛
     * "Cannot convert object to primitive value" ——
     * **那是测试自身的错，不是被测量函数的错**。
     * 第一版就是这么挂的，报错信息还误导了我。
     */
    assert.doesNotThrow(() => buildJsonView(w), `第 ${i} 个输入抛错`);
  }
});

test('★ 真实工具输出形状（list_tasks）', () => {
  const value = {
    tasks: [
      {
        taskId: 't-letter',
        subject: '给客户发催款函',
        mode: 'solo',
        revision: 4,
        remaining: 1,
        accepted: [],
        declined: [{ agentId: 'a-code', reason: '不能代表公司对外发函' }],
        state: 'stalled',
      },
    ],
  };
  const r = buildJsonView(value);
  assert.equal(r.degraded, null);
  const t = allText(r.lines);
  assert.ok(t.includes('"t-letter"'));
  assert.ok(t.includes('"solo"'));
  assert.ok(t.includes('"stalled"'));
  assert.equal(r.truncated, false);
});

test('★ 每个 token 的 kind 都在契约内', () => {
  const allowed = new Set(['key', 'string', 'number', 'boolean', 'null', 'punct', 'note']);
  const r = buildJsonView({ a: [1, 'x', true, null, { b: Infinity }] });
  for (const l of r.lines) {
    for (const t of l.tokens) {
      assert.ok(allowed.has(t.kind), `未知 kind ${t.kind}`);
    }
  }
});

test('★ jsonViewToText 对正常值给出缩进 2 的 JSON', () => {
  assert.equal(jsonViewToText({ a: 1 }), '{\n  "a": 1\n}');
});
