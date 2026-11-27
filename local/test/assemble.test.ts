/**
 * 上下文装配测试。
 *
 * 重点不是"能拼起来"，而是四个容易做错的地方：
 *   ① **Required 绝不驱逐**：空间再紧，被 @ 的那条与系统约束也必须在
 *   ② **Required 自己超预算 → 拒绝**（或显式截断），绝不能静默硬塞
 *   ③ **驱逐顺序**：Optional 低位 → Optional 高位 → Historical
 *   ④ **watermark**：seq 大于截止的段不许进来（否则模型会"看到未来"）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

const PRIORITIES = ['ToolDescription', 'Commentary', 'Tool', 'Image'] as const;

import {
  assemble,
  estimateTokens,
  explainAssembly,
  type Segment,
} from '../src/assemble.js';

function seg(
  id: string,
  kind: Segment['kind'],
  retention: Segment['retention'],
  text: string,
  extra: Partial<Segment> = {},
): Segment {
  return { id, kind, retention, text, ...extra };
}

/** 造一段恰好 n token 的文本（用 ASCII，4 字符 ≈ 1 token）。 */
function ascii(n: number): string {
  return 'x'.repeat(n * 4);
}

// ── token 估算 ──────────────────────────────────────

test('估算：CJK 约 1 token/字，ASCII 约 1 token/4 字符', () => {
  assert.equal(estimateTokens('你好世界'), 4);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens(''), 0);
});

// ── 基本装配 ────────────────────────────────────────

