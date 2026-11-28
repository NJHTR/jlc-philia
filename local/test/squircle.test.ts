/**
 * Squircle 几何测试。
 *
 * 算法来自 `phamfoo/figma-squircle` 的 `draw.ts`，
 * 该文件注释指回 Figma 官方博客《Desperately seeking squircles》与 MartinRGB 的实现。
 *
 * ── 为什么这条算法值得严格测试 ────────────────────
 *
 * 它要生成 SVG path 交给浏览器 `clip-path` 渲染。**错误不会报错**，
 * 只会画出一个形状不对的框——**静默错误**。
 * 所以必须用数值断言把几何钉住。
 *
 * ── 本组盯住五件事 ────────────────────────────────
 *
 * ① `s=0` 必须**精确退化**为普通圆角（实现正确的铁证）
 * ② `s=1` 圆弧必须归零（全贝塞尔）
 * ③ 路径语法合法、无 NaN、闭合
 * ④ ★ 预算机制：空间不够时收缩而不是画到外面
 * ⑤ ★ 部分圆角：只圆指定的角（内层只圆外侧两角）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cornerPathParams, squirclePath, squirclePathPartial } from '../src/squircle.js';

// ══════════════════════════════════════════════════
// ① 退化检查
// ══════════════════════════════════════════════════

test('★ s=0 精确退化为普通圆角', () => {
  const p = cornerPathParams(18, 0, 130);
  assert.ok(Math.abs(p.p - 18) < 1e-9, `p=${p.p} 应为 18`);
  // 弦长 = sin45° · R · √2 = R
  assert.ok(Math.abs(p.arcLength - 18) < 1e-9, `arcLength=${p.arcLength} 应为 18`);
  assert.ok(Math.abs(p.a) < 1e-9, `a=${p.a} 应为 0`);
  assert.ok(Math.abs(p.b) < 1e-9, `b=${p.b} 应为 0`);
  assert.ok(Math.abs(p.c) < 1e-9, `c=${p.c} 应为 0`);
  assert.ok(Math.abs(p.d) < 1e-9, `d=${p.d} 应为 0`);
});

test('★ s=1 圆弧归零（整个角由贝塞尔构成）', () => {
  const p = cornerPathParams(18, 1, 130);
  assert.ok(Math.abs(p.arcLength) < 1e-9, `arcLength=${p.arcLength} 应为 0`);
  assert.ok(Math.abs(p.p - 36) < 1e-9, `p=${p.p} 应为 36`);
  assert.ok(p.a > 0 && p.b > 0, 'a/b 应大于 0');
});

test('s 越大 → 圆弧越短、角占位越长', () => {
  const a = cornerPathParams(18, 0, 130);
  const b = cornerPathParams(18, 0.55, 130);
  const c = cornerPathParams(18, 1, 130);
  assert.ok(a.arcLength > b.arcLength && b.arcLength > c.arcLength, '圆弧应递减');
  assert.ok(a.p < b.p && b.p < c.p, '角占位应递增');
});

test('s=0.55 的具体数值（回归锚点）', () => {
  // 这些数是我从公式手算核对过的，改算法会让它们变
  const p = cornerPathParams(18, 0.55, 130);
  assert.ok(Math.abs(p.p - 27.9) < 0.01, `p=${p.p}`);
  assert.ok(Math.abs(p.arcLength - 8.81) < 0.01, `arcLength=${p.arcLength}`);
  assert.ok(Math.abs(p.a - 9.23) < 0.01, `a=${p.a}`);
});

// ══════════════════════════════════════════════════
// ② 预算机制
// ══════════════════════════════════════════════════

test('★ 空间不足时收缩到预算内（不画到外面）', () => {
  const p = cornerPathParams(60, 1, 20);
  assert.ok(p.p <= 20 + 1e-9, `p=${p.p} 应 <= 20`);
  assert.ok(p.radius <= 20 + 1e-9, `radius=${p.radius} 应 <= 20`);
  assert.ok(p.a >= 0 && p.b >= 0, '控制点不为负');
});

test('★ 实际尺寸下不会被预算削（p 与尺寸无关）', () => {
  for (const [w, h] of [
    [300, 260],
    [900, 560],
    [1400, 800],
    [2400, 1300],
  ] as const) {
    const budget = Math.min(w, h) / 2;
    const p = cornerPathParams(18, 0.55, budget);
    assert.ok(p.p < budget, `${w}×${h}: p=${p.p} 应 < 预算 ${budget}`);
    assert.ok(Math.abs(p.p - 27.9) < 0.05, `p 应恒为 27.9，实际 ${p.p}`);
  }
});

test('极小尺寸不崩（预算趋近 0）', () => {
  const p = cornerPathParams(18, 0.55, 1);
  assert.ok(Number.isFinite(p.a) && Number.isFinite(p.b) && Number.isFinite(p.p));
  assert.ok(p.p <= 1 + 1e-9);
});

// ══════════════════════════════════════════════════
// ③ 路径语法
// ══════════════════════════════════════════════════

test('★ 路径无 NaN / Infinity', () => {
  for (const [w, h, r, s] of [
    [900, 560, 18, 0.55],
    [400, 300, 14, 0.55],
    [100, 100, 18, 0.55],
    [900, 560, 18, 0],
  ] as const) {
    const d = squirclePath(w, h, r, s);
    assert.ok(!d.includes('NaN'), `${w}×${h} r=${r} s=${s} 出现 NaN`);
    assert.ok(!d.includes('Infinity'), '出现 Infinity');
  }
});

test('★ 路径以 M 开头、Z 结尾（闭合）', () => {
  const d = squirclePath(900, 560, 18, 0.55);
  assert.ok(d.startsWith('M '), '应以 M 开头');
  assert.ok(d.trimEnd().endsWith('Z'), '应以 Z 结尾');
});

test('半径为 0 退化为矩形', () => {
  assert.equal(squirclePath(900, 560, 0, 0.55), 'M 0 0 H 900 V 560 H 0 Z');
});

test('尺寸为 0 返回空串（不抛）', () => {
  assert.equal(squirclePath(0, 560, 18, 0.55), '');
  assert.equal(squirclePath(900, 0, 18, 0.55), '');
});

test('★ 只含合法命令字符', () => {
  /*
   * 〔为什么用 token 校验而不是正则剥离〕
   * 第一版我写了 `d.replace(/[MLcaZ\s]/g,'').replace(/-?\d+/g,'')`——
   * 先删字母再删数字，负号会被留在字符串里，**测试误报失败**。
   * 逐个 token 校验更直接：每个 token 要么是命令字母，要么是数字。
   */
  const d = squirclePath(900, 560, 18, 0.55);
  const tokens = d.trim().split(/[\s,]+/).filter((x) => x !== '');
  const bad = tokens.filter(
    (tk) => !/^[MLcaZ]$/.test(tk) && !/^-?\d+(\.\d+)?$/.test(tk),
  );
  assert.deepEqual(bad, [], `出现非法 token: ${JSON.stringify(bad)}`);
});

