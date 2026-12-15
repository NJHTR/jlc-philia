/**
 * 上下文片段测试（A13 / A14）。
 *
 * 核心验收标准（A13 的价值）：
 *   ★ 加一个新片段，不需要改 KIND_ORDER，也不需要改 assemble。
 *
 * 核心验收标准（A14）：
 *   ★ 指令三层 base / developer / user 各自独立、顺序正确、都是 Required。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ORDER,
  instructionOrder,
  textFragment,
  instructionFragment,
  instructionFragments,
  optional,
  required,
  toSegment,
  type ContextFragment,
  type InstructionLayer,
} from '../src/fragment.js';
import { assemble, KIND_ORDER, type Segment } from '../src/assemble.js';

// ── 片段契约 ──────────────────────────────────────

test('textFragment 造出可渲染的片段', () => {
  const f = textFragment({ id: 'x', order: 100, text: '你好' });
  assert.equal(f.id, 'x');
  assert.equal(f.order, 100);
  assert.equal(f.render(), '你好');
  assert.deepEqual(f.retention, { kind: 'Optional', priority: 'Commentary' });
});

test('片段可自定义 retention', () => {
  const f = textFragment({ id: 'x', order: 1, text: 't', retention: { kind: 'Required' } });
  assert.deepEqual(f.retention, { kind: 'Required' });
});

test('片段携带 seq 与 age（可选）', () => {
  const f = textFragment({ id: 'x', order: 1, text: 't', seq: 7, age: 3 });
  assert.equal(f.seq, 7);
  assert.equal(f.age, 3);
});

test('不给 seq / age 时字段不存在（不是 undefined 占位）', () => {
  const f = textFragment({ id: 'x', order: 1, text: 't' });
  assert.equal('seq' in f, false);
  assert.equal('age' in f, false);
});

test('toSegment 转成 assemble 的段', () => {
  const seg = toSegment(textFragment({ id: 'x', order: 250, text: '内容' }));
  assert.equal(seg.id, 'x');
  assert.equal(seg.text, '内容');
  assert.equal(seg.order, 250);
});

// ── ★★ A13 验收标准：加片段不改枚举 ───────────────

test('★★★ 加一个新片段不需要改 KIND_ORDER（A13 的核心价值）', () => {
  /*
   * 这个测试造一个「全新的片段类型」——它的 order 落在任意位置，
   * 而且它的 kind 由 kindOf 反推（不是从 KIND_ORDER 里选的）。
   *
   * 若能装配且顺序正确，就证明：装配器不认识具体片段，只看 order。
   */
  const novel: ContextFragment = {
    id: 'novel:sensor',
    order: 650, // 落在 hookContext(600) 与 recent(700) 之间
    retention: { kind: 'Required' },
    render: () => '传感器读数：温度 26°C',
  };

  const seg = toSegment(novel);
  const r = assemble({
    segments: [
      seg,
      toSegment(textFragment({ id: 'before', order: 600, text: '前' })),
      toSegment(textFragment({ id: 'after', order: 700, text: '后' })),
    ],
    windowTokens: 10_000,
    contextWatermark: 0,
  });

  assert.equal(r.ok, true);
  const order = r.kept.map((s) => s.id);
  assert.deepEqual(order, ['before', 'novel:sensor', 'after'], '新片段插在正确位置');
});

test('★ 新增片段的 order 落在 KIND_ORDER 之外也能排序', () => {
  /*
   * 用 -9999 与 99999 这种远超枚举下标的值 ——
   * 若仍用 kind 下标排序，会挤在同一档；用 order 则正确分先后。
   */
  const a = toSegment({ id: 'a', order: -9999, retention: { kind: 'Required' }, render: () => 'A' });
  const b = toSegment({ id: 'b', order: 99999, retention: { kind: 'Required' }, render: () => 'B' });

  const r = assemble({ segments: [b, a], windowTokens: 10_000, contextWatermark: 0 });
  assert.deepEqual(r.kept.map((s) => s.id), ['a', 'b']);
});

test('★ 不给 order 时回落到旧枚举（向后兼容）', () => {
  const legacy: Segment[] = [
    { id: 't', kind: 'tools', retention: { kind: 'Required' }, text: '工具' },
    { id: 'p', kind: 'pointer', retention: { kind: 'Required' }, text: '指针' },
  ];
  const r = assemble({ segments: legacy, windowTokens: 10_000, contextWatermark: 0 });
  assert.deepEqual(r.kept.map((s) => s.id), ['p', 't'], '旧枚举顺序：pointer 在 tools 之前');
});

test('★ order 优先于 kind（两者冲突时听 order）', () => {
  /*
   * 造一个真正的冲突：
   *   x：kind='tools'（枚举下标 9，最后），但 order=-100（最前）
   *   y：kind='pointer'（枚举下标 0，最前），不给 order（回落 0）
   *
   *   若听 kind  → y(0) 在前
   *   若听 order → x(-100) 在前
   * 两种规则结论相反，才能证明 order 真的压过 kind。
   */
  const x: Segment = {
    id: 'x',
    kind: 'tools',
    order: -100,
    retention: { kind: 'Required' },
    text: 'x',
  };
  const y: Segment = { id: 'y', kind: 'pointer', retention: { kind: 'Required' }, text: 'y' };

  const r = assemble({ segments: [y, x], windowTokens: 10_000, contextWatermark: 0 });
  assert.deepEqual(r.kept.map((s) => s.id), ['x', 'y'], 'order(-100) 压过 kind 下标(9 vs 0)');
});

