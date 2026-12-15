/**
 * 会话协议测试（A34 / A35）。
 *
 * 覆盖 `docs/replication/09-api-protocol.md` 的采纳点：
 *   ① Op 与 EventMsg 的变体清单
 *   ② Begin/End 配对：正常、孤儿 End、未关闭 Begin
 *   ③ delta 没有 Begin
 *   ④ 违规留痕（判据 6）
 *   ⑤ 发射器记录序号与方向
 *   ⑥ 与 ToolPipeline 衔接：工具执行发出 Begin/End
 *   ⑦ 失败路径也发 ToolEnd（配对不能漏）
 *   ⑧ 空分支：没有发射器时行为不变
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  OP_KINDS,
  EVENT_KINDS,
  PairTracker,
  ProtocolEmitter,
  eventKindName,
  isPairOpen,
  isPairClose,
  type EventMsg,
  type PairViolation,
} from '../src/protocol.js';
import { ToolPipeline } from '../src/tool-pipeline.js';
import { ToolRegistry, executeTool, type ToolDefinition } from '../src/tools.js';

function fixedClock(): () => number {
  let t = 500;
  return () => t++;
}

function echoTool(name = 'echo'): ToolDefinition {
  return {
    name,
    description: '回显',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    output: { type: 'string' },
    permission: { workspace: 'read', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 1000,
    failureCodes: ['unknown'],
    kind: 'other',
    isConcurrencySafe: () => true,
    execute: async (args) => (args as { text: string }).text,
  };
}

function ctx(): { agentId: string; signal: AbortSignal; workspaceRoot: string | null } {
  return { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot: null };
}

// ── ① 变体清单 ────────────────────────────────────

test('Op 有 8 个变体', () => {
  assert.equal(OP_KINDS.length, 8);
  assert.ok(OP_KINDS.includes('Interrupt'));
  assert.ok(OP_KINDS.includes('Compact'));
  assert.ok(OP_KINDS.includes('InterAgent'));
});

test('EventMsg 有 10 个变体（第 5 步加了 TurnAborted）', () => {
  assert.equal(EVENT_KINDS.length, 10);
  assert.ok(EVENT_KINDS.includes('ToolBegin'));
  assert.ok(EVENT_KINDS.includes('ToolEnd'));
  assert.ok(EVENT_KINDS.includes('ToolDelta'));
  assert.ok(EVENT_KINDS.includes('TurnAborted'), 'AgentStatus 的 Interrupted 依赖它');
});

test('isPairOpen / isPairClose 认对类别', () => {
  assert.equal(isPairOpen('ToolBegin'), true);
  assert.equal(isPairOpen('ToolEnd'), false);
  assert.equal(isPairClose('ToolEnd'), true);
  assert.equal(isPairClose('ToolBegin'), false);
});

test('eventKindName 取出 kind', () => {
  assert.equal(eventKindName({ kind: 'Compact' }), 'Compact');
  assert.equal(eventKindName({ kind: 'Error', message: 'x' }), 'Error');
});

// ── ② 配对 ────────────────────────────────────────

test('正常配对：Begin 后 End 不报违规', () => {
  const t = new PairTracker();
  t.opened({ kind: 'ToolBegin', toolUseId: 'u1', toolName: 'echo', agentId: 'a-1' });
  assert.equal(t.closed({ kind: 'ToolEnd', toolUseId: 'u1', ok: true, code: null }), null);
  assert.deepEqual(t.pending(), []);
});

test('孤儿 End：没有 Begin 就 End，报 orphan-end', () => {
  const t = new PairTracker();
  const v = t.closed({ kind: 'ToolEnd', toolUseId: 'nope', ok: true, code: null });
  assert.notEqual(v, null);
  assert.equal(v!.kind, 'orphan-end');
  assert.match(v!.detail, /没有对应的 ToolBegin/);
});

test('未关闭 Begin：drainUnpaired 报 unpaire-begin 并清空', () => {
  const t = new PairTracker();
  t.opened({ kind: 'ToolBegin', toolUseId: 'u1', toolName: 'echo', agentId: 'a-1' });
  t.opened({ kind: 'ToolBegin', toolUseId: 'u2', toolName: 'echo', agentId: 'a-1' });
  assert.deepEqual([...t.pending()].sort(), ['u1', 'u2']);

  const vs = t.drainUnpaired();
  assert.equal(vs.length, 2);
  assert.ok(vs.every((v) => v.kind === 'unpaire-begin'));
  assert.deepEqual(t.pending(), [], '收尾后必须清空');
});

test('多个 Begin 交错：各自配对，互不影响', () => {
  const t = new PairTracker();
  t.opened({ kind: 'ToolBegin', toolUseId: 'u1', toolName: 'a', agentId: 'a-1' });
  t.opened({ kind: 'ToolBegin', toolUseId: 'u2', toolName: 'b', agentId: 'a-1' });
  assert.equal(t.closed({ kind: 'ToolEnd', toolUseId: 'u2', ok: true, code: null }), null);
  assert.deepEqual(t.pending(), ['u1']);
  assert.equal(t.closed({ kind: 'ToolEnd', toolUseId: 'u1', ok: true, code: null }), null);
  assert.deepEqual(t.pending(), []);
});

test('重复关闭同一个 id：第二次报 orphan-end', () => {
  const t = new PairTracker();
  t.opened({ kind: 'ToolBegin', toolUseId: 'u1', toolName: 'echo', agentId: 'a-1' });
  assert.equal(t.closed({ kind: 'ToolEnd', toolUseId: 'u1', ok: true, code: null }), null);
  const v = t.closed({ kind: 'ToolEnd', toolUseId: 'u1', ok: true, code: null });
  assert.notEqual(v, null);
  assert.equal(v!.kind, 'orphan-end');
});

// ── ③ delta ───────────────────────────────────────

test('delta 有 Begin 时正常', () => {
  const t = new PairTracker();
  t.opened({ kind: 'ToolBegin', toolUseId: 'u1', toolName: 'echo', agentId: 'a-1' });
  assert.equal(t.checkDelta({ kind: 'ToolDelta', toolUseId: 'u1', chunk: 'x' }), null);
});

test('delta 没有 Begin：报 orphan-delta', () => {
  const t = new PairTracker();
  const v = t.checkDelta({ kind: 'ToolDelta', toolUseId: 'ghost', chunk: 'x' });
  assert.notEqual(v, null);
  assert.equal(v!.kind, 'orphan-delta');
});

// ── ④ 违规留痕 ────────────────────────────────────

test('发射器把违规交给 onViolation（判据 6）', () => {
  const vs: PairViolation[] = [];
  const em = new ProtocolEmitter({ now: fixedClock(), onViolation: (v) => vs.push(v) });

  em.emit({ kind: 'ToolEnd', toolUseId: 'ghost', ok: true, code: null });
  assert.equal(vs.length, 1);
  assert.equal(vs[0]!.kind, 'orphan-end');
});

test('finish 把未关闭的 Begin 报成违规', () => {
  const vs: PairViolation[] = [];
  const em = new ProtocolEmitter({ now: fixedClock(), onViolation: (v) => vs.push(v) });

  em.emit({ kind: 'ToolBegin', toolUseId: 'u1', toolName: 'echo', agentId: 'a-1' });
  assert.equal(vs.length, 0, '还没收尾，不该报');
  const out = em.finish();
  assert.equal(out.length, 1);
  assert.equal(vs.length, 1, 'onViolation 也该收到');
});

test('emit 的返回值直接给出违规（不必依赖 sink）', () => {
  const em = new ProtocolEmitter({ now: fixedClock() });
  const v = em.emit({ kind: 'ToolEnd', toolUseId: 'ghost', ok: false, code: 'unknown' });
  assert.notEqual(v, null);
  assert.equal(v!.kind, 'orphan-end');
});

// ── ⑤ 记录 ────────────────────────────────────────

test('发射器记录序号、方向、时刻', () => {
  const em = new ProtocolEmitter({ now: fixedClock() });
  em.receive({ kind: 'Interrupt' });
  em.emit({ kind: 'TurnStarted', turnId: 't1' });

  const all = em.all();
  assert.equal(all.length, 2);
  assert.equal(all[0]!.direction, 'in');
  assert.equal(all[1]!.direction, 'out');
  assert.equal(all[0]!.seq, 0);
  assert.equal(all[1]!.seq, 1);
  assert.equal(all[0]!.atMs, 500);
});

test('onEvent 收到每条事件', () => {
  const got: EventMsg[] = [];
  const em = new ProtocolEmitter({ now: fixedClock(), onEvent: (e) => got.push(e) });
  em.emit({ kind: 'TurnStarted', turnId: 't1' });
  em.emit({ kind: 'AgentMessage', turnId: 't1', text: 'hi' });
  assert.equal(got.length, 2);
  assert.equal(got[0]!.kind, 'TurnStarted');
});

test('sink 抛异常不影响 emit', () => {
  const em = new ProtocolEmitter({
    now: fixedClock(),
    onEvent: () => { throw new Error('写不出去'); },
    onViolation: () => { throw new Error('也炸'); },
  });
  const v = em.emit({ kind: 'ToolEnd', toolUseId: 'ghost', ok: true, code: null });
  assert.notEqual(v, null, '违规仍要返回');
  assert.equal(em.all().length, 1, '记录仍要落');
});

// ── ⑥ 与 ToolPipeline 衔接 ────────────────────────

test('工具执行发出 ToolBegin 与 ToolEnd，且配对成功', async () => {
  const events: EventMsg[] = [];
  const violations: PairViolation[] = [];
  const em = new ProtocolEmitter({
    now: fixedClock(),
    onEvent: (e) => events.push(e),
    onViolation: (v) => violations.push(v),
  });

  const r = new ToolRegistry();
  r.register(echoTool());
  const pipeline = new ToolPipeline({ now: fixedClock(), protocol: em });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });

  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, ['ToolBegin', 'ToolEnd']);
  assert.equal(violations.length, 0, '正常路径不该有违规');
  assert.equal(em.pending().length, 0, '配对应闭合');
});

test('失败路径也发 ToolEnd（配对不能漏）', async () => {
  const events: EventMsg[] = [];
  const em = new ProtocolEmitter({ now: fixedClock(), onEvent: (e) => events.push(e) });

  const r = new ToolRegistry();
  r.register(echoTool());
  const pipeline = new ToolPipeline({ now: fixedClock(), protocol: em });

  /* 参数非法 → 在 start 之前就失败，所以不该有 ToolBegin */
  await executeTool(r, 'a-1', 'echo', {}, ctx(), { pipeline });
  assert.equal(events.length, 0, '没开始执行就不该宣告 Begin');

  /* 未知工具 → 同上 */
  events.length = 0;
  await executeTool(r, 'a-1', 'nope', {}, ctx(), { pipeline });
  assert.equal(events.length, 0);
});

