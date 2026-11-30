/**
 * Agent 活动轨迹的对外视图测试。
 *
 * **全部依据文档，不是我想测什么就测什么：**
 *
 *   范式 §2.1 三层展示：
 *     L1 任务摘要     做完没有、用了多久
 *     L2 步骤时间线   做了什么、成功失败
 *     L3 单步证据     输入输出摘要、来源
 *
 *   范式 §7 反模式 #10 + §2.1「不展示」：
 *     "不展示：原始 CoT、系统提示词、密钥"
 *     "CoT 不是真实推理过程（会被当证据误用）…他要的是「依据」和「证据」"
 *
 *   运行时 §8.1：turn / step / wake 三层
 *   运行时 §8.2："它为什么没回我"必须能立刻回答
 *
 * 所以核心断言是两类：
 *   ① **该有的有**：步骤、工具名、参数摘要、结果摘要、错误码、沉默原因
 *   ② **不该有的没有**：reasoning、reasoningTokens、prompt、完整文件内容
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  digestToolResult,
  digestArgs,
  toStepView,
  toActivityView,
  toWakeViews,
  type TraceStepView,
} from '../src/agent-activity.js';
import type { ToolLoopStep } from '../src/tool-loop.js';
import type { ExecuteResult } from '../src/tools.js';
import type { WorkerStats } from '../src/worker.js';

// ── 构造桩 ──────────────────────────────────────────

function usage(over: Partial<{ promptTokens: number; completionTokens: number; reasoningTokens: number; latencyMs: number }> = {}) {
  return {
    promptTokens: over.promptTokens ?? 100,
    completionTokens: over.completionTokens ?? 20,
    reasoningTokens: over.reasoningTokens ?? 77, // ★ 故意给一个显眼的数
    cacheHitTokens: 0,
    cacheMissTokens: 100,
    latencyMs: over.latencyMs ?? 500,
  };
}

function result(over: Partial<ExecuteResult> = {}): ExecuteResult {
  return {
    ok: true,
    value: { path: 'a.ts', offset: 1, lines: ['x', 'y', 'z'], totalLines: 100, hasMore: true },
    content: '{"path":"a.ts",...}',
    code: null,
    truncated: false,
    durationMs: 12,
    ...over,
  };
}

function step(over: Partial<ToolLoopStep> = {}): ToolLoopStep {
  return {
    step: 1,
    kind: 'tool_calls',
    usage: usage(),
    error: null,
    ...over,
  };
}

function stats(over: Partial<WorkerStats> = {}): WorkerStats {
  return {
    wakesHandled: 3,
    messagesSpoken: 5,
    decisionFailures: 0,
    contextFailures: 0,
    lastError: null,
    lastToolCallCount: 2,
    busy: false,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ★ ① CoT 绝不进对外结构
// ══════════════════════════════════════════════════

test('★ 反模式 #10：步骤视图里没有 reasoning / reasoningTokens', () => {
  const view = toStepView(step());
  const json = JSON.stringify(view);

  for (const banned of ['reasoning', 'reasoningTokens', 'reasoningContent', 'CoT', 'thinking']) {
    assert.ok(!json.includes(banned), `对外视图里不该出现 ${banned}`);
  }
});

test('★ 只透出输出 token，不透出思考 token', () => {
  const view = toStepView(step({ usage: usage({ completionTokens: 42, reasoningTokens: 999 }) }));
  assert.equal(view.outputTokens, 42, '只该有输出 token');
  const json = JSON.stringify(view);
  assert.ok(!json.includes('999'), '思考 token 数不该出现');
});

test('★ 活动视图也没有 reasoning', () => {
  const steps = [
    step({ step: 1, usage: usage({ reasoningTokens: 888 }) }),
    step({ step: 2, kind: 'actions', usage: usage({ reasoningTokens: 777 }) }),
  ];
  const json = JSON.stringify(toActivityView('a-1', steps, stats()));
  assert.ok(!json.includes('888'));
  assert.ok(!json.includes('777'));
  assert.ok(!json.includes('reasoning'));
});

test('★ 不展示系统提示词 / 密钥', () => {
  const json = JSON.stringify(
    toActivityView('a-1', [step({ step: 1, results: [{ call: { id: 'c', type: 'function', function: { name: 'read_file', arguments: '{}' } }, result: result() }] })], stats()),
  );
  for (const banned of ['systemPrompt', 'persona', 'apiKey', 'sk-']) {
    assert.ok(!json.includes(banned), `不该出现 ${banned}`);
  }
});

// ══════════════════════════════════════════════════
// L3 证据：摘要而不是全文
// ══════════════════════════════════════════════════

test('★ read_file 的结果摘要给行范围，不给内容', () => {
  const digest = digestToolResult('read_file', {
    path: 'local/src/tools.ts',
    offset: 1,
    lines: Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行内容`),
    totalLines: 495,
    hasMore: true,
  }, 'x'.repeat(5000));

  assert.equal(digest, 'local/src/tools.ts 第 1-30 行 / 共 495 行');
  assert.ok(!digest.includes('第 1 行内容'), '不该包含文件内容');
});

test('★ grep 的结果摘要给命中数，不给命中行', () => {
  const digest = digestToolResult('grep', {
    pattern: 'TODO',
    matches: [
      { path: 'a.ts', line: 3, text: 'TODO: x' },
      { path: 'b.ts', line: 9, text: 'TODO: y' },
    ],
    truncated: false,
    scannedFiles: 17,
  }, '...');

  assert.equal(digest, '2 条命中，涉及 2 个文件，扫了 17 个文件');
});

test('grep 截断时摘要要标出来', () => {
  const digest = digestToolResult('grep', {
    pattern: 'x', matches: [], truncated: true, scannedFiles: 3,
  }, '');
  assert.match(digest, /已截断/);
});

test('★ list 的结果摘要给条目数，不给文件名列表', () => {
  const digest = digestToolResult('list', {
    path: '.',
    entries: [
      { name: 'src', kind: 'dir', size: null },
      { name: 'a.ts', kind: 'file', size: 10 },
      { name: 'b.ts', kind: 'file', size: 20 },
    ],
    truncated: false,
  }, '...');

  assert.equal(digest, '3 个条目（1 目录 / 2 文件）');
});

test('未知形状只给长度，不 dump 内容', () => {
  const digest = digestToolResult('mystery', { foo: 'bar' }, 'x'.repeat(123));
  assert.equal(digest, 'mystery 返回 123 字符');
});

// ══════════════════════════════════════════════════
// 参数摘要
// ══════════════════════════════════════════════════

test('参数摘要只留标量，长值截断', () => {
  const d = digestArgs({ path: 'a.ts', limit: 30, nested: { a: 1 }, long: 'x'.repeat(200) });
  assert.match(d, /path=a\.ts/);
  assert.match(d, /limit=30/);
  assert.ok(d.length < 200, '不该把长值全塞进来');
});

test('无参数时给占位而不是空串', () => {
  assert.equal(digestArgs({}), '（无参数）');
});

// ══════════════════════════════════════════════════
// L2：步骤时间线
// ══════════════════════════════════════════════════

test('L2：工具步骤带名字、参数摘要、结果摘要、耗时', () => {
  const view = toStepView(step({
    step: 2,
    results: [{
      call: { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts","limit":30}' } },
      result: result(),
    }],
  }));

  assert.equal(view.step, 2);
  assert.equal(view.kind, 'tool');
  assert.equal(view.tools?.length, 1);
  const tool = view.tools?.[0];
  assert.equal(tool?.name, 'read_file');
  assert.match(tool?.args ?? '', /path=a\.ts/);
  assert.equal(tool?.ok, true);
  assert.equal(tool?.digest, 'a.ts 第 1-3 行 / 共 100 行');
  assert.equal(tool?.durationMs, 12);
});

test('验收 28：错误码可区分（失败的工具有结构化错误码）', () => {
  const view = toStepView(step({
    results: [{
      call: { id: 'c', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } },
      result: result({ ok: false, value: null, code: 'forbidden', content: 'forbidden: 没有工作区授权' }),
    }],
  }));

  assert.equal(view.tools?.[0]?.ok, false);
  assert.equal(view.tools?.[0]?.code, 'forbidden');
});

test('L2：output_invalid 与 invalid 能区分（第 18 轮修的那个 bug）', () => {
  const mk = (code: string) => toStepView(step({
    results: [{
      call: { id: 'c', type: 'function', function: { name: 'read_file', arguments: '{}' } },
      result: result({ ok: false, value: null, code: code as ExecuteResult['code'], content: code }),
    }],
  })).tools?.[0]?.code;

  assert.equal(mk('invalid'), 'invalid');
  assert.equal(mk('output_invalid'), 'output_invalid');
  assert.notEqual(mk('invalid'), mk('output_invalid'));
});

test('L2：参数不是合法 JSON 时原样显示（那本身就是证据）', () => {
  const view = toStepView(step({
    results: [{
      call: { id: 'c', type: 'function', function: { name: 'read_file', arguments: '{not json' } },
      result: result({ ok: false, value: null, code: 'invalid', content: 'invalid: 参数不是合法 JSON' }),
    }],
  }));
  assert.ok((view.tools?.[0]?.args ?? '').includes('{not json'));
});

test('L2：decided 步骤没有 tools', () => {
  const view = toStepView(step({ kind: 'actions' }));
  assert.equal(view.kind, 'decided');
  assert.equal(view.tools, undefined);
});

test('L2：invalid 步骤带错误原因', () => {
  const view = toStepView(step({ kind: 'invalid', usage: null, error: 'JSON 解析失败' }));
  assert.equal(view.kind, 'invalid');
  assert.equal(view.error, 'JSON 解析失败');
  assert.equal(view.outputTokens, 0);
});

// ══════════════════════════════════════════════════
// L1：任务摘要
// ══════════════════════════════════════════════════

test('L1：汇总耗时、工具次数、输出 token', () => {
  const steps = [
    step({ step: 1, usage: usage({ latencyMs: 500, completionTokens: 20 }), results: [
      { call: { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }, result: result() },
      { call: { id: 'c2', type: 'function', function: { name: 'grep', arguments: '{}' } }, result: result() },
    ] }),
    step({ step: 2, kind: 'actions', usage: usage({ latencyMs: 300, completionTokens: 50 }) }),
  ];

  const a = toActivityView('a-1', steps, stats());
  assert.equal(a.totalLatencyMs, 800);
  assert.equal(a.toolCallCount, 2);
  assert.equal(a.outputTokens, 70);
  assert.equal(a.steps.length, 2);
});

test('L1：busy 与 lastError 透出', () => {
  const a = toActivityView('a-1', [], stats({ busy: true, lastError: '模型超时' }));
  assert.equal(a.busy, true);
  assert.equal(a.lastError, '模型超时');
});

test('L1：统计不含工具名以外的敏感信息', () => {
  const a = toActivityView('a-1', [], stats());
  assert.deepEqual(Object.keys(a.stats).sort(), [
    'contextFailures', 'decisionFailures', 'messagesSpoken', 'wakesHandled',
  ]);
});

// ══════════════════════════════════════════════════
// wake 层：为什么没回我
// ══════════════════════════════════════════════════

test('★ 运行时 §8.2：沉默的原因必须能读出来', () => {
  const views = toWakeViews([{
    at: '2026-01-01T00:00:00Z',
    source: 'MESSAGE',
    seq: 5,
    reason: '别人在对话',
    decision: 'WATCH',
    skippedReason: '与我无关',
  }]);

  assert.equal(views[0]?.decision, 'WATCH');
  assert.equal(views[0]?.skippedReason, '与我无关');
});

test('wake 视图保留 source / seq / reason', () => {
  const views = toWakeViews([{
    at: 't', source: 'MENTION', seq: 9, reason: '被点名', decision: 'SPEAK',
  }]);
  assert.equal(views[0]?.source, 'MENTION');
  assert.equal(views[0]?.seq, 9);
  assert.equal(views[0]?.reason, '被点名');
});

test('wake 视图：没有 skippedReason 时字段不出现（而不是 null）', () => {
  const views = toWakeViews([{ at: 't', source: 'MESSAGE', seq: 1, reason: 'x', decision: 'SPEAK' }]);
  assert.ok(!('skippedReason' in (views[0] ?? {})));
});

// ══════════════════════════════════════════════════
// 端到端：一串真实形态的步骤
// ══════════════════════════════════════════════════

test('端到端：读文件 → grep → 说话，轨迹可读且无 CoT', () => {
  const steps: ToolLoopStep[] = [
    step({ step: 1, usage: usage({ latencyMs: 1200, completionTokens: 30, reasoningTokens: 400 }), results: [{
      call: { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"local/src/tools.ts","limit":30}' } },
      result: result({ value: { path: 'local/src/tools.ts', offset: 1, lines: new Array(30).fill('x'), totalLines: 495, hasMore: true } }),
    }] }),
    step({ step: 2, usage: usage({ latencyMs: 800, completionTokens: 25, reasoningTokens: 300 }), results: [{
      call: { id: 'c2', type: 'function', function: { name: 'grep', arguments: '{"pattern":"FailureCode"}' } },
      result: result({ value: { pattern: 'FailureCode', matches: [{ path: 'a', line: 1, text: 'x' }], truncated: false, scannedFiles: 5 } }),
    }] }),
    step({ step: 3, kind: 'actions', usage: usage({ latencyMs: 600, completionTokens: 200, reasoningTokens: 500 }) }),
  ];

  const a = toActivityView('a-1', steps, stats());
  assert.equal(a.steps.length, 3);
  assert.equal(a.toolCallCount, 2);
  assert.equal(a.totalLatencyMs, 2600);
  assert.equal(a.outputTokens, 255);

  const json = JSON.stringify(a);
  assert.ok(!json.includes('reasoning'), '不含 CoT');
  assert.ok(!json.includes('400'), '不含思考 token 数');
  assert.ok(!json.includes('500'), '不含思考 token 数');
  assert.match(a.steps[0]?.tools?.[0]?.digest ?? '', /第 1-30 行 \/ 共 495 行/);
});

test('视图是纯数据：不改原步骤对象', () => {
  const original = step({ step: 1, results: [{
    call: { id: 'c', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } },
    result: result(),
  }] });
  const before = JSON.stringify(original);
  toStepView(original);
  assert.equal(JSON.stringify(original), before, '不应修改输入');
});

void (null as unknown as TraceStepView);

// ── 缓存统计（DeepSeek 上下文硬盘缓存） ──────────────

test('★ L1 汇总缓存命中：能看出这一轮省了多少', () => {
  const steps = [
    step({ step: 1, usage: { ...usage({ latencyMs: 100 }), cacheHitTokens: 900, cacheMissTokens: 100 } }),
    step({ step: 2, kind: 'actions', usage: { ...usage({ latencyMs: 200 }), cacheHitTokens: 100, cacheMissTokens: 0 } }),
  ];

  const a = toActivityView('a-1', steps, stats());
  assert.equal(a.cacheHitTokens, 1000);
  assert.equal(a.cacheMissTokens, 100);
  assert.equal(a.cacheHitRatio, 1000 / 1100);
});

test('没有输入 token 时命中率是 0（不是 NaN）', () => {
  const a = toActivityView('a-1', [], stats());
  assert.equal(a.cacheHitTokens, 0);
  assert.equal(a.cacheHitRatio, 0);
  assert.ok(Number.isFinite(a.cacheHitRatio));
});

test('★ 缓存命中是成本信息，不是思维内容——该透出去', () => {
  // 对比：reasoningTokens 刻意不透（范式 §2.1「不展示原始 CoT」），
  // 但缓存命中影响成本、也能暴露"前缀被破坏"，所以必须给。
  const view = toStepView(step({ usage: { ...usage(), cacheHitTokens: 500 } }));
  assert.equal(view.cacheHitTokens, 500);
  assert.ok(!JSON.stringify(view).includes('reasoning'));
});
