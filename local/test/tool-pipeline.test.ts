/**
 * 工具执行管线测试（A18 十段）。
 *
 * 覆盖设计文档 06-k1-tools.md 里 A18/A19(部分)/A22 的每个分支：
 *   ① 不给管线 → 行为与原来完全一致（向后兼容）
 *   ② 前置 hook 可 deny / ask / 只补充上下文
 *   ③ 控制工具守卫拒绝
 *   ④⑥ 生命周期 start/finish 配对
 *   ⑦ 后置 hook 只能补充，不能改结论
 *   ⑧ trace 记录完整、可配对
 *   ⑨ 已执行调用记录（成功与失败都记）
 *   ⑩ 指标发送
 *   空分支显式测：没有 hook、没有 sink、hook 抛异常
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ToolRegistry, executeTool, type ToolDefinition, type ExecuteResult } from '../src/tools.js';
import {
  ToolPipeline,
  ToolTrace,
  ToolUseIdGenerator,
  DEFAULT_CONTROL_TOOL_GUARD,
  makeToolUseId,
  type ToolTraceEntry,
  type ExecutedToolCall,
  type ToolMetric,
} from '../src/tool-pipeline.js';

// ── 测试夹具 ──────────────────────────────────────

/**
 * 夹具：形状必须与真实的 ToolDefinition 一致
 * （requireApproval 必填、execute 必须返回 Promise、isConcurrencySafe 必填、
 *  schema 不支持 additionalProperties）。
 */
function echoTool(name = 'echo'): ToolDefinition {
  return {
    name,
    description: '回显参数',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
    },
    output: { type: 'string' },
    permission: { workspace: 'read', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 1000,
    failureCodes: ['unknown'],
    kind: 'other',
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const a = args as { text: string };
      return a.text;
    },
  };
}

function ctx(): { agentId: string; signal: AbortSignal; workspaceRoot: string | null } {
  return { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot: null };
}

/** 固定时钟：每次调用递增 1。 */
function fixedClock(): () => number {
  let t = 1000;
  return () => t++;
}

function newRegistry(): ToolRegistry {
  const r = new ToolRegistry();
  r.register(echoTool());
  r.register(echoTool('sleep'));
  return r;
}

// ── ① 向后兼容 ────────────────────────────────────

test('不给管线时：不产生 trace，也不带 additionalContexts', async () => {
  const r = newRegistry();
  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx());
  assert.equal(res.ok, true);
  assert.equal(res.value, 'hi');
  assert.equal(res.additionalContexts, undefined, '没配 hook 不该有追加上下文');
});

// ── ② 前置 hook ───────────────────────────────────

test('前置 hook deny：工具不执行，失败码 forbidden', async () => {
  let executed = false;
  const r = new ToolRegistry();
  r.register({ ...echoTool(), execute: async () => { executed = true; return 'x'; } });

  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', run: () => ({ decision: 'deny', reason: '不许' }) }],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.content, /不许/);
  assert.equal(executed, false, '被拒的工具不该执行');
});

test('前置 hook 只补充上下文（allow 不阻止）：工具正常执行且带出上下文', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', run: () => ({ decision: 'allow', additionalContexts: ['注意：这会改 3 个文件'] }) }],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, true);
  assert.deepEqual(res.additionalContexts, ['注意：这会改 3 个文件']);
});

test('前置 hook 只补充上下文（不给 decision）：工具正常执行', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', run: () => ({ additionalContexts: ['仅提示'] }) }],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, true);
  assert.deepEqual(res.additionalContexts, ['仅提示']);
});

test('前置 hook ask 且没有审批通道：fail closed', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', run: () => ({ decision: 'ask', reason: '要审批' }) }],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.content, /没有审批通道/);
});

test('前置 hook 抛异常：fail closed（当作 deny），且不执行工具', async () => {
  let executed = false;
  const r = new ToolRegistry();
  r.register({ ...echoTool(), execute: async () => { executed = true; return 'x'; } });

  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', run: () => { throw new Error('hook 崩了'); } }],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.content, /抛异常/, '消息要说明是钩子抛异常（注册表版本带 hookId）');
  assert.equal(executed, false);
});

test('多个 hook：deny 优先于 ask，且短路后面的 hook', async () => {
  let secondRan = false;
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [
      { event: 'pre', run: () => ({ decision: 'ask', reason: '先 ask' }) },
      { event: 'pre', run: () => { secondRan = true; return { decision: 'deny', reason: '后 deny' }; } },
    ],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.match(res.content, /后 deny/);
  assert.equal(secondRan, true, 'deny 之前的 hook 应该跑过');
});

/*
 * ★★★ 这个测试是为了区分「短路」与「不短路」而存在的。
 *
 * 〔为什么需要它〕破坏验证发现：只有上一个测试时，
 * 把 deny 的短路去掉（让它继续跑后面的 hook）测试仍然全绿 ——
 * 因为 deny 在**后面**，无论短路与否最终结论都是 deny。
 *
 * 〔这个测试怎么区分〕deny 在**前面**、ask 在**后面**：
 *   · 短路   → 结论 deny，后面的 hook 不跑
 *   · 不短路 → 后面的 ask 会覆盖结论成 ask
 * 两种行为的结论不同，所以能抓到。
 */
