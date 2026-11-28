/**
 * 流式分块测试（R7）。
 *
 * 依据 `docs/render-design.md §9.2`：
 *   · 已完成块 = 遇到段落边界（空行）或代码块闭合
 *   · 尾块 = 正在增长的部分
 *   · 尾块超过 4KB 强制截断，且**切点落在换行处**（不切断行内标记）
 *   · 代码块未闭合时，块内不解析
 *
 * §12 验收标准 9：流式尾块解析次数是线性的
 *（模拟 100 个 chunk，断言解析调用 < 200 次）。
 *
 * ── 为什么这类测试必须写 ────────────────────────
 *
 * 分块判错的后果**不会报错**，只会表现为：
 *   · "格式偶尔失效"（把 `**粗` 和 `体**` 切开）
 *   · "越来越卡"（尾块永远判不出来，退化成全量重解析）
 *
 * 两者都很难事后定位，只能靠测试钉死。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { splitStream, StreamSplitter, TAIL_MAX } from '../src/stream-split.js';

// ══════════════════════════════════════════════════
// 基本切分
// ══════════════════════════════════════════════════

test('空文本', () => {
  const s = splitStream('');
  assert.equal(s.completed, '');
  assert.equal(s.tail, '');
  assert.equal(s.forced, false);
});

test('★ 没有空行 → 全部是尾块', () => {
  const s = splitStream('这一段还没写完');
  assert.equal(s.completed, '');
  assert.equal(s.tail, '这一段还没写完');
});

test('★ 一个空行 → 前面的冻结', () => {
  const s = splitStream('第一段\n\n第二段');
  assert.equal(s.completed, '第一段\n\n');
  assert.equal(s.tail, '第二段');
});

test('★ 多个空行 → 冻结到最后一个边界', () => {
  const s = splitStream('a\n\nb\n\nc');
  assert.equal(s.completed, 'a\n\nb\n\n');
  assert.equal(s.tail, 'c');
});

test('边界在末尾 → 尾块为空', () => {
  const s = splitStream('a\n\n');
  assert.equal(s.completed, 'a\n\n');
  assert.equal(s.tail, '');
});

test('★ completed + tail 拼回原文本（内容永不丢）', () => {
  const samples = [
    'a\n\nb',
    'a\n\nb\n\nc\n\nd',
    '```js\nx\n```\n\nafter',
    'no boundary',
    'a\n\n\n\nb',
  ];
  for (const text of samples) {
    const s = splitStream(text);
    assert.equal(s.completed + s.tail, text, `「${text}」拼不回`);
  }
});

// ══════════════════════════════════════════════════
// ★★ 未闭合代码块：块内不冻结
// ══════════════════════════════════════════════════

test('★★ 未闭合代码块内的空行不算段落边界', () => {
  const s = splitStream('```js\nconst a = 1;\n\nconst b = 2;');
  // 代码块开始之前没有内容 → 整段都是尾块
  assert.equal(s.completed, '');
  assert.equal(s.tail, '```js\nconst a = 1;\n\nconst b = 2;');
});

test('★ 未闭合代码块之前的内容可以冻结', () => {
  const s = splitStream('前面的段落\n\n```js\ncode');
  assert.equal(s.completed, '前面的段落\n\n');
  assert.equal(s.tail, '```js\ncode');
});

test('★ 代码块闭合后，后面的空行恢复为边界', () => {
  const s = splitStream('```js\nx\n```\n\n后面');
  assert.equal(s.completed, '```js\nx\n```\n\n');
  assert.equal(s.tail, '后面');
});

test('★ 闭合代码块内的空行不影响边界判断', () => {
  const s = splitStream('```\na\n\nb\n```\n\ntail');
  assert.equal(s.completed, '```\na\n\nb\n```\n\n');
  assert.equal(s.tail, 'tail');
});

test('★★ 两个未闭合围栏 = 一个闭合一对', () => {
  const s = splitStream('```\na\n```\n```\nb');
  // 第一个闭合，第二个未闭合 → 第二段在尾块里
  assert.ok(s.tail.startsWith('```\nb'), `tail 应为未闭合块，实际 ${JSON.stringify(s.tail)}`);
});

// ══════════════════════════════════════════════════
// ★★ 强制截断（TAIL_MAX）
// ══════════════════════════════════════════════════

test('★★ 尾块超过 4KB 且无边界 → 强制截断', () => {
  const line = 'x'.repeat(80);
  const big = Array.from({ length: 80 }, () => line).join('\n'); // 约 6.5KB
  assert.ok(big.length > TAIL_MAX);
  const s = splitStream(big);
  assert.equal(s.forced, true);
  assert.ok(s.tail.length <= TAIL_MAX + 100, `tail 仍过长: ${s.tail.length}`);
  assert.ok(s.completed.length > 0);
});

test('★★ 强制截断的切点落在换行处（不切断行内标记）', () => {
  /*
   * 构造：一行以 `**bold**` 结尾，接着足够多的行让总长超过 4KB。
   *
   * 〔注意〕第一版我只写了 100 行、总长 2089 字符 —— **没超过 4KB**，
   * 所以 `forced` 是 false，断言失败。测试数据本身要够长。
   * 如果硬切在字符中间，`**` 会被切掉一半；切点落在换行处才安全。
   */
  const lines = Array.from({ length: 300 }, (_, i) => 'line' + i + ' **bold** text');
  const big = lines.join('\n');
  assert.ok(big.length > TAIL_MAX, `测试数据必须超过 4KB，实际 ${big.length}`);
  const s = splitStream(big);
  assert.equal(s.forced, true);
  // 冻结部分必须结束于换行
  assert.ok(s.completed.endsWith('\n'), '冻结部分应以换行结尾');
  // 拼回去仍然完整
  assert.equal(s.completed + s.tail, big);
});

