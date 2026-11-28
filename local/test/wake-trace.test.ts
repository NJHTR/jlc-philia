/**
 * 唤醒留痕（`skippedReason`）测试。
 *
 * 依据：运行时 §3.2
 *
 *   > **〔为什么"没说话"也要记〕** 这是唯一能回答"它刚才为什么不出声"的方式。
 *   > 没有这条，调参（体系 §10.6 策略）就没有依据。
 *
 * ── 本轮修的缺口 ─────────────────────────────────
 *
 * 第一版只给 `WATCH` 填 `skippedReason`，`WAIT`（稍后回）留的是 `null`。
 * 但真实会话里 **WAIT 比 WATCH 常见得多**——agent 更倾向于"先不回、等下看"。
 * 只填 WATCH 等于漏掉绝大多数沉默，于是"它为什么不出声"仍然答不出来。
 *
 * 另一件事：只说"我先不回"没有信息量。要说**哪一条**被推迟了。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AgentRuntime, describeDeferredReason } from '../src/runtime.js';
import { WakeQueue, createWakeLog, type WakeLog } from '../src/wake.js';
import type { TurnDecision } from '../src/turn.js';

test('★ WAIT 留痕要说明推迟了哪几条', () => {
  const text = describeDeferredReason([
    { type: 'defer', seq: 47 },
    { type: 'defer', seq: 88 },
  ]);
  assert.match(text, /seq 47、88/);
});

test('单条 defer 也标出来', () => {
  assert.match(describeDeferredReason([{ type: 'defer', seq: 5 }]), /seq 5/);
});

test('没有 defer 时返回空串（不制造噪音）', () => {
  assert.equal(describeDeferredReason([]), '');
  assert.equal(describeDeferredReason([{ type: 'speak', segments: ['好'] }]), '');
});

test('defer 与 speak 混在一起时只提 defer', () => {
  const text = describeDeferredReason([
    { type: 'speak', segments: ['先说一句'] },
    { type: 'defer', seq: 12 },
  ]);
  assert.match(text, /seq 12/);
  assert.ok(!text.includes('先说一句'), '不该把消息内容塞进留痕');
});

// ── 端到端：runtime 真的把 WAIT 写进留痕 ──────────────
//
// 〔为什么必须有这两条〕上面四条只测了纯函数 describeDeferredReason。
// 如果 runtime 里的 WAIT 分支被删掉，纯函数测试**照样全绿**——
// 那就成了「测了一个不被使用的东西」。这两条补上真正的接线。

function makeRuntime(
  decide: () => Promise<TurnDecision> | TurnDecision,
): { runtime: AgentRuntime; log: WakeLog } {
  const log = createWakeLog();
  const queue = new WakeQueue();
  const runtime = new AgentRuntime({
    agentId: 'a-1',
    conversationId: 'c1',
    wakeQueue: queue,
    wakeLog: log,
    windowTokens: 32000,
    collectSegments: () => [
      {
        id: 'identity',
        kind: 'identity',
        retention: { kind: 'Required' },
        text: '你是 a-1',
      },
    ],
    decide,
    drivers: {
      appendMessages: async () => [],
      applyTaskOps: async () => {},
      applyCursorOps: async () => {},
    },
    permissions: () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
  });
  queue.enqueue({
    agentId: 'a-1',
    conversationId: 'c1',
    source: 'MESSAGE',
    seq: 47,
    reason: '会话里有人说了一句',
  });
  return { runtime, log };
}

test('★ runtime：WAIT 决策会写入 skippedReason（含被推迟的 seq）', async () => {
  const { runtime, log } = makeRuntime(() => ({
    reason: '这条先放一放',
    actions: [{ type: 'defer', seq: 47 }],
  }));
  await runtime.step();

  const records = log.list();
  assert.equal(records.length, 1, '必须留下一条痕迹');
  const rec = records[0];
  assert.equal(rec?.decision, 'WAIT');
  assert.ok(rec?.skippedReason !== undefined, 'WAIT 必须有 skippedReason');
  assert.match(rec.skippedReason, /seq 47/, '要说清推迟了哪条');
  assert.match(rec.skippedReason, /这条先放一放/, '要保留模型给的理由');
});

test('★ runtime：WATCH 也留痕（不能只记说话）', async () => {
  const { runtime, log } = makeRuntime(() => ({ reason: '与我无关', actions: [] }));
  await runtime.step();

  const records = log.list();
  assert.equal(records[0]?.decision, 'WATCH');
  assert.equal(records[0]?.skippedReason, '与我无关');
});

test('★ runtime：说话时不写 skippedReason（避免把"说了"标成"没说"）', async () => {
  const { runtime, log } = makeRuntime(() => ({
    reason: '回应它',
    actions: [{ type: 'speak', segments: ['好'] }],
  }));
  await runtime.step();

  const records = log.list();
  assert.equal(records[0]?.decision, 'SPEAK');
  assert.equal(records[0]?.skippedReason, undefined, '说话了就不该有沉默原因');
});
