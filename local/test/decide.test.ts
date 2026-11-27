/**
 * 决策层的离线测试。
 *
 * 只测**纯函数**：JSON 解析、提示词构建、决策解析。
 * 真正调模型的部分不在这里——那需要网络和 key，属于集成测试。
 *
 * 重点：
 *   ① 模型输出常有 ```json 围栏或前后解释文字，必须能抠出来
 *   ② 非法输出要抛带原文的错误（便于下一轮让模型自己纠正），不静默降级
 *   ③ 提示词里只写"你是谁、能做什么、边界"，不写行为流程
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseDecision, buildMessages, DecisionFormatError } from '../src/decide.js';
import { assemble, type Segment } from '../src/assemble.js';
import type { WakeRequest } from '../src/wake.js';
import type { ModelConfig } from '../src/model.js';

const modelConfig: ModelConfig = {
  baseUrl: 'https://example.invalid',
  apiKey: 'test',
  model: 'test-model',
  thinking: true,
  reasoningEffort: 'high',
  timeoutMs: 1000,
  maxRetries: 0,
};

function wake(): WakeRequest {
  return {
    agentId: 'a-1',
    conversationId: 'c-1',
    source: 'MESSAGE',
    seq: 5,
    reason: '单聊，对方直接对我说',
  };
}

function contextOf(segments: Segment[]) {
  return assemble({ segments, windowTokens: 8000, contextWatermark: 5 });
}

// ── parseDecision ───────────────────────────────────

test('解析：纯 JSON', () => {
  const d = parseDecision('{"reason":"该回一句","actions":[{"type":"speak","segments":["好"]}]}');
  assert.equal(d.reason, '该回一句');
  assert.equal(d.actions.length, 1);
  assert.equal(d.actions[0]?.type, 'speak');
});

test('解析：```json 围栏', () => {
  const text = ['```json', '{"reason":"x","actions":[]}', '```'].join('\n');
  assert.deepEqual(parseDecision(text).actions, []);
});

test('解析：前后有解释文字，取第一个完整 JSON 对象', () => {
  const text = '我想了想，这是我的决定：\n{"reason":"不接","actions":[]}\n以上。';
  assert.equal(parseDecision(text).reason, '不接');
});

test('解析：解释文字里也有大括号时，优先取围栏内的那个', () => {
  // 这个用例是围栏处理存在的理由：
  // 若只靠"第一个 { 到最后一个 }"，会把示例对象和真实对象粘成一个非法 JSON。
  const fence = '```';
  const text = [
    '格式示例是 {"reason":"...","actions":[]}，',
    '但我的真实输出是：',
    `${fence}json`,
    '{"reason":"真实理由","actions":[]}',
    fence,
  ].join('\n');
  assert.equal(parseDecision(text).reason, '真实理由');
});

test('解析：actions 为空数组是合法的（= 不说话）', () => {
  const d = parseDecision('{"reason":"不需要回应","actions":[]}');
  assert.deepEqual(d.actions, []);
});

test('解析：缺少 actions 抛错，且错误里带原始文本', () => {
  assert.throws(
    () => parseDecision('{"reason":"x"}'),
    (e: unknown) => e instanceof DecisionFormatError && /actions/.test(e.message),
  );
});

test('解析：完全没有 JSON 抛错', () => {
  assert.throws(() => parseDecision('我觉得应该回一句'), DecisionFormatError);
});

test('解析：JSON 语法错误抛错并说明原因', () => {
  assert.throws(
    () => parseDecision('{"reason":"x","actions":[}'),
    (e: unknown) => e instanceof DecisionFormatError && /JSON 解析失败/.test(e.message),
  );
});

test('解析：JSON 是数组不是对象 → 抛错', () => {
  assert.throws(() => parseDecision('[1,2,3]'), DecisionFormatError);
});

test('解析：reason 缺失时给空串（不抛错，形状校验不管它）', () => {
  const d = parseDecision('{"actions":[]}');
  assert.equal(d.reason, '');
});

// ── 形状校验由 turn 负责 ────────────────────────────

test('解析出的动作交给 validateShape：非法动作类型会被拦', async () => {
  const { validateShape } = await import('../src/turn.js');
  const d = parseDecision('{"reason":"x","actions":[{"type":"explode"}]}');
  const issues = validateShape(d);
  assert.equal(issues[0]?.code, 'UNKNOWN_ACTION');
});

test('解析出的动作交给 validateShape：speak 空段会被拦', async () => {
  const { validateShape } = await import('../src/turn.js');
  const d = parseDecision('{"reason":"x","actions":[{"type":"speak","segments":[]}]}');
  assert.ok(validateShape(d).some((i) => i.code === 'MISSING_FIELD'));
});

// ── buildMessages ───────────────────────────────────

test('提示词：system 里有身份、能力、边界、动作清单', () => {
  const ctx = contextOf([
    { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: '你是助手' },
  ]);
  const msgs = buildMessages(ctx, wake(), {
    modelConfig,
    persona: {
      name: '合同助手',
      description: '擅长合同条款',
      abilities: ['读消息', '说话'],
      boundaries: ['不能替人签字'],
    },
  });

  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]?.role, 'system');
  const sys = msgs[0]?.content ?? '';
  assert.match(sys, /合同助手/);
  assert.match(sys, /读消息/);
  assert.match(sys, /不能替人签字/);
  assert.match(sys, /"speak"/);
  assert.match(sys, /actions 为空数组/);
});

test('提示词：user 里含唤醒原因与装配内容', () => {
  const ctx = contextOf([
    { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: '你是助手' },
    {
      id: 'm',
      kind: 'mentioned',
      retention: { kind: 'Required' },
      text: 'u-1: 部署一下',
      seq: 5,
    },
  ]);
  const msgs = buildMessages(ctx, wake(), {
    modelConfig,
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
  });

  const user = msgs[1]?.content ?? '';
  assert.match(user, /唤醒原因：单聊/);
  assert.match(user, /部署一下/);
  assert.match(user, /点名我的消息/);
});

test('提示词：上一轮错误会进 system，让模型自己纠正', () => {
  const ctx = contextOf([
    { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: 'x' },
  ]);
  const msgs = buildMessages(ctx, wake(), {
    modelConfig,
    persona: { name: 'a', description: 'x', abilities: [], boundaries: [] },
    previousError: 'JSON 解析失败',
  });
  assert.match(msgs[0]?.content ?? '', /上一轮你输出的内容不合规/);
  assert.match(msgs[0]?.content ?? '', /JSON 解析失败/);
});

test('提示词：不含"先说 A 再说 B"这类流程规则（行为靠架构，不靠提示词）', () => {
  const ctx = contextOf([
    { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: 'x' },
  ]);
  const sys = buildMessages(ctx, wake(), {
    modelConfig,
    persona: {
      name: 'a',
      description: 'x',
      abilities: ['说话'],
      boundaries: ['不能改别人工作区'],
    },
  })[0]?.content ?? '';

  // 这些是典型的"易碎提示词"，不该出现
  for (const banned of ['你必须先', '每次都要', '务必先', '第一步', '不要说太多']) {
    assert.ok(!sys.includes(banned), `system 里不该出现流程约束：${banned}`);
  }
});