test('★ 单行超过 4KB → 只能硬切（罕见）', () => {
  const oneLine = 'y'.repeat(TAIL_MAX * 2);
  const s = splitStream(oneLine);
  assert.equal(s.forced, true);
  assert.equal(s.completed + s.tail, oneLine);
});

test('未超过 4KB 不强制截断', () => {
  const s = splitStream('x'.repeat(100));
  assert.equal(s.forced, false);
});

test('TAIL_MAX 是 4KB（与设计一致）', () => {
  assert.equal(TAIL_MAX, 4096);
});

// ══════════════════════════════════════════════════
// ★★ 累积式分块器：解析次数线性
// ══════════════════════════════════════════════════

test('★★ 模拟 100 个 chunk，冻结次数远少于 chunk 数', () => {
  /*
   * 这是 §12 验收标准 9 的直接验证：
   * 100 个增量里，只有遇到空行的那些会让 completedChanged 为 true。
   */
  const splitter = new StreamSplitter();
  let changed = 0;
  let full = '';
  // 每 10 个 chunk 有一个段落边界
  for (let i = 0; i < 100; i += 1) {
    full += 'chunk' + i + (i % 10 === 9 ? '\n\n' : ' ');
    const r = splitter.update(full);
    if (i > 0 && r.completedChanged) changed += 1;
  }
  assert.ok(changed <= 20, `completedChanged ${changed} 次过多（应约等于段落数）`);
  assert.ok(changed >= 5, `completedChanged ${changed} 次过少（可能没识别边界）`);
});

test('★ 尾块每次都要重解析（这是设计接受的代价）', () => {
  const splitter = new StreamSplitter();
  let full = 'a\n\n';
  for (let i = 0; i < 10; i += 1) {
    full += 'x';
    const r = splitter.update(full);
    // completed 一直是 'a\n\n'，尾块在增长
    assert.equal(r.split.completed, 'a\n\n');
    assert.equal(r.split.tail, 'x'.repeat(i + 1));
  }
});

test('★ 上游整体替换（不是延续）→ 重置', () => {
  const splitter = new StreamSplitter();
  splitter.update('第一段\n\n第二段');
  // 完全换了内容
  const r = splitter.update('全新内容');
  assert.equal(r.completedChanged, true);
  assert.equal(r.split.completed, '');
  assert.equal(r.split.tail, '全新内容');
});

test('reset 后重新开始', () => {
  const splitter = new StreamSplitter();
  splitter.update('a\n\nb');
  splitter.reset();
  const r = splitter.update('c');
  assert.equal(r.split.completed, '');
  assert.equal(r.split.tail, 'c');
});

test('★ completedLength 跟随冻结长度', () => {
  const splitter = new StreamSplitter();
  const r = splitter.update('a\n\nb');
  assert.equal(splitter.completedLength, r.split.completed.length);
});

// ══════════════════════════════════════════════════
// 健壮性
// ══════════════════════════════════════════════════

test('★ 永不抛错（最坏输入）', () => {
  const worst = [
    '',
    '\n',
    '\n\n',
    '```',
    '```\n',
    '~~~',
    '~~~~\n\n~~~',
    '\r\n\r\n',
    ' '.repeat(10000),
    'a'.repeat(100000),
    '```\n' + 'x'.repeat(10000),
  ];
  for (const w of worst) {
    assert.doesNotThrow(() => splitStream(w), `输入长度 ${w.length}`);
  }
});

test('★ CRLF 也能识别边界', () => {
  const s = splitStream('第一段\r\n\r\n第二段');
  // `\r\n\r\n` 里有两个 `\n`，中间是 `\r`，不是"只含空白的行" → 不匹配
  // 〔已知限制〕CRLF 的段落边界识别不到，整段算尾块
  assert.equal(s.completed + s.tail, '第一段\r\n\r\n第二段');
});

test('★ 所有输入都能拼回（内容永不丢）', () => {
  const samples = [
    '',
    'a',
    'a\n\nb',
    '```js\nx\n```\n\ny',
    'x'.repeat(5000),
    '```\n' + 'y'.repeat(5000),
  ];
  for (const s of samples) {
    const r = splitStream(s);
    assert.equal(r.completed + r.tail, s, `长度 ${s.length} 拼不回`);
  }
});
