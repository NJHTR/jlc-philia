/**
 * 解析缓存与预算测试（R7）。
 *
 * 依据 `docs/render-design.md §9.3 / §9.4`：
 *   · 缓存键 = id + contentHash；content 变化即失效
 *   · LRU 上限 500
 *   · 解析预算 8ms，超过则降级纯文本
 *   · 高亮预算 4ms，超过则不着色
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseWithBudget,
  contentHash,
  ParseCache,
  PARSE_BUDGET_MS,
  CACHE_LIMIT,
  HIGHLIGHT_BUDGET_MS,
  withinHighlightBudget,
} from '../src/parse-cache.js';

// ══════════════════════════════════════════════════
// 预算
// ══════════════════════════════════════════════════

test('★ 预算是 8ms（与设计一致）', () => {
  assert.equal(PARSE_BUDGET_MS, 8);
});

test('★ 高亮预算是 4ms（与设计一致）', () => {
  assert.equal(HIGHLIGHT_BUDGET_MS, 4);
});

test('正常文本不超预算', () => {
  const r = parseWithBudget('这是一段普通文字，带 `code` 和 **粗体**。');
  assert.equal(r.budgetExceeded, false);
  assert.ok(r.costMs <= PARSE_BUDGET_MS + 2, `耗时 ${r.costMs}ms`);
});

test('★ 超预算时降级为纯文本，但**内容保留**', () => {
  /*
   * 〔怎么造一个超预算的输入〕
   * 直接构造超长文本（接近 256KB 上限）——解析它通常真的会超过 8ms。
   * 如果机器太快没超，测试允许跳过（用条件断言），
   * 但**必须验证"降级时内容不丢"这个性质**。
   */
  const big = ('# 标题\n\n段落 with `code`\n\n' + 'x'.repeat(200)).repeat(300);
  const r = parseWithBudget(big);
  if (r.budgetExceeded) {
    assert.equal(r.degraded, 'too-large');
    assert.equal(r.nodes.length, 1);
    assert.equal(r.nodes[0]?.t, 'paragraph');
    const text = r.nodes[0]?.t === 'paragraph' && r.nodes[0].children[0]?.t === 'text'
      ? r.nodes[0].children[0].v
      : '';
    assert.equal(text, big, '降级后原文必须完整保留');
  } else {
    // 没超预算也说明预算是软阈值，不是硬崩溃
    assert.equal(r.degraded, null);
  }
});

test('★ 降级不会抛错', () => {
  const big = 'x'.repeat(100000);
  assert.doesNotThrow(() => parseWithBudget(big));
});

// ══════════════════════════════════════════════════
// 内容哈希
// ══════════════════════════════════════════════════

test('★ 同内容同哈希', () => {
  assert.equal(contentHash('abc'), contentHash('abc'));
});

test('★ 不同内容不同哈希', () => {
  assert.notEqual(contentHash('abc'), contentHash('abd'));
});

test('★ 哈希包含长度（防止简单碰撞）', () => {
  const a = contentHash('a');
  const b = contentHash('aa');
  assert.notEqual(a, b);
});

test('★ 长文本也能快速算出', () => {
  const big = 'x'.repeat(100000);
  const start = Date.now();
  contentHash(big);
  assert.ok(Date.now() - start < 100, '哈希不该是瓶颈');
});

test('空文本也有哈希', () => {
  assert.ok(contentHash('').length > 0);
});

// ══════════════════════════════════════════════════
// ★★ LRU 缓存
// ══════════════════════════════════════════════════

test('★★ 同 id 同内容命中缓存', () => {
  const c = new ParseCache();
  const a = c.get('m1', 'hello');
  const b = c.get('m1', 'hello');
  assert.equal(c.hits, 1);
  assert.equal(c.misses, 1);
  // 同一对象（没有重新解析）
  assert.equal(a, b);
});

test('★★ 同 id 内容变了 → 未命中（缓存失效）', () => {
  const c = new ParseCache();
  c.get('m1', 'hello');
  c.get('m1', 'hello world');
  assert.equal(c.misses, 1 + 1, '内容变化应重新解析');
});

test('不同 id 同内容 → 各自缓存', () => {
  const c = new ParseCache();
  c.get('m1', 'same');
  c.get('m2', 'same');
  assert.equal(c.misses, 2);
});

test('★★ 上限是 500（与设计一致）', () => {
  assert.equal(CACHE_LIMIT, 500);
});

test('★★ 超过上限时淘汰最久未用', () => {
  const c = new ParseCache();
  // 填满
  for (let i = 0; i < CACHE_LIMIT; i += 1) {
    c.get('m' + i, 'text' + i);
  }
  assert.equal(c.size, CACHE_LIMIT);
  // 再放一个 → 淘汰第一个
  c.get('new', 'new text');
  assert.equal(c.size, CACHE_LIMIT);
  // 第一个已被淘汰：再取它是 miss
  const before = c.misses;
  c.get('m0', 'text0');
  assert.equal(c.misses, before + 1, 'm0 应已被淘汰');
});

test('★ 访问过的条目不会被优先淘汰（LRU 语义）', () => {
  const c = new ParseCache();
  for (let i = 0; i < CACHE_LIMIT; i += 1) {
    c.get('m' + i, 'text' + i);
  }
  // 访问 m0，让它变"最近使用"
  c.get('m0', 'text0');
  // 再加一个 → 应淘汰 m1 而不是 m0
  c.get('new', 'new');
  const before = c.misses;
  c.get('m0', 'text0');
  assert.equal(c.misses, before, 'm0 应还在缓存里（刚访问过）');
  c.get('m1', 'text1');
  assert.equal(c.misses, before + 1, 'm1 应已被淘汰');
});

test('clear 清空并重置计数', () => {
  const c = new ParseCache();
  c.get('m1', 'x');
  c.clear();
  assert.equal(c.size, 0);
  assert.equal(c.hits, 0);
  assert.equal(c.misses, 0);
});

// ══════════════════════════════════════════════════
// 高亮预算
// ══════════════════════════════════════════════════

test('★ 高亮预算判断', () => {
  assert.equal(withinHighlightBudget(0), true);
  assert.equal(withinHighlightBudget(4), true);
  assert.equal(withinHighlightBudget(4.1), false);
  assert.equal(withinHighlightBudget(100), false);
});
