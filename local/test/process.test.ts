/**
 * 过程块的分组与摘要测试。
 *
 * **照 DSH 复刻的三件事，逐条钉住：**
 *
 *   ① 工具按**类别**归类（`process-activity.ts` 的 `activity()`）
 *      摘要按类别计数、次数降序，而不是列工具名。
 *
 *   ② 截断按**字素簇**（`Intl.Segmenter`），不是按码元切。
 *      按码元切会切坏 emoji 和组合字符，渲染成乱码方块。
 *
 *   ③ 剥掉模型塞在思维链前面的 `<signature>` 包装
 *      （`reasoning-text.ts`）。不剥的话人看到一串无意义的 base64。
 *
 * 外加：实时详情只取参数里**最关键的一项**（`LIVE_TOOL_DETAIL_KEYS`）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  activityOf,
  activityLabel,
  truncateGraphemes,
  liveDetailOf,
  summarizeProcess,
  summaryLine,
  reasoningText,
  liveReasoningHint,
  retentionOfTool,
} from '../src/process.js';
import { BUDGET_PRIORITY } from '../src/assemble.js';

// ══════════════════════════════════════════════════
// ① 类别归类
// ══════════════════════════════════════════════════

test('归类：文件工具落到读取/搜索/写入/编辑', () => {
  assert.equal(activityOf('read_file'), 'read');
  assert.equal(activityOf('grep'), 'search');
  assert.equal(activityOf('list'), 'search');
  assert.equal(activityOf('glob'), 'search');
  assert.equal(activityOf('write_file'), 'write');
  assert.equal(activityOf('apply_patch'), 'edit');
});

test('归类：命令、联网、子任务、规划各自独立', () => {
  assert.equal(activityOf('bash'), 'commands');
  assert.equal(activityOf('pwsh'), 'commands');
  assert.equal(activityOf('web_search'), 'webSearch');
  assert.equal(activityOf('web_fetch'), 'webFetch');
  assert.equal(activityOf('subagent'), 'subagents');
  assert.equal(activityOf('claim_task'), 'plan');
  assert.equal(activityOf('list_tasks'), 'plan');
  assert.equal(activityOf('ask_user_question'), 'questions');
});

test('★ 归类：未知工具落到 tools，而不是被忽略', () => {
  // 忽略会让摘要少算，人看到的计数与实际不符。
  assert.equal(activityOf('mystery_tool'), 'tools');
  assert.equal(activityLabel('tools'), '工具');
});

// ══════════════════════════════════════════════════
// ② 摘要：按类别计数，次数降序
// ══════════════════════════════════════════════════

test('★ 摘要：按类别计数而不是列工具名，次数降序', () => {
  const summary = summarizeProcess([
    { kind: 'tool', latencyMs: 100, outputTokens: 10, tools: [{ name: 'grep' }] },
    { kind: 'tool', latencyMs: 100, outputTokens: 10, tools: [{ name: 'read_file' }] },
    { kind: 'tool', latencyMs: 100, outputTokens: 10, tools: [{ name: 'grep' }] },
    { kind: 'tool', latencyMs: 100, outputTokens: 10, tools: [{ name: 'list' }] },
    { kind: 'decided', latencyMs: 50, outputTokens: 20 },
  ]);

  // grep + list 都是 search → 3 次；read_file → 1 次
  assert.deepEqual(
    summary.counts.map((c) => `${c.label} ${c.count}`),
    ['搜索 3', '读取 1'],
    '按次数降序，且同类合并',
  );
  assert.equal(summary.steps, 4);
  assert.equal(summary.totalLatencyMs, 450);
});

test('摘要行：带耗时与思考字数', () => {
  const summary = summarizeProcess([
    { kind: 'tool', latencyMs: 3900, outputTokens: 10, tools: [{ name: 'grep' }] },
  ]);
  assert.equal(summaryLine(summary, 320), '搜索 1 · 思考 320 字 · 3.9s');
});

test('摘要行：没有工具时只剩思考与耗时', () => {
  const summary = summarizeProcess([{ kind: 'decided', latencyMs: 900, outputTokens: 10 }]);
  assert.equal(summary.counts.length, 0);
  assert.equal(summaryLine(summary, 120), '思考 120 字 · 900ms');
});

// ══════════════════════════════════════════════════
// ③ 字素截断
// ══════════════════════════════════════════════════

test('★ 截断：不会切坏 emoji（按码元切会留孤立代理）', () => {
  // 用一串单码点 emoji 更容易暴露：每个 emoji 占 2 个码元。
  // 若按码元切到第 N 个，就会正好切在代理对中间，留下孤立高代理。
  const text = '😀😁😂🤣😃😄😅😆😉😊';
  for (const max of [2, 3, 4, 5]) {
    const out = truncateGraphemes(text, max);
    assert.ok(out.truncated);
    // 关键断言：不能出现孤立的代理项（渲染成 �）
    assert.ok(
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out.text),
      `max=${max} 时留了孤立高代理：${JSON.stringify(out.text)}`,
    );
    assert.ok(
      !/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out.text),
      `max=${max} 时留了孤立低代理：${JSON.stringify(out.text)}`,
    );
    // 保留的字素数应等于 max（max-1 个字素 + 省略号）
    assert.equal([...out.text].length, max, `max=${max} 时字素数不对`);
  }
});

test('截断：中文不会被切坏', () => {
  const text = '这是一段很长的思考内容需要被截断到二十个字以内看看效果如何';
  const out = truncateGraphemes(text, 10);
  assert.ok(out.truncated);
  assert.equal([...out.text].length, 10, '保留 9 个字 + 一个省略号');
});

test('截断：短文本原样返回，不标 truncated', () => {
  const out = truncateGraphemes(' 短 文本 ', 100);
  assert.equal(out.truncated, false);
  assert.equal(out.text, '短 文本', '空白归一后返回');
});

test('截断：连续空白归一成一个空格', () => {
  assert.equal(truncateGraphemes('a   \n  b', 100).text, 'a b');
});

// ══════════════════════════════════════════════════
// ④ 实时详情：只取最关键的一项
// ══════════════════════════════════════════════════

test('★ 实时详情：按 key 优先级只取一个值', () => {
  // 有 path 和 limit 时，只显示 path
  assert.equal(liveDetailOf({ path: 'local/src/tools.ts', limit: 30 }), 'local/src/tools.ts');
  // command 优先级高于 path
  assert.equal(liveDetailOf({ command: 'npm test', path: 'x' }), 'npm test');
  // pattern 也要能取到
  assert.equal(liveDetailOf({ pattern: 'FailureCode', path: 'local/src' }), 'FailureCode');
});

test('实时详情：字符串数组用逗号连接', () => {
  assert.equal(liveDetailOf({ queries: ['a', 'b'] }), 'a, b');
});

test('实时详情：没有已知 key 时给空串', () => {
  assert.equal(liveDetailOf({ foo: 'bar' }), '');
  assert.equal(liveDetailOf(null), '');
});

test('实时详情：超过 160 字素要截断', () => {
  const long = 'x'.repeat(300);
  const out = liveDetailOf({ command: long });
  assert.ok(out.length <= 160);
  assert.ok(out.endsWith('…'));
});

// ══════════════════════════════════════════════════
// ⑤ signature 剥离
// ══════════════════════════════════════════════════

test('★ 剥掉 <signature> 包装，只留真正的思考', () => {
  const raw = '<signature>abc123==</signature>\n真正的思考内容';
  assert.equal(reasoningText(raw), '真正的思考内容');
});

test('signature 未闭合时返回空（还没收到正文）', () => {
  assert.equal(reasoningText('<signature>abc'), '');
  assert.equal(reasoningText('<sign'), '');
});

test('没有 signature 时原样返回', () => {
  assert.equal(reasoningText('普通思考'), '普通思考');
});

test('以 < 开头但不是 signature 的原样返回', () => {
  assert.equal(reasoningText('<thinking>内容</thinking>'), '<thinking>内容</thinking>');
});

// ══════════════════════════════════════════════════
// ⑥ 思考的实时提示：取最后一段
// ══════════════════════════════════════════════════

test('★ 实时提示取最后一段（"现在在想什么"在末尾）', () => {
  const text = '第一段：用户问的是 grep。\n\n第二段：我应该先搜索。';
  assert.equal(liveReasoningHint(text), '第二段：我应该先搜索。');
});

test('实时提示去掉 Markdown 强调符', () => {
  assert.equal(liveReasoningHint('**重点**：先读文件'), '重点：先读文件');
});

test('实时提示：空思考给空串', () => {
  assert.equal(liveReasoningHint(''), '');
  assert.equal(liveReasoningHint('\n\n'), '');
});

// ══════════════════════════════════════════════════
// ⑦ Retention 分级（借用 EasyCode 的档词语义）
// ══════════════════════════════════════════════════

test('★ 有副作用的工具是 Required——不折叠', () => {
  // 改文件、认领任务、问人：人不看就不知道发生了什么变化。
  assert.equal(retentionOfTool('apply_patch'), 'Required');
  assert.equal(retentionOfTool('write_file'), 'Required');
  assert.equal(retentionOfTool('claim_task'), 'Required');
  assert.equal(retentionOfTool('decline_task'), 'Required');
  assert.equal(retentionOfTool('complete_task'), 'Required');
  assert.equal(retentionOfTool('ask_user_question'), 'Required');
});

test('读取类工具可折叠（Optional(Tool)）', () => {
  assert.equal(retentionOfTool('read_file'), 'Optional(Tool)');
  assert.equal(retentionOfTool('grep'), 'Optional(Tool)');
  assert.equal(retentionOfTool('list'), 'Optional(Tool)');
});

test('执行命令折叠但归到 Commentary 档（摘要里要标出来）', () => {
  assert.equal(retentionOfTool('bash'), 'Optional(Commentary)');
  assert.equal(retentionOfTool('pwsh'), 'Optional(Commentary)');
  assert.equal(retentionOfTool('run_code'), 'Optional(Commentary)');
});

test('未知工具默认可折叠（不当作 Required）', () => {
  // 〔为什么〕把未知当 Required 会让折叠块越来越长；
  // 而它没有副作用的话，折叠是安全的。
  assert.equal(retentionOfTool('mystery'), 'Optional(Tool)');
});

test('★ 档位是可排序的（EasyCode 的 BudgetPriority 顺序）', () => {
  // 越靠前越先被驱逐/折叠
  assert.deepEqual([...BUDGET_PRIORITY], ['ToolDescription', 'Commentary', 'Tool', 'Image']);
});
