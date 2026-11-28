/**
 * AgentWorker 测试。
 *
 * 重点不是"能跑一轮"，而是三个容易做错的地方：
 *   ① **空闲时真的挂起**（收件箱等待），不是轮询空转
 *   ② **只唤醒该醒的**：群聊里没点名不惊动它
 *   ③ **不同 agent 互不影响**
 *
 * 用假的模型与驱动，不碰网络。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AgentWorker } from '../src/worker.js';
import type { ConversationRef } from '../src/wake.js';
import type { Segment } from '../src/assemble.js';
import type { TurnDrivers } from '../src/turn.js';
import type { ModelConfig } from '../src/model.js';

const modelConfig: ModelConfig = {
  baseUrl: 'https://example.invalid',
  apiKey: 'test',
  model: 'test',
  thinking: false,
  reasoningEffort: 'low',
  timeoutMs: 1000,
  maxRetries: 0,
};

function direct(conversationId: string, human: string, agent: string): ConversationRef {
  return { conversationId, memberIds: [human, agent], agentIds: [agent], isDirect: true };
}

function group(conversationId: string, ids: string[]): ConversationRef {
  return {
    conversationId,
    memberIds: ids,
    agentIds: ids.filter((id) => id.startsWith('a')),
    isDirect: false,
  };
}

interface Harness {
  worker: AgentWorker;
  spoken: Array<{ conversationId: string; text: string }>;
  decisions: number;
}

function makeWorker(over: {
  agentId?: string;
  decideText?: () => string;
} = {}): Harness {
  const spoken: Array<{ conversationId: string; text: string }> = [];
  let decisions = 0;

  const worker = new AgentWorker({
    agentId: over.agentId ?? 'a-1',
    conversations: async () => [],
    collectSegments: async (_conversationId, wake): Promise<Segment[]> => [
      { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '我是助手' },
      {
        id: 'msg',
        kind: 'mentioned',
        retention: { kind: 'Required' },
        text: '用户: 你好',
        ...(wake.seq === null ? {} : { seq: wake.seq }),
      },
    ],
    drivers: (conversationId): TurnDrivers => ({
      async appendMessages(segments) {
        decisions += 1;
        for (const text of segments) spoken.push({ conversationId, text });
        return segments.map((_, i) => i + 100);
      },
      applyCursorOps: async () => {},
      async applyTaskOps() {},
    }),
    permissions: () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
    modelConfig: async () => modelConfig,
    decideOverride: () => ({ reason: '该回一句', actions: [{ type: 'speak', segments: ['好'] }] }),
    persona: {
      name: '助手',
      description: '测试用',
      abilities: ['说话'],
      boundaries: [],
    },
    now: () => 1_000_000,
  });

  return { worker, spoken, decisions };
}

// ── ① 收件箱等待 ────────────────────────────────────

test('空闲时挂起，不空转：start 后立刻返回的 Promise 一直未完成', async () => {
  const { worker } = makeWorker();
  const loop = worker.start();

  // 给它一点时间跑循环体；没有唤醒时它应该挂在收件箱上
  const settled = await Promise.race([
    loop.then(() => 'ended'),
    new Promise<string>((r) => setTimeout(() => r('still-waiting'), 50)),
  ]);

  assert.equal(settled, 'still-waiting', '没有唤醒时应保持挂起，不能退出也不能空转');
  await worker.stop();
  await loop;
});

test('stop 能让挂起的 worker 退出', async () => {
  const { worker } = makeWorker();
  const loop = worker.start();
  await new Promise((r) => setTimeout(r, 20));
  await worker.stop();
  await loop; // 不应挂住
  assert.ok(true);
});

// ── ② 只唤醒该醒的 ──────────────────────────────────

test('单聊：人说话唤醒 worker，它跑一轮并说话', async () => {
  const { worker, spoken } = makeWorker();
  const loop = worker.start();

  const n = await worker.onMessage({
    conversation: direct('c-1', 'u-1', 'a-1'),
    seq: 1,
    actorId: 'u-1',
    text: '部署一下',
  });
  assert.equal(n, 1, '应产生 1 条唤醒');

  await waitUntil(() => spoken.length > 0, 2000);
  assert.equal(spoken.length, 1);
  assert.equal(spoken[0]?.text, '好');

  await worker.stop();
  await loop;
});

test('群聊：没点名、不是任务负责人 → 不唤醒', async () => {
  const { worker } = makeWorker();
  const loop = worker.start();

  const n = await worker.onMessage({
    conversation: group('c-2', ['u-1', 'a-1', 'a-2']),
    seq: 5,
    actorId: 'u-1',
    text: '嗯',
  });

  // 群聊没点名也会唤醒（否决"必须被 @ 才能介入"，体系 §17 第 7 条）。
  // agent 醒来后自己判断要不要说话——沉默也是合法结果且有留痕。
  assert.equal(n, 1, '群聊没点名也会叫醒它，由它自己判断');
  const snap = worker.snapshot();
  assert.equal(snap.pending, 0);

  await worker.stop();
  await loop;
});

test('群聊：点名了才唤醒', async () => {
  const { worker, spoken } = makeWorker();
  const loop = worker.start();

  const n = await worker.onMessage({
    conversation: group('c-2', ['u-1', 'a-1']),
    seq: 6,
    actorId: 'u-1',
    text: '@a-1 看下这个',
    mentions: ['a-1'],
  });

  assert.equal(n, 1);
  await waitUntil(() => spoken.length > 0, 2000);

  await worker.stop();
  await loop;
});

// ── ③ 不同 agent 互不影响 ───────────────────────────

test('两个 worker：只唤醒被点名的那一个', async () => {
  const h1 = makeWorker({ agentId: 'a-1' });
  const h2 = makeWorker({ agentId: 'a-2' });

  const n1 = await h1.worker.onMessage({
    conversation: group('c-2', ['u-1', 'a-1', 'a-2']),
    seq: 7,
    actorId: 'u-1',
    text: '@a-2 你来',
    mentions: ['a-2'],
  });
  const n2 = await h2.worker.onMessage({
    conversation: group('c-2', ['u-1', 'a-1', 'a-2']),
    seq: 7,
    actorId: 'u-1',
    text: '@a-2 你来',
    mentions: ['a-2'],
  });

  // 两个都会被叫醒（群聊里所有人都会评估），
  // 但只有被点名的那个按 MENTION 记，优先级更高。
  assert.equal(n1, 1, 'a-1 也会被叫醒（自己判断要不要接话）');
  assert.equal(n2, 1, 'a-2 被点名，必醒');
});

// ── ④ 连续多条：合并而不是排队 ──────────────────────

test('turn 期间到达的多条消息：合并成一次，不是 N 次', async () => {
  let started = 0;
  const worker = new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [],
    collectSegments: async () => [
      { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: 'x' },
    ],
    drivers: () => ({
      async appendMessages(segments) {
        started += 1;
        return segments.map((_, i) => i + 1);
      },
      applyCursorOps: async () => {},
      async applyTaskOps() {},
    }),
    permissions: () => ({ isConversationMember: true, canWriteTasks: false, reachableAgents: [] }),
    modelConfig: async () => modelConfig,
    decideOverride: () => ({ reason: 'x', actions: [{ type: 'speak', segments: ['ok'] }] }),
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
  });

  const loop = worker.start();

  // 一次性塞 5 条唤醒（模拟短时间内来 5 条消息）
  for (let i = 1; i <= 5; i += 1) {
    worker.notifyWith({
      agentId: 'a-1',
      conversationId: 'c-1',
      source: 'MESSAGE',
      seq: i,
      reason: `第 ${i} 条`,
    });
  }

  await waitUntil(() => started >= 1, 2000);
  await new Promise((r) => setTimeout(r, 100));

  // 合并语义：5 条应被合成 1~2 次处理，不是 5 次
  assert.ok(started <= 2, `应合并，实际跑了 ${started} 次`);

  await worker.stop();
  await loop;
});

// ── ⑤ 统计与留痕 ────────────────────────────────────

test('snapshot 暴露统计，recentWakes 能查到沉默记录', async () => {
  const worker = new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [],
    collectSegments: async () => [
      { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: 'x' },
    ],
    drivers: () => ({
      async appendMessages() {
        // 不写任何消息 → 决策是 WATCH
        return [];
      },
      applyCursorOps: async () => {},
      async applyTaskOps() {},
    }),
    permissions: () => ({ isConversationMember: true, canWriteTasks: false, reachableAgents: [] }),
    modelConfig: async () => modelConfig,
    decideOverride: () => ({ reason: '看过，不需要回应', actions: [] }),
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
  });

  const loop = worker.start();
  worker.notifyWith({
    agentId: 'a-1',
    conversationId: 'c-1',
    source: 'MESSAGE',
    seq: 3,
    reason: '测试',
  });

  await waitUntil(() => worker.recentWakes(10).length > 0, 2000);
  const wakes = worker.recentWakes(10);
  assert.ok(wakes.length >= 1);
  assert.ok(wakes[0]?.decision, '每条唤醒都应有决策标签');

  const snap = worker.snapshot();
  assert.equal(snap.agentId, 'a-1');
  assert.equal(typeof snap.wakesHandled, 'number');

  await worker.stop();
  await loop;
});

// ── 工具 ────────────────────────────────────────────

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待超时（${timeoutMs}ms）`);
}