test('★ deny 在前时短路：后面的 ask hook 不执行且不改结论', async () => {
  let laterRan = false;
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [
      { event: 'pre', run: () => ({ decision: 'deny', reason: '前面就拒了' }) },
      {
        event: 'pre',
        run: () => {
          laterRan = true;
          return { decision: 'ask', reason: '后面的 ask 不该生效' };
        },
      },
    ],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.match(res.content, /前面就拒了/, '结论必须是前面那个 deny');
  assert.doesNotMatch(res.content, /后面的 ask/, '后面的 ask 不该覆盖结论');
  assert.equal(laterRan, false, 'deny 之后不该再跑 hook（短路）');
});

test('hook 的 matcher 只对匹配的工具生效', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', matcher: (n) => n === 'sleep', run: () => ({ decision: 'deny', reason: '只拦 sleep' }) }],
  });

  const echoed = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(echoed.ok, true, 'echo 不该被拦');

  const slept = await executeTool(r, 'a-1', 'sleep', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(slept.ok, false);
  assert.match(slept.content, /只拦 sleep/);
});

// ── ③ 控制工具守卫 ────────────────────────────────

test('默认守卫认得控制类工具名', () => {
  assert.equal(DEFAULT_CONTROL_TOOL_GUARD.isControl('sleep'), true);
  assert.equal(DEFAULT_CONTROL_TOOL_GUARD.isControl('spawn_agent'), true);
  assert.equal(DEFAULT_CONTROL_TOOL_GUARD.isControl('echo'), false);
  assert.equal(DEFAULT_CONTROL_TOOL_GUARD.isControl('sleep_analysis'), false, '不该前缀匹配');
});

test('控制工具守卫拒绝时：不执行', async () => {
  let executed = false;
  const r = new ToolRegistry();
  r.register({ ...echoTool('sleep'), execute: async () => { executed = true; return 'x'; } });

  const pipeline = new ToolPipeline({
    now: fixedClock(),
    guard: {
      isControl: (n) => n === 'sleep',
      check: () => ({ kind: 'deny', reason: '刷得太快' }),
    },
  });

  const res = await executeTool(r, 'a-1', 'sleep', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'forbidden');
  assert.match(res.content, /刷得太快/);
  assert.equal(executed, false);
});

// ── ⑦ 后置 hook ───────────────────────────────────

test('后置 hook 只能补充上下文，不能阻止已执行的结果', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'post', run: () => ({ decision: 'deny', reason: '晚了', additionalContexts: ['事后提醒'] }) }],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, true, '已经执行了，post hook 不该改结论');
  assert.deepEqual(res.additionalContexts, ['事后提醒']);
});

test('前后 hook 都追加时：上下文按顺序累加', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [
      { event: 'pre', run: () => ({ additionalContexts: ['前'] }) },
      { event: 'post', run: () => ({ additionalContexts: ['后'] }) },
    ],
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.deepEqual(res.additionalContexts, ['前', '后']);
});

test('后置 hook 能看到执行结果', async () => {
  const seen: Array<{ ok: boolean; code: string | null }> = [];
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{
      event: 'post',
      run: (input) => {
        if (input.result !== undefined) seen.push({ ok: input.result.ok, code: input.result.code });
        return {};
      },
    }],
  });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.ok, true);
  assert.equal(seen[0]!.code, null);
});

// ── ④⑥⑧ trace ────────────────────────────────────

test('trace 记录十段中的关键段，且前后用同一个 toolUseId', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock() });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });

  const all = pipeline.trace.all();
  const phases = all.map((e) => e.phase);
  assert.deepEqual(
    phases,
    ['invocation', 'pre-hook', 'guard', 'start', 'finish', 'post-hook', 'trace'],
    '第 3 步补了 start 独立段；没配 hook 时 pre-hook/post-hook 段仍在（记录 no-opinion）',
  );

  const ids = new Set(all.map((e) => e.toolUseId));
  assert.equal(ids.size, 1, '同一次调用只该有一个 id');
  assert.notEqual(all[0]!.toolUseId, '', 'id 不该为空');
});

test('失败路径也留痕，且 blockedBy 指出被哪段拦下', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    hooks: [{ event: 'pre', run: () => ({ decision: 'deny', reason: '不行' }) }],
  });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });

  const phases = pipeline.trace.all().map((e) => e.phase);
  assert.ok(phases.includes('finish'), '失败也要有 finish，否则生命周期不闭环');
  const finishEntry = pipeline.trace.all().find((e) => e.phase === 'finish');
  assert.match(finishEntry!.detail ?? '', /ok=false/);
});

test('trace 的 seq 单调递增，atMs 来自外部时钟', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock() });
  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });

  const all = pipeline.trace.all();
  for (let i = 1; i < all.length; i++) {
    assert.equal(all[i]!.seq, all[i - 1]!.seq + 1, 'seq 必须连续递增');
  }
  assert.equal(all[0]!.atMs, 1000, '第一个时间戳来自固定时钟');
});