// ── ★★ A14 指令分层 ───────────────────────────────

test('★★ 指令三层顺序：base < developer < user', () => {
  const b = instructionOrder('base');
  const d = instructionOrder('developer');
  const u = instructionOrder('user');
  assert.ok(b < d, `base(${b}) 该早于 developer(${d})`);
  assert.ok(d < u, `developer(${d}) 该早于 user(${u})`);
});

test('★★ 三层都在 pointer 之后、recent 之前（与身份同属最不该稀释的内容）', () => {
  for (const layer of ['base', 'developer', 'user'] as const) {
    const o = instructionOrder(layer);
    assert.ok(o > ORDER.pointer, `${layer}(${o}) 该在 pointer(${ORDER.pointer}) 之后`);
    assert.ok(o < ORDER.recent, `${layer}(${o}) 该在 recent(${ORDER.recent}) 之前`);
  }
});

test('★★ 指令片段是 Required（缺了模型就不知道规矩）', () => {
  for (const layer of ['base', 'developer', 'user'] as const) {
    const f = instructionFragment(layer, '内容');
    assert.deepEqual(f.retention, { kind: 'Required' }, `${layer} 必须是 Required`);
  }
});

test('指令片段 id 带层级', () => {
  assert.equal(instructionFragment('base', 'x').id, 'instruction:base');
  assert.equal(instructionFragment('developer', 'x').id, 'instruction:developer');
  assert.equal(instructionFragment('user', 'x').id, 'instruction:user');
});

test('instructionFragments 只造有内容的层（空分支显式测）', () => {
  const fs = instructionFragments({
    base: '基础',
    developer: '   ', // 空白，应跳过
    // user 未给，应跳过
  });
  assert.equal(fs.length, 1);
  assert.equal(fs[0]!.id, 'instruction:base');
});

test('instructionFragments 三层齐全时顺序正确', () => {
  const fs = instructionFragments({ base: 'b', developer: 'd', user: 'u' });
  assert.equal(fs.length, 3);
  const orders = fs.map((f) => f.order);
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b), '按 base → developer → user');
});

test('三层都不给时返回空数组', () => {
  assert.deepEqual(instructionFragments({}), []);
});

// ── 装配集成 ──────────────────────────────────────

test('指令三层能一起装配，顺序为 base → developer → user', () => {
  const segs = instructionFragments({ base: '你是助手', developer: '用中文', user: '解释一下' })
    .map(toSegment);

  const r = assemble({ segments: segs, windowTokens: 10_000, contextWatermark: 0 });
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.kept.map((s) => s.id),
    ['instruction:base', 'instruction:developer', 'instruction:user'],
  );
});

test('Required 超预算时 fail（指令不能被静默丢弃）', () => {
  const segs = instructionFragments({ base: '很长的指令'.repeat(200) }).map(toSegment);
  const r = assemble({ segments: segs, windowTokens: 10, contextWatermark: 0 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'CONTEXT_TOO_SMALL');
});

// ── 便捷构造 ──────────────────────────────────────

test('optional / required 便捷构造', () => {
  const o = optional('Tool', 'o', 900, '旁注');
  assert.deepEqual(o.retention, { kind: 'Optional', priority: 'Tool' });

  const r = required('r', 100, '必须有');
  assert.deepEqual(r.retention, { kind: 'Required' });
});

// ── ORDER 槽位 ────────────────────────────────────

test('ORDER 的槽位间距是 100（方便插入）', () => {
  const vals = Object.values(ORDER);
  for (let i = 1; i < vals.length; i++) {
    assert.equal(vals[i]! - vals[i - 1]!, 100, '相邻槽位间距应为 100');
  }
});

test('ORDER 槽位单调递增', () => {
  const vals = Object.values(ORDER);
  assert.deepEqual(vals, [...vals].sort((a, b) => a - b));
});

test('ORDER 的键与 KIND_ORDER 一致（只是命名建议，装配器不依赖）', () => {
  /*
   * 〔为什么测这个〕
   * ORDER 是给人看的命名建议；KIND_ORDER 是旧枚举。
   * 两者应当对应，但**装配器不 import ORDER**（这点由 assemble.ts 的
   * compareForAdmission 证明 —— 它只看 order 数值）。
   */
  const kindKeys = KIND_ORDER.map((k) => (k === 'hook-context' ? 'hookContext' : k));
  assert.deepEqual(Object.keys(ORDER), kindKeys);
});

// ── segment 的 kind 反推 ──────────────────────────

test('toSegment 按 order 反推一个可读的 kind', () => {
  assert.equal(toSegment(textFragment({ id: '1', order: ORDER.pointer, text: 't' })).kind, 'pointer');
  assert.equal(toSegment(textFragment({ id: '2', order: ORDER.recent, text: 't' })).kind, 'recent');
  assert.equal(toSegment(textFragment({ id: '3', order: ORDER.tools, text: 't' })).kind, 'tools');
});

test('order 超出范围时 kind 落到边界（不崩）', () => {
  assert.equal(toSegment(textFragment({ id: '1', order: -100, text: 't' })).kind, 'pointer');
  assert.equal(toSegment(textFragment({ id: '2', order: 99999, text: 't' })).kind, 'tools');
});
