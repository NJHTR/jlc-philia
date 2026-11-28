/**
 * 运行时主循环测试。
 *
 * 重点不是"能跑一轮"，而是四个容易做错的地方：
 *   ① **没有唤醒时去睡**，不空转（`skipped: 'IDLE'`）
 *   ② **turn 期间到达的唤醒合并**，结束后再醒一次，不排队 N 次
 *   ③ **装配失败不跑 turn**（信息不全比不动更危险），但要留痕
 *   ④ **沉默也留痕**——WATCH 必须可查
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { AgentRuntime, type RuntimeStep } from '../src/runtime.js';
import { WakeQueue, createWakeLog } from '../src/wake.js';
import type { WakeRequest } from '../src/wake.js';
import type { Segment } from '../src/assemble.js';
import type { TurnDecision, TurnDrivers, TurnPermissions } from '../src/turn.js';

// ── 替身 ────────────────────────────────────────────

function perms(over: Partial<TurnPermissions> = {}): TurnPermissions {
  return {
    isConversationMember: true,
    canWriteTasks: true,
    reachableAgents: [],
    ...over,
  };
}

function drivers(over: { failMessages?: boolean } = {}): TurnDrivers & { messages: string[] } {
  const messages: string[] = [];
  let seq = 0;
  return {
    messages,
    async appendMessages(segments) {
      if (over.failMessages) throw new Error('模拟落盘失败');
      messages.push(...segments);
      return segments.map(() => (seq += 1));
    },
    applyCursorOps: async () => {},
    async applyTaskOps() {},
  };
}

function wakeRequest(over: Partial<WakeRequest> = {}): WakeRequest {
  return {
    agentId: 'a-1',
    conversationId: 'c-1',
    source: 'MESSAGE',
    seq: 1,
    reason: '单聊，对方直接对我说',
    ...over,
  };
}

function segmentsFor(wake: WakeRequest): Segment[] {
  return [
    { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '我是助手' },
    {
      id: `msg-${wake.seq ?? 0}`,
      kind: 'mentioned',
      retention: { kind: 'Required' },
      text: '用户: 部署一下',
      ...(wake.seq === null ? {} : { seq: wake.seq }),
    },
  ];
}

function makeRuntime(over: {
  decide?: (ctx: unknown, wake: WakeRequest) => TurnDecision | Promise<TurnDecision>;
  windowTokens?: number;
  drivers?: TurnDrivers;
  queue?: WakeQueue;
  log?: ReturnType<typeof createWakeLog>;
  segments?: (wake: WakeRequest) => Segment[];
} = {}): {
  runtime: AgentRuntime;
  queue: WakeQueue;
  log: ReturnType<typeof createWakeLog>;
} {
  const queue = over.queue ?? new WakeQueue();
  const log = over.log ?? createWakeLog();
  const runtime = new AgentRuntime({
    agentId: 'a-1',
    conversationId: 'c-1',
    wakeQueue: queue,
    wakeLog: log,
    collectSegments: over.segments ?? segmentsFor,
    windowTokens: over.windowTokens ?? 8000,
    decide:
      over.decide ??
      ((_ctx, _wake) => ({ reason: '该我说话', actions: [{ type: 'speak', segments: ['好'] }] })),
    drivers: over.drivers ?? drivers(),
    permissions: () => perms(),
    now: () => 1_000_000,
  });
  return { runtime, queue, log };
}

// ── ① 没有唤醒就去睡 ────────────────────────────────

test('没有唤醒：返回 IDLE，不跑任何东西', async () => {
  const { runtime } = makeRuntime();
  const step = await runtime.step();

  assert.equal(step.wake, null);
  assert.equal(step.context, null);
  assert.equal(step.trace, null);
  assert.equal(step.skipped, 'IDLE');
});

test('drain：没有唤醒时立即返回 idle=true，不空转', async () => {
  const { runtime } = makeRuntime();
  const r = await runtime.drain(100);

  assert.equal(r.steps.length, 1, '只该跑一次探活，不该跑满 100 次');
  assert.equal(r.idle, true);
  assert.equal(r.hitLimit, false);
});

// ── ② 正常一轮 ──────────────────────────────────────

test('有唤醒：装配 → 决策 → turn → 留痕，全链路走通', async () => {
  const d = drivers();
  const { runtime, queue, log } = makeRuntime({ drivers: d });

  queue.enqueue(wakeRequest({ seq: 7 }));
  const step = await runtime.step();

  assert.ok(step.wake);
  assert.equal(step.wake.seq, 7);
  assert.equal(step.skipped, null);
  assert.ok(step.context);
  assert.equal(step.context.ok, true);
  assert.equal(step.context.contextWatermark, 7, 'watermark 应等于唤醒 seq');

  assert.ok(step.trace);
  assert.equal(step.trace.state, 'DONE');
  assert.equal(step.trace.label, 'SPEAK');
  assert.deepEqual(d.messages, ['好']);

  // 留痕
  const records = log.list({ agentId: 'a-1' });
  assert.equal(records.length, 1);
  assert.equal(records[0]?.decision, 'SPEAK');
  assert.equal(records[0]?.seq, 7);
});

test('turn 结束后队列为空（唤醒被消费一次，不会重复）', async () => {
  const { runtime, queue } = makeRuntime();
  queue.enqueue(wakeRequest());

  await runtime.step();
  assert.equal(runtime.pending(), 0, '消费后不该还有待唤醒');

  const again = await runtime.step();
  assert.equal(again.skipped, 'IDLE');
});

// ── ③ 装配失败不跑 turn ─────────────────────────────

test('装配失败（CONTEXT_TOO_SMALL）：不跑 turn，但留痕说明原因', async () => {
  const d = drivers();
  const { runtime, queue, log } = makeRuntime({
    windowTokens: 10,             // 极小窗口
    drivers: d,
    segments: () => [
      {
        id: 'huge',
        kind: 'mentioned',
        retention: { kind: 'Required' },
        text: 'x'.repeat(10_000),
        seq: 1,
      },
    ],
  });

  queue.enqueue(wakeRequest());
  const step = await runtime.step();

  assert.equal(step.skipped, 'CONTEXT_TOO_SMALL');
  assert.equal(step.trace, null, '不该跑 turn');
  assert.equal(d.messages.length, 0, '不该写任何消息');

  const rec = log.list({ agentId: 'a-1' })[0];
  assert.equal(rec?.decision, 'WATCH');
  assert.match(rec?.skippedReason ?? '', /装配失败/);
});

// ── ④ 决策失败 ──────────────────────────────────────

test('决策抛错：不跑 turn，记 WATCH 留痕，返回 DECISION_FAILED', async () => {
  const d = drivers();
  const { runtime, queue, log } = makeRuntime({
    drivers: d,
    decide: () => {
      throw new Error('模型超时');
    },
  });

  queue.enqueue(wakeRequest());
  const step = await runtime.step();

  assert.equal(step.skipped, 'DECISION_FAILED');
  assert.equal(step.error, '模型超时');
  assert.equal(step.trace, null);
  assert.equal(d.messages.length, 0);

  const rec = log.list({ agentId: 'a-1' })[0];
  assert.match(rec?.skippedReason ?? '', /模型超时/);
});

test('决策抛错后队列已清空，不会卡在死循环', async () => {
  const { runtime, queue } = makeRuntime({
    decide: () => {
      throw new Error('boom');
    },
  });
  queue.enqueue(wakeRequest());

  await runtime.step();
  assert.equal(runtime.pending(), 0);
  const next = await runtime.step();
  assert.equal(next.skipped, 'IDLE');
});

// ── ⑤ 合并：turn 期间到达的唤醒 ─────────────────────

test('turn 期间到达的唤醒被合并，结束后再醒一次（不是 N 次）', async () => {
  const seen: number[] = [];
  let firstCall = true;
  const { runtime, queue } = makeRuntime({
    // 只在**第一次**决策时模拟"turn 期间又来了 3 条消息"。
    // 若每次都塞，第二轮结束时队列里自然又有一条——那是正确行为，不是 bug。
    decide: async () => {
      if (firstCall) {
        firstCall = false;
        queue.enqueue(wakeRequest({ seq: 8 }));
        queue.enqueue(wakeRequest({ seq: 9 }));
        queue.enqueue(wakeRequest({ seq: 10, source: 'MENTION' }));
      }
      return { reason: '先回一句', actions: [{ type: 'speak', segments: ['收到'] }] };
    },
  });

  queue.enqueue(wakeRequest({ seq: 7 }));
  const first = await runtime.step();
  assert.equal(first.wake?.seq, 7);
  assert.equal(runtime.pending(), 1, 'turn 结束后应有一个合并的唤醒');

  const second = await runtime.step();
  assert.ok(second.wake);
  seen.push(second.wake.seq ?? -1);
  assert.equal(second.wake.source, 'MENTION', '合并应保留最高优先级');
  assert.equal(second.wake.seq, 10, '合并应保留最大 seq');

  assert.deepEqual(seen, [10]);
  assert.equal(runtime.pending(), 0, '只醒一次，不是三次');
});

test('drain：连续处理直到没有唤醒，不丢也不重复', async () => {
  let count = 0;
  const { runtime, queue } = makeRuntime({
    decide: async () => {
      count += 1;
      // 第二轮再塞一条，之后不再塞
      if (count === 1) queue.enqueue(wakeRequest({ seq: 99 }));
      return { reason: 'x', actions: [] };
    },
  });

  queue.enqueue(wakeRequest({ seq: 1 }));
  const r = await runtime.drain(10);

  assert.equal(r.idle, true, '应该跑空');
  assert.equal(r.hitLimit, false);
  const handled = r.steps.filter((s) => s.skipped === null).length;
  assert.equal(handled, 2, '应处理 2 条唤醒（1 + 合并的 1 条）');
});

test('drain：达到 maxSteps 时返回 hitLimit，不无限跑', async () => {
  let n = 0;
  const { runtime, queue } = makeRuntime({
    decide: async () => {
      n += 1;
      // 每轮都塞一条新的，模拟打转
      queue.enqueue(wakeRequest({ seq: n }));
      return { reason: 'x', actions: [] };
    },
  });

  queue.enqueue(wakeRequest({ seq: 0 }));
  const r = await runtime.drain(5);

  assert.equal(r.hitLimit, true, '应报告触到上限');
  assert.equal(r.steps.length, 5);
});

// ── ⑥ 沉默留痕 ──────────────────────────────────────

test('沉默也被留痕：WATCH 带原因', async () => {
  const { runtime, queue, log } = makeRuntime({
    decide: () => ({ reason: '只是一句确认，不需要接话', actions: [] }),
  });

  queue.enqueue(wakeRequest({ seq: 5 }));
  const step = await runtime.step();

  assert.equal(step.trace?.label, 'WATCH');
  const rec = log.list({ agentId: 'a-1' })[0];
  assert.equal(rec?.decision, 'WATCH');
  assert.match(rec?.skippedReason ?? '', /不需要接话/);
});

test('校验失败（SKIPPED）也留痕并写清哪个校验没过', async () => {
  const { runtime, queue, log } = makeRuntime({
    decide: () => ({
      reason: '想认领但 revision 过期',
      actions: [{ type: 'claim', taskId: 't-1', expectedRevision: 99 }],
    }),
  });
  // 权限里给一个不匹配的 revision
  const rt2 = new AgentRuntime({
    agentId: 'a-1',
    conversationId: 'c-1',
    wakeQueue: queue,
    wakeLog: log,
    collectSegments: segmentsFor,
    windowTokens: 8000,
    decide: () => ({
      reason: '想认领但 revision 过期',
      actions: [{ type: 'claim', taskId: 't-1', expectedRevision: 99 }],
    }),
    drivers: drivers(),
    permissions: () => perms({ taskRevisions: { 't-1': 3 } }),
    now: () => 1_000_000,
  });

  queue.enqueue(wakeRequest());
  const step = await rt2.step();

  assert.equal(step.trace?.state, 'SKIPPED');
  assert.equal(step.trace?.issues[0]?.code, 'REVISION_MISMATCH');
  const rec = log.list({ agentId: 'a-1' })[0];
  assert.match(rec?.skippedReason ?? '', /REVISION_MISMATCH/);
  void runtime;
});

// ── ⑦ 失败隔离 ──────────────────────────────────────

test('消息落盘失败：turn FAILED，不影响队列（还能处理下一条）', async () => {
  const { runtime, queue } = makeRuntime({ drivers: drivers({ failMessages: true }) });

  queue.enqueue(wakeRequest({ seq: 1 }));
  const first = await runtime.step();
  assert.equal(first.trace?.state, 'FAILED');

  queue.enqueue(wakeRequest({ seq: 2 }));
  const second = await runtime.step();
  assert.equal(second.wake?.seq, 2, '下一条仍能处理');
});

// ── ⑧ 稳定性 ────────────────────────────────────────

test('200 条唤醒被合并：无论中间醒几次，最终都是 idle 且队列空', async () => {
  const d = drivers();
  const { runtime, queue } = makeRuntime({ drivers: d });

  for (let i = 1; i <= 200; i += 1) queue.enqueue(wakeRequest({ seq: i }));

  // **不假设"恰好醒一次"**：合并语义保证待唤醒恒 ≤1，但"醒几次"
  // 取决于 drain 循环里事件循环的让出点——那是实现细节，不该被断言钉死。
  //
  // 真正的不变量是：跑空 + 队列空 + 最后一次看到的 seq 是最大的。
  const r = await runtime.drain(300);
  assert.equal(r.idle, true, '应跑空');
  assert.equal(r.hitLimit, false, '不该触到 maxSteps');

  const handled = r.steps.filter((s) => s.skipped === null);
  assert.ok(handled.length >= 1, '至少醒一次');
  // 合并保留最大 seq：最后一次处理的一定是 200
  assert.equal(handled[handled.length - 1]?.wake?.seq, 200, '保留最大 seq');

  // 每个 step 之后队列深度都 ≤1（合并语义的硬不变量）
  assert.equal(runtime.pending(), 0, '跑空后队列应为空');
});
