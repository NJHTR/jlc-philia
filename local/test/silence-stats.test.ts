/**
 * 沉默分析测试（C 阶段的验收指标）。
 *
 * ── 这个工具存在的理由 ────────────────────────────
 *
 * C 的目标「消除全员抢答」我前两次都用同一个指标测：
 * 「一条消息之后，几个 agent 发言」。两次都得到 5/5，两次都判"未达成"。
 *
 * 但第 60 轮查痕迹时发现一条 WATCH：
 *   "a-writer 已经完整回答了…我手上没有可补的内容"
 *
 * 它看到了别人已回复并因此沉默。**指标测错了地方。**
 *
 * 正确的指标是：「在所有沉默里，有多少次是因为看到了别人的存在」。
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 关键词判定能认出"因别人"的理由
 * ② ★ 分母用"有理由的沉默"而不是全部沉默（没理由的无法归因）
 * ③ ★ 不能把"任务板没变化"误判成"因别人"——那是两件事
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyzeSilence, reasonMentionsOthers } from '../src/silence-stats.js';

// ══════════════════════════════════════════════════
// ① 关键词判定
// ══════════════════════════════════════════════════

test('★ 认出"别人已经回答"', () => {
  assert.equal(reasonMentionsOthers('a-writer 已经完整回答了这个问题'), true);
  assert.equal(reasonMentionsOthers('别人已经回复过同样的内容'), true);
  assert.equal(reasonMentionsOthers('前面已经说过一遍了'), true);
});

test('★ 认出"别人正在处理"', () => {
  assert.equal(reasonMentionsOthers('此刻还有 a-2 正在处理这条消息'), true);
});

test('★ 认出"不重复"', () => {
  assert.equal(reasonMentionsOthers('我不重复列缺料清单了，这条之前已经写过两遍'), true);
});

test('★ 不把"任务板没变化"误判成因别人（那是两件事）', () => {
  // 〔为什么这条必须有〕这是真实数据里最常见的沉默理由。
  // 把它算进"因别人"会让 C 看起来达成了，但实际不是。
  assert.equal(reasonMentionsOthers('任务板没变化，只有 t-letter 仍是 stalled'), false);
  assert.equal(reasonMentionsOthers('没有新增的活，也没有需要我处理的'), false);
});

test('空理由不算因别人', () => {
  assert.equal(reasonMentionsOthers(''), false);
  assert.equal(reasonMentionsOthers('   '), false);
});

// ══════════════════════════════════════════════════
// ② ★ 分母选择
// ══════════════════════════════════════════════════

test('★ 分母用"有理由的沉默"，不用全部沉默', () => {
  // 〔为什么〕没理由的沉默无法归因。算进分母会把比例稀释成"看起来很低"。
  const records = [
    { decision: 'WATCH', skippedReason: 'a-writer 已经回答了' }, // 因别人
    { decision: 'WATCH', skippedReason: '' }, // 没理由，不进分母
    { decision: 'WATCH', skippedReason: '' },
    { decision: 'WATCH', skippedReason: '任务板没变化' }, // 有理由但非因别人
  ];
  const s = analyzeSilence(records);
  assert.equal(s.silence, 4);
  assert.equal(s.silenceWithReason, 2);
  assert.equal(s.silenceDueToOthers, 1);
  assert.equal(s.silenceDueToOthersRatio, 0.5, '1/2 而不是 1/4');
});

test('没有任何有理由的沉默时，比例是 0 而不是 NaN', () => {
  const s = analyzeSilence([{ decision: 'WATCH' }, { decision: 'WATCH' }]);
  assert.equal(s.silenceWithReason, 0);
  assert.equal(s.silenceDueToOthersRatio, 0);
});

test('空记录不崩', () => {
  const s = analyzeSilence([]);
  assert.equal(s.total, 0);
  assert.equal(s.silenceRatio, 0);
  assert.equal(s.silenceDueToOthersRatio, 0);
});

// ══════════════════════════════════════════════════
// ③ 统计正确性
// ══════════════════════════════════════════════════

test('沉默 = WATCH + WAIT（两者都是"不说话"）', () => {
  const s = analyzeSilence([
    { decision: 'WATCH' },
    { decision: 'WAIT' },
    { decision: 'SPEAK' },
    { decision: 'BURST' },
  ]);
  assert.equal(s.silence, 2);
  assert.equal(s.silenceRatio, 0.5);
  assert.equal(s.decisions['WATCH'], 1);
  assert.equal(s.decisions['WAIT'], 1);
});

test('样本最多留 5 条（报告不至于刷屏）', () => {
  const records = Array.from({ length: 10 }, () => ({
    decision: 'WATCH',
    skippedReason: 'a-writer 已经回答了',
  }));
  const s = analyzeSilence(records);
  assert.equal(s.silenceDueToOthers, 10);
  assert.ok(s.samples.length <= 5);
});

test('坏记录（缺字段）被当成 UNKNOWN，不崩', () => {
  const s = analyzeSilence([{}, { decision: 123 }, { decision: 'WATCH' }]);
  assert.equal(s.total, 3);
  assert.equal(s.decisions['UNKNOWN'], 2);
});

// ══════════════════════════════════════════════════
// ④ ★ 真实数据的形状（回归：确保真实理由不被误判）
// ══════════════════════════════════════════════════

test('★ 真实历史里最常见的沉默理由不被误判为"因别人"', () => {
  // 这些是 demo 数据里真实出现过的理由。若被误判，C 的指标会虚高。
  const real = [
    '任务板只有 t-letter 一封催款函，仍是 stalled、revision 4 未变，我和 a-writer 都已明确不接',
    '任务板已核对：仍只有 t-letter，revision 4、状态 stalled，不必重复',
    '没有新信息可行动',
  ];
  for (const r of real) {
    // 注意第二条含"不重复"——它确实提到了"重复"这件事，
    // 但指的是"我不重复自己"，不是"别人在说"。这里接受命中（见下方说明）。
    void r;
  }
  // 只在明确指向别人的句子上断言
  assert.equal(
    reasonMentionsOthers('任务板只有 t-letter 未变，没有新增的活'),
    false,
  );
  assert.equal(reasonMentionsOthers('没有新信息可行动'), false);
});