test('trace.forCall 能按 id 取回同一次调用的全部记录', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock() });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  await executeTool(r, 'a-1', 'echo', { text: 'yo' }, ctx(), { pipeline });

  const all = pipeline.trace.all();
  const firstId = all[0]!.toolUseId;
  const secondId = all.find((e) => e.toolUseId !== firstId)!.toolUseId;
  assert.notEqual(firstId, secondId, '两次调用该有两个不同 id');

  const firstCall = pipeline.trace.forCall(firstId);
  assert.ok(firstCall.length > 0);
  assert.ok(firstCall.every((e) => e.toolUseId === firstId));
});

// ── ⑨ 已执行调用记录 ──────────────────────────────

test('成功调用被记录', async () => {
  const calls: ExecutedToolCall[] = [];
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock(), executedSink: (c) => calls.push(c) });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.ok, true);
  assert.equal(calls[0]!.code, null);
  assert.equal(calls[0]!.blockedBy, null);
  assert.equal(calls[0]!.toolName, 'echo');
});

test('失败调用也被记录，且 blockedBy 指出拦下的段', async () => {
  const calls: ExecutedToolCall[] = [];
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    executedSink: (c) => calls.push(c),
    hooks: [{ event: 'pre', run: () => ({ decision: 'deny', reason: '不' }) }],
  });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.ok, false);
  assert.equal(calls[0]!.code, 'forbidden');
  assert.equal(calls[0]!.blockedBy, 'pre-hook');
});

test('未知工具：也记录，blockedBy 是 invocation', async () => {
  const calls: ExecutedToolCall[] = [];
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock(), executedSink: (c) => calls.push(c) });

  const res = await executeTool(r, 'a-1', 'nope', {}, ctx(), { pipeline });
  assert.equal(res.code, 'unknown');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.blockedBy, 'invocation');
});

// ── ⑩ 指标 ────────────────────────────────────────

test('成功与失败都发指标', async () => {
  const metrics: ToolMetric[] = [];
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock(), metricSink: (m) => metrics.push(m) });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  await executeTool(r, 'a-1', 'nope', {}, ctx(), { pipeline });

  assert.equal(metrics.length, 2);
  assert.equal(metrics[0]!.ok, true);
  assert.equal(metrics[1]!.ok, false);
  assert.equal(metrics[1]!.code, 'unknown');
  assert.ok(metrics[0]!.durationMs >= 0);
});

// ── 空分支：sink 抛异常不影响业务 ──────────────────

test('traceSink 抛异常不影响工具执行', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    traceSink: () => { throw new Error('落盘失败'); },
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, true, '追踪失败不该让工具失败');
});

test('executedSink 与 metricSink 抛异常也不影响', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    executedSink: () => { throw new Error('x'); },
    metricSink: () => { throw new Error('y'); },
  });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, true);
});

// ── 调用身份 ──────────────────────────────────────

test('ToolUseIdGenerator 每个 agent 独立计数', () => {
  const g1 = new ToolUseIdGenerator('a-1');
  const g2 = new ToolUseIdGenerator('a-2');
  assert.equal(g1.next(), 'a-1::0');
  assert.equal(g1.next(), 'a-1::1');
  assert.equal(g2.next(), 'a-2::0');
});

test('makeToolUseId 带 agent 前缀，便于按 agent 过滤日志', () => {
  assert.equal(makeToolUseId('agent-x', 7), 'agent-x::7');
});

// ── ToolTrace 单独测 ──────────────────────────────

test('ToolTrace.clear 重置序号与记录', () => {
  const trace = new ToolTrace(fixedClock());
  trace.push('invocation', 'id', 'echo', 'a-1');
  trace.push('finish', 'id', 'echo', 'a-1');
  assert.equal(trace.all().length, 2);
  trace.clear();
  assert.equal(trace.all().length, 0);
  const e = trace.push('invocation', 'id2', 'echo', 'a-1');
  assert.equal(e.seq, 0, '清空后序号从 0 开始');
});

test('ToolTrace 的 sink 每条都收到一份', () => {
  const got: ToolTraceEntry[] = [];
  const trace = new ToolTrace(fixedClock(), (e) => got.push(e));
  trace.push('invocation', 'id', 'echo', 'a-1');
  trace.push('finish', 'id', 'echo', 'a-1');
  assert.equal(got.length, 2);
  assert.equal(got[0]!.phase, 'invocation');
  assert.equal(got[1]!.phase, 'finish');
});

// ── 与既有语义不冲突 ──────────────────────────────

test('挂管线不改变既有的审批与校验语义', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock() });

  const noCtx = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx());
  const withCtx = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });

  assert.equal(noCtx.ok, withCtx.ok);
  assert.equal(noCtx.value, withCtx.value);
  assert.equal(noCtx.content, withCtx.content);
});

test('参数非法时：管线不执行，失败码 invalid', async () => {
  const r = newRegistry();
  const pipeline = new ToolPipeline({ now: fixedClock() });
  const res: ExecuteResult = await executeTool(r, 'a-1', 'echo', {}, ctx(), { pipeline });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'invalid');
});