test('工具内部抛异常：仍有 ToolBegin/ToolEnd 配对', async () => {
  const events: EventMsg[] = [];
  const violations: PairViolation[] = [];
  const em = new ProtocolEmitter({
    now: fixedClock(),
    onEvent: (e) => events.push(e),
    onViolation: (v) => violations.push(v),
  });

  const r = new ToolRegistry();
  r.register({
    ...echoTool('boom'),
    execute: async () => { throw new Error('工具炸了'); },
  });
  const pipeline = new ToolPipeline({ now: fixedClock(), protocol: em });

  const res = await executeTool(r, 'a-1', 'boom', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, false);

  const kinds = events.map((e) => e.kind);
  assert.deepEqual(kinds, ['ToolBegin', 'ToolEnd'], '失败也要成对');
  assert.equal(violations.length, 0);
  const end = events[1] as EventMsg & { kind: 'ToolEnd' };
  assert.equal(end.ok, false);
  assert.notEqual(end.code, null);
});

/*
 * ★★★ 这个测试直接钉住 began 标记的语义。
 *
 * 〔为什么需要它〕破坏验证可能只证明「没发 Begin 时也不发 End」，
 * 但「开始过之后失败，必须发 End」是另一半语义 —— 两半都要钉住。
 */
test('★ began 语义：开始后失败必须发 End，没开始就不能发 End', async () => {
  const events: EventMsg[] = [];
  const violations: PairViolation[] = [];
  const em = new ProtocolEmitter({
    now: fixedClock(),
    onEvent: (e) => events.push(e),
    onViolation: (v) => violations.push(v),
  });

  const r = new ToolRegistry();
  r.register({
    ...echoTool('late_fail'),
    execute: async () => { throw new Error('执行到一半失败'); },
  });
  const pipeline = new ToolPipeline({ now: fixedClock(), protocol: em });

  /* 开始过 → 必须有 End */
  await executeTool(r, 'a-1', 'late_fail', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(events.length, 2, '开始过就该有成对的两条');
  assert.equal(violations.length, 0, 'begin 之前不该有违规');

  /* 没开始 → 不能有 End */
  events.length = 0;
  await executeTool(r, 'a-1', 'late_fail', {}, ctx(), { pipeline });
  assert.equal(events.length, 0, '参数非法时没开始过，不该发任何事件');
  assert.equal(violations.length, 0, '也不该产生孤儿 End');
});

test('前置 hook 拒绝时：不该发 ToolBegin（没开始执行）', async () => {
  const events: EventMsg[] = [];
  const em = new ProtocolEmitter({ now: fixedClock(), onEvent: (e) => events.push(e) });

  const r = new ToolRegistry();
  r.register(echoTool());
  const pipeline = new ToolPipeline({
    now: fixedClock(),
    protocol: em,
    hooks: [{ event: 'pre', run: () => ({ decision: 'deny', reason: '不' }) }],
  });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(events.length, 0, '被拒的调用没有「开始」可言');
});

// ── ⑦ start 段补上了 ──────────────────────────────

test('trace 里有独立的 start 段（第 1 步漏的那段）', async () => {
  const r = new ToolRegistry();
  r.register(echoTool());
  const pipeline = new ToolPipeline({ now: fixedClock() });

  await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  const phases = pipeline.trace.all().map((e) => e.phase);
  assert.ok(phases.includes('start'), 'start 必须是独立的一段');
  assert.ok(phases.indexOf('start') < phases.indexOf('finish'), 'start 在 finish 之前');
});

// ── ⑧ 空分支 ──────────────────────────────────────

test('不给 protocol 时：不发事件，行为不变', async () => {
  const r = new ToolRegistry();
  r.register(echoTool());
  const pipeline = new ToolPipeline({ now: fixedClock() });

  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx(), { pipeline });
  assert.equal(res.ok, true);
  assert.equal(pipeline.protocol, undefined);
});

test('不给 pipeline 时：完全没有协议开销', async () => {
  const r = new ToolRegistry();
  r.register(echoTool());
  const res = await executeTool(r, 'a-1', 'echo', { text: 'hi' }, ctx());
  assert.equal(res.ok, true);
});

test('ProtocolEmitter 无 now 时 atMs 为 0（不内部取时间）', () => {
  const em = new ProtocolEmitter();
  em.emit({ kind: 'TurnStarted', turnId: 't' });
  assert.equal(em.all()[0]!.atMs, 0);
});
