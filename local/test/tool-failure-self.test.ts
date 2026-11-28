/**
 * 工具失败模式 → 自我认知。
 *
 * ── 为什么需要这个来源 ──────────────────────────────
 *
 * 第 53 轮让 `self/` 有了第一个来源（反复搁置），但那只覆盖"我不接活"。
 * 更常见的自我失误是**工具层面的**：路径写错、参数不对、同一件事试三次。
 *
 * 这些信号**模型抽取看不见** —— 它只读会话文本，看不到 `ExecuteResult.code`。
 *
 * ── 本组盯住五件事 ────────────────────────────────
 *
 * ① 单次失败**不算模式**（信息量太低，写成记忆会让索引噪声化）
 * ② ★ `transient` 不算我的失误（那是环境问题，记下来会过拟合噪声）
 * ③ ★ 参数只留 key 不留 value（参数里可能有路径/内容/密钥）
 * ④ claim 写可观察行为，不写性格（§17 #34）
 * ⑤ 通过 E2 的实际审查（否则就是死代码）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  collectToolFailures,
  findFailurePatterns,
  toolFailureToCandidate,
  FAILURE_PATTERN_THRESHOLD,
  type ToolFailure,
} from '../src/tool-failure-self.js';
import { reviewCandidate } from '../src/memory-extract.js';
import type { ToolLoopStep } from '../src/tool-loop.js';

function step(over: Partial<ToolLoopStep> = {}): ToolLoopStep {
  return {
    step: 1,
    kind: 'tool_calls',
    usage: null,
    error: null,
    ...over,
  };
}

type FailCode = 'not_found' | 'forbidden' | 'transient' | 'invalid' | 'output_invalid' | 'unknown';

function call(name: string, args: string, ok: boolean, code: FailCode | null = null) {
  return {
    call: { id: 'c1', type: 'function' as const, function: { name, arguments: args } },
    result: {
      ok,
      value: ok ? {} : null,
      content: ok ? 'ok' : 'fail',
      code,
      truncated: false,
      durationMs: 1,
    },
  };
}

// ══════════════════════════════════════════════════
// ① 收集
// ══════════════════════════════════════════════════

test('收集：只收失败，成功的跳过', () => {
  const failures = collectToolFailures([
    step({ results: [call('read_file', '{"path":"a"}', true), call('grep', '{"pattern":"x"}', false, 'not_found')] }),
  ]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.name, 'grep');
  assert.equal(failures[0]?.code, 'not_found');
});

test('★ transient 不算我的失误（环境问题，记下来会过拟合噪声）', () => {
  const failures = collectToolFailures([
    step({ results: [call('read_file', '{"path":"a"}', false, 'transient')] }),
  ]);
  assert.deepEqual(failures, []);
});

test('★ 参数只留 key 不留 value（可能含路径/内容/密钥）', () => {
  const failures = collectToolFailures([
    step({ results: [call('read_file', '{"path":"/secret/x","limit":10}', false, 'not_found')] }),
  ]);
  assert.equal(failures[0]?.args, 'path, limit');
  assert.ok(!(failures[0]?.args ?? '').includes('/secret'));
});

test('参数不是合法 JSON 时 args 为空（不崩）', () => {
  const failures = collectToolFailures([
    step({ results: [call('read_file', '这不是 JSON', false, 'invalid')] }),
  ]);
  assert.equal(failures[0]?.args, '');
});

// ══════════════════════════════════════════════════
// ② ★ 阈值：单次不算模式
// ══════════════════════════════════════════════════

test('★ 单次失败不构成模式', () => {
  const failures = collectToolFailures([
    step({ results: [call('read_file', '{"path":"a"}', false, 'not_found')] }),
  ]);
  assert.deepEqual(findFailurePatterns(failures), []);
});

test(`★ ${FAILURE_PATTERN_THRESHOLD} 次同工具同码才构成模式`, () => {
  const failures = collectToolFailures([
    step({ results: [call('read_file', '{"path":"a"}', false, 'not_found'), call('read_file', '{"path":"b"}', false, 'not_found')] }),
  ]);
  const patterns = findFailurePatterns(failures);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0]?.failures.length, 2);
});

test('★ 同一工具不同失败码**分开**计数（是两件不同的事）', () => {
  // 〔为什么〕not_found 是"路径找错"，invalid 是"参数形状错"——
  // 混成一条会产出既不能指导行为也不能被证伪的模糊断言。
  const failures = collectToolFailures([
    step({ results: [
      call('read_file', '{"path":"a"}', false, 'not_found'),
      call('read_file', '{"path":"b"}', false, 'invalid'),
    ] }),
  ]);
  assert.deepEqual(findFailurePatterns(failures), [], '各一次不构成模式');
});

test('跨步骤的失败也能合并计数', () => {
  const failures = collectToolFailures([
    step({ step: 1, results: [call('grep', '{"pattern":"x"}', false, 'invalid')] }),
    step({ step: 2, results: [call('grep', '{"pattern":"y"}', false, 'invalid')] }),
  ]);
  const patterns = findFailurePatterns(failures);
  assert.equal(patterns.length, 1);
  assert.equal(patterns[0]?.failures.length, 2);
});

// ══════════════════════════════════════════════════
// ③ ★ 候选形状
// ══════════════════════════════════════════════════

const pattern = {
  name: 'read_file',
  code: 'not_found',
  failures: [
    { name: 'read_file', code: 'not_found', args: 'path', step: 1 },
    { name: 'read_file', code: 'not_found', args: 'path', step: 2 },
  ] as ToolFailure[],
};

test('★ claim 写可观察行为，不写性格', () => {
  const c = toolFailureToCandidate(pattern);
  assert.match(c.claim, /read_file/);
  assert.match(c.claim, /2 次/);
  assert.match(c.claim, /not_found/);
  for (const w of ['谨慎', '细心', '认真', '笨', '粗心']) {
    assert.ok(!c.claim.includes(w), `不该出现人格词「${w}」`);
  }
});

test('★ falsifiable 给出具体反例', () => {
  const c = toolFailureToCandidate(pattern);
  assert.match(c.falsifiable, /一次就成功/);
});

test('★ 通过 E2 的实际审查（不是自说自话）', () => {
  const r = reviewCandidate(toolFailureToCandidate(pattern), () => true);
  assert.equal(r, null, `不该被拒：${r?.code} ${r?.message}`);
});

test('★ shield 五段填满，且 fix 按失败码给具体建议', () => {
  const c = toolFailureToCandidate(pattern);
  for (const k of ['symptom', 'cause', 'fix', 'verification', 'stopRule'] as const) {
    assert.ok(c.selfShield[k].trim() !== '', `${k} 不能为空`);
  }
  assert.match(c.selfShield.fix, /路径/, 'not_found 的建议该提路径');
});

test('不同失败码给出不同的 fix', () => {
  const mk = (code: FailCode) =>
    toolFailureToCandidate({
      name: 'x',
      code,
      failures: [
        { name: 'x', code, args: '', step: 1 },
        { name: 'x', code, args: '', step: 2 },
      ],
    }).selfShield.fix;
  assert.notEqual(mk('not_found'), mk('invalid'));
  assert.notEqual(mk('invalid'), mk('output_invalid'));
});

test('output_invalid 的 stopRule 指向"上报"而不是"重试"', () => {
  // 〔为什么〕文档 §2.2：输出不合规是工具实现有 bug，重试没有意义。
  const c = toolFailureToCandidate({ name: 'x', code: 'output_invalid', failures: pattern.failures });
  assert.match(c.selfShield.fix, /上报/);
});

test('归类为 self / SELF / SEMANTIC；置信度 ≤0.5', () => {
  const c = toolFailureToCandidate(pattern);
  assert.equal(c.category, 'self');
  assert.equal(c.scope, 'SELF');
  assert.equal(c.layer, 'SEMANTIC');
  assert.ok(c.confidence <= 0.5);
});

test('证据条数等于失败次数', () => {
  const c = toolFailureToCandidate(pattern);
  assert.equal(c.evidence.length, 2);
  assert.equal(c.evidence[0]?.kind, 'wake');
});