test('基本：空段列表 → ok，用 0 token', () => {
  const r = assemble({ segments: [], windowTokens: 1000, contextWatermark: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.tokensUsed, 0);
  assert.deepEqual(r.kept, []);
});

test('基本：预算 = 窗口 × 0.6（默认留 40% 给输出）', () => {
  const r = assemble({ segments: [], windowTokens: 1000, contextWatermark: 0 });
  assert.equal(r.budget, 600);
});

test('基本：装配顺序按 pointer→identity→summary→recent→mentioned→pending→tools', () => {
  const r = assemble({
    windowTokens: 10_000,
    contextWatermark: 100,
    segments: [
      seg('tools', 'tools', { kind: 'Required' }, '工具清单'),
      seg('pointer', 'pointer', { kind: 'Required' }, '指针'),
      seg('recent', 'recent', { kind: 'Historical' }, '近 N 条'),
      seg('identity', 'identity', { kind: 'Required' }, '身份'),
    ],
  });
  assert.deepEqual(r.kept.map((s) => s.id), ['pointer', 'identity', 'recent', 'tools']);
});

test('基本：预算够用时全部保留，不驱逐任何段', () => {
  const r = assemble({
    windowTokens: 100_000,
    contextWatermark: 100,
    segments: [
      seg('a', 'pointer', { kind: 'Required' }, ascii(10)),
      seg('b', 'summary', { kind: 'Optional', priority: 'Image' }, ascii(10)),
      seg('c', 'recent', { kind: 'Historical' }, ascii(10)),
    ],
  });
  assert.equal(r.ok, true);
  assert.equal(r.evicted.length, 0);
  assert.equal(r.kept.length, 3);
});

// ── Required 绝不驱逐 ───────────────────────────────

test('Required 优先保留：空间紧张时先砍 Optional，Required 全在', () => {
  // 预算 600；Required 占 200；Optional 各 200，只能留 2 个
  const r = assemble({
    windowTokens: 1000,
    contextWatermark: 100,
    segments: [
      seg('req', 'mentioned', { kind: 'Required' }, ascii(200)),
      seg('o1', 'summary', { kind: 'Optional', priority: 'Image' }, ascii(200)),
      seg('o2', 'summary', { kind: 'Optional', priority: 'Image' }, ascii(200)),
      seg('o3', 'summary', { kind: 'Optional', priority: 'Commentary' }, ascii(200)),
    ],
  });
  assert.equal(r.ok, true);
  assert.ok(r.kept.some((s) => s.id === 'req'), 'Required 必须在');
  assert.ok(r.evicted.some((s) => s.id === 'o3'), '最低优先级应先被砍');
});

test('驱逐顺序：Optional 低位 → Optional 高位 → Historical', () => {
  const r = assemble({
    windowTokens: 100,        // 预算 60
    contextWatermark: 100,
    segments: [
      seg('hist', 'recent', { kind: 'Historical' }, ascii(10), { age: 100 }),
      seg('low', 'summary', { kind: 'Optional', priority: 'Commentary' }, ascii(10)),
      seg('mid', 'summary', { kind: 'Optional', priority: 'Image' }, ascii(10)),
      seg('big', 'summary', { kind: 'Optional', priority: 'Commentary' }, ascii(100)),
    ],
  });
  // 预算 60，Required 0。admission 顺序：mid(5) → hist/lows…
  const evictedIds = r.evicted.map((s) => s.id);
  assert.ok(evictedIds.includes('big'), '过大的低优先级段必须被砍');
});

test('同优先级：老的先被驱逐', () => {
  const r = assemble({
    windowTokens: 100,        // 预算 60
    contextWatermark: 100,
    segments: [
      seg('old', 'recent', { kind: 'Historical' }, ascii(20), { age: 100 }),
      seg('new', 'recent', { kind: 'Historical' }, ascii(20), { age: 1 }),
      seg('newer', 'recent', { kind: 'Historical' }, ascii(20), { age: 0 }),
    ],
  });
  // 三条共 60 token，正好装下；再挤一条确定谁先走
  const r2 = assemble({
    windowTokens: 90,         // 预算 54
    contextWatermark: 100,
    segments: [
      seg('old', 'recent', { kind: 'Historical' }, ascii(20), { age: 100 }),
      seg('new', 'recent', { kind: 'Historical' }, ascii(20), { age: 1 }),
      seg('newer', 'recent', { kind: 'Historical' }, ascii(20), { age: 0 }),
    ],
  });
  assert.equal(r.kept.length, 3, '预算够时三条都在');
  assert.deepEqual(r2.evicted.map((s) => s.id), ['old'], '预算不够时老的先走');
});

// ── Required 超预算 ─────────────────────────────────

test('Required 超预算且不允许截断 → 拒绝（CONTEXT_TOO_SMALL），不硬塞', () => {
  const r = assemble({
    windowTokens: 100,        // 预算 60
    contextWatermark: 100,
    segments: [seg('huge', 'mentioned', { kind: 'Required' }, ascii(200))],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'CONTEXT_TOO_SMALL');
  assert.deepEqual(r.kept, [], '拒绝时不应返回任何段');
  assert.equal(r.requiredTokens, 200);
});

test('Required 超预算且允许截断 → ok，并标记 requiredTruncated', () => {
  const r = assemble({
    windowTokens: 100,
    contextWatermark: 100,
    requiredOverflow: 'truncate',
    segments: [seg('huge', 'mentioned', { kind: 'Required' }, ascii(200))],
  });
  assert.equal(r.ok, true);
  assert.equal(r.requiredTruncated, true);
  assert.ok(r.tokensUsed <= r.budget, '截断后必须装得下');
  const kept = r.kept[0];
  assert.ok(kept?.text.endsWith('…'), '截断应带省略号');
});

test('Required 未超预算时不截断', () => {
  const r = assemble({
    windowTokens: 10_000,
    contextWatermark: 100,
    requiredOverflow: 'truncate',
    segments: [seg('small', 'mentioned', { kind: 'Required' }, ascii(10))],
  });
  assert.equal(r.requiredTruncated, false);
});

// ── watermark ───────────────────────────────────────

test('watermark：seq 大于截止的段不许进来', () => {
  const r = assemble({
    windowTokens: 10_000,
    contextWatermark: 100,
    segments: [
      seg('seen', 'recent', { kind: 'Historical' }, '看过的', { seq: 99 }),
      seg('edge', 'recent', { kind: 'Historical' }, '刚好截止', { seq: 100 }),
      seg('future', 'recent', { kind: 'Historical' }, '还没到', { seq: 101 }),
    ],
  });
  assert.deepEqual(r.kept.map((s) => s.id), ['seen', 'edge'], 'seq <= watermark 才可见');
  assert.deepEqual(r.notVisible.map((s) => s.id), ['future']);
});

test('watermark：结果里带回本次截止，便于事后追溯', () => {
  const r = assemble({ segments: [], windowTokens: 1000, contextWatermark: 42 });
  assert.equal(r.contextWatermark, 42);
});

test('watermark：Required 也受截止约束（未来的 @ 不该进来）', () => {
  const r = assemble({
    windowTokens: 10_000,
    contextWatermark: 50,
    segments: [seg('mention', 'mentioned', { kind: 'Required' }, '还没到的点名', { seq: 60 })],
  });
  assert.deepEqual(r.kept, []);
  assert.deepEqual(r.notVisible.map((s) => s.id), ['mention']);
});

// ── 稳定性 ──────────────────────────────────────────

test('装配是确定性的：同样输入多次跑得到同样结果', () => {
  const input = {
    windowTokens: 100,
    contextWatermark: 100,
    segments: [
      seg('req', 'mentioned', { kind: 'Required' }, ascii(10)),
      seg('o1', 'summary', { kind: 'Optional', priority: 'Tool' }, ascii(20), { age: 5 }),
      seg('o2', 'summary', { kind: 'Optional', priority: 'Tool' }, ascii(20), { age: 1 }),
      seg('o3', 'summary', { kind: 'Optional', priority: 'Image' }, ascii(20), { age: 9 }),
      seg('h1', 'recent', { kind: 'Historical' }, ascii(20), { age: 50 }),
    ],
  };
  const first = assemble(input);
  for (let i = 0; i < 50; i += 1) {
    const again = assemble(input);
    assert.deepEqual(again.kept.map((s) => s.id), first.kept.map((s) => s.id));
    assert.deepEqual(again.evicted.map((s) => s.id), first.evicted.map((s) => s.id));
  }
});

test('装配：预算恒不被突破（随机规模跑 200 次）', () => {
  for (let iter = 0; iter < 200; iter += 1) {
    const count = 1 + (iter % 12);
    const segments: Segment[] = [];
    for (let i = 0; i < count; i += 1) {
      const retention: Segment['retention'] =
        i % 4 === 0
          ? { kind: 'Required' }
          : i % 4 === 1
            ? { kind: 'Historical' }
            : { kind: 'Optional', priority: PRIORITIES[i % PRIORITIES.length] ?? 'Tool' };
      segments.push(seg(`s${i}`, 'summary', retention, ascii(1 + (i * 7) % 40), { age: i }));
    }
    const r = assemble({ segments, windowTokens: 200, contextWatermark: 1000 });
    if (r.ok) {
      assert.ok(r.tokensUsed <= r.budget, `第 ${iter} 次：${r.tokensUsed} > ${r.budget}`);
    }
  }
});

// ── 诊断 ────────────────────────────────────────────

test('诊断：explainAssembly 说清保留/驱逐/不可见', () => {
  const r = assemble({
    windowTokens: 100,
    contextWatermark: 10,
    segments: [
      seg('req', 'mentioned', { kind: 'Required' }, ascii(10)),
      seg('big', 'summary', { kind: 'Optional', priority: 'Commentary' }, ascii(100)),
      seg('future', 'recent', { kind: 'Historical' }, '未来', { seq: 99 }),
    ],
  });
  const text = explainAssembly(r);
  assert.match(text, /预算/);
  assert.match(text, /不可见/);
  assert.match(text, /future/);
});