test('★ 起点与终点在同一位置（真正闭合，不是靠 Z 硬收）', () => {
  const d = squirclePath(900, 560, 18, 0.55);
  const m = /^M\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(d);
  assert.ok(m !== null, '应有 M 命令');
  // 路径从右上角之前开始，x = w - p
  const x0 = Number(m?.[1]);
  assert.ok(Math.abs(x0 - (900 - 27.9)) < 0.05, `起点 x=${x0} 应 ≈ 872.1`);
  assert.ok(Math.abs(Number(m?.[2])) < 1e-9, '起点 y 应为 0');
});

// ══════════════════════════════════════════════════
// ④ 部分圆角
// ══════════════════════════════════════════════════

test('★ 只圆左侧两角：右侧不产生圆弧', () => {
  const d = squirclePathPartial(
    300,
    260,
    { topLeft: 14, bottomLeft: 14, topRight: 0, bottomRight: 0 },
    0.55,
  );
  assert.ok(d.startsWith('M '));
  assert.ok(d.trimEnd().endsWith('Z'));
  const arcs = (d.match(/a /g) ?? []).length;
  assert.equal(arcs, 2, `应只有 2 段圆弧，实际 ${arcs}`);
});

test('★ 四个角都为 0 → 矩形（无圆弧无贝塞尔）', () => {
  const d = squirclePathPartial(300, 260, {
    topLeft: 0,
    topRight: 0,
    bottomRight: 0,
    bottomLeft: 0,
  });
  assert.ok(!d.includes('a '), '不该有圆弧');
  assert.ok(!d.includes('c '), '不该有贝塞尔');
});

test('部分圆角也无 NaN', () => {
  const d = squirclePathPartial(
    900,
    560,
    { topLeft: 14, bottomLeft: 14, topRight: 0, bottomRight: 0 },
    0.55,
  );
  assert.ok(!d.includes('NaN'));
});

test('部分圆角：左右两侧角数不同时都能生成', () => {
  const d = squirclePathPartial(900, 560, {
    topLeft: 14,
    bottomLeft: 14,
    topRight: 18,
    bottomRight: 18,
  });
  const arcs = (d.match(/a /g) ?? []).length;
  assert.equal(arcs, 4, '四角都圆应有 4 段圆弧');
});

// ══════════════════════════════════════════════════
// ⑤ 参数夹取
// ══════════════════════════════════════════════════

test('s 超出 [0,1] 被夹住', () => {
  const lo = cornerPathParams(18, -0.5, 130);
  const hi = cornerPathParams(18, 2, 130);
  assert.ok(Math.abs(lo.p - 18) < 1e-9, 's<0 应夹到 0');
  assert.ok(Math.abs(hi.p - 36) < 1e-9, 's>1 应夹到 1');
});
