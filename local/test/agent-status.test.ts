/**
 * Agent 状态测试（A10 / A11）。
 *
 * 覆盖 `docs/replication/04-k3-agent-loop.md` 的采纳点：
 *   A10 AgentStatus 状态机 + 从事件派生（纯函数）
 *   A11 is_final：Interrupted 算非终态（可恢复）
 *
 * 关键：`undefined` 必须显式测 —— 「不相关」与「相关但无变化」是两件事。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  statusFromEvent,
  isFinal,
  isResumable,
  AgentStatusTracker,
  INITIAL_STATUS,
  type AgentStatus,
} from '../src/agent-status.js';
import type { EventMsg } from '../src/protocol.js';

// ── A10 逐事件派生 ────────────────────────────────

test('TurnStarted → Running', () => {
  const s = statusFromEvent({ kind: 'TurnStarted', turnId: 't1' });
  assert.deepEqual(s, { kind: 'Running' });
});

test('TurnComplete 无错 → Completed（带最后消息）', () => {
  const s = statusFromEvent({ kind: 'TurnComplete', turnId: 't1', lastMessage: '搞定' });
  assert.deepEqual(s, { kind: 'Completed', lastMessage: '搞定' });
});

test('TurnComplete 无 lastMessage → Completed（不带载荷，空分支）', () => {
  const s = statusFromEvent({ kind: 'TurnComplete', turnId: 't1' });
  assert.deepEqual(s, { kind: 'Completed' });
});

test('★ TurnComplete 带 error → Errored（不是 Completed）', () => {
  const s = statusFromEvent({ kind: 'TurnComplete', turnId: 't1', error: '炸了' });
  assert.deepEqual(s, { kind: 'Errored', message: '炸了' });
});

test('★ TurnAborted user → Interrupted(user)', () => {
  const s = statusFromEvent({ kind: 'TurnAborted', turnId: 't1', reason: 'user' });
  assert.deepEqual(s, { kind: 'Interrupted', reason: 'user' });
});

test('★ TurnAborted budget → Interrupted(budget)（与 user 区分）', () => {
  const s = statusFromEvent({ kind: 'TurnAborted', turnId: 't1', reason: 'budget' });
  assert.deepEqual(s, { kind: 'Interrupted', reason: 'budget' });
});

test('TurnAborted other → Interrupted(other)', () => {
  const s = statusFromEvent({ kind: 'TurnAborted', turnId: 't1', reason: 'other' });
  assert.deepEqual(s, { kind: 'Interrupted', reason: 'other' });
});

test('Error → Errored', () => {
  const s = statusFromEvent({ kind: 'Error', message: '网络断了' });
  assert.deepEqual(s, { kind: 'Errored', message: '网络断了' });
});

// ── undefined：不影响状态 ─────────────────────────

test('★ 工具事件不影响 agent 状态（返回 undefined）', () => {
  assert.equal(statusFromEvent({ kind: 'ToolBegin', toolUseId: 'u', toolName: 'echo', agentId: 'a' }), undefined);
  assert.equal(statusFromEvent({ kind: 'ToolDelta', toolUseId: 'u', chunk: 'x' }), undefined);
  assert.equal(statusFromEvent({ kind: 'ToolEnd', toolUseId: 'u', ok: true, code: null }), undefined);
});

test('★ 内容与用量事件不影响状态', () => {
  assert.equal(statusFromEvent({ kind: 'AgentMessage', turnId: 't', text: 'hi' }), undefined);
  assert.equal(statusFromEvent({ kind: 'TokenCount', turnId: 't', promptTokens: 1, completionTokens: 2 }), undefined);
  assert.equal(statusFromEvent({ kind: 'ContextCompacted', conversationId: 'c', shadowedSeqs: [] }), undefined);
});

test('★ 「不相关」必须返回 undefined 而不是原状态', () => {
  /*
   * 若返回原状态，调用方每次 ToolEnd 都会写一条「状态未变」的日志，
   * 噪音淹没信号。这是设计决定，不是遗漏。
   */
  const s = statusFromEvent({ kind: 'ToolEnd', toolUseId: 'u', ok: true, code: null });
  assert.equal(s, undefined);
});

// ── A11 is_final ──────────────────────────────────

test('★ PendingInit / Running / Interrupted 不是终态', () => {
  assert.equal(isFinal({ kind: 'PendingInit' }), false);
  assert.equal(isFinal({ kind: 'Running' }), false);
  assert.equal(isFinal({ kind: 'Interrupted', reason: 'user' }), false);
});

test('★ Completed / Errored / Shutdown 是终态', () => {
  assert.equal(isFinal({ kind: 'Completed' }), true);
  assert.equal(isFinal({ kind: 'Errored', message: 'x' }), true);
  assert.equal(isFinal({ kind: 'Shutdown' }), true);
});

test('六个状态都有 isFinal 判定（穷尽）', () => {
  const all: AgentStatus[] = [
    { kind: 'PendingInit' },
    { kind: 'Running' },
    { kind: 'Interrupted', reason: 'user' },
    { kind: 'Completed' },
    { kind: 'Errored', message: 'x' },
    { kind: 'Shutdown' },
  ];
  assert.equal(all.length, 6);
  for (const s of all) {
    assert.equal(typeof isFinal(s), 'boolean', `${s.kind} 必须有判定`);
  }
});

test('isResumable 只认 Interrupted', () => {
  assert.equal(isResumable({ kind: 'Interrupted', reason: 'user' }), true);
  assert.equal(isResumable({ kind: 'Running' }), false);
  assert.equal(isResumable({ kind: 'Completed' }), false);
  assert.equal(isResumable({ kind: 'PendingInit' }), false);
});

// ── Tracker ───────────────────────────────────────

test('INITIAL_STATUS 是 PendingInit', () => {
  assert.deepEqual(INITIAL_STATUS, { kind: 'PendingInit' });
});

test('Tracker 从初始状态开始', () => {
  const t = new AgentStatusTracker();
  assert.deepEqual(t.status(), { kind: 'PendingInit' });
  assert.equal(t.transitions().length, 0);
});

test('Tracker 按事件序列演进，并记录历史', () => {
  const t = new AgentStatusTracker();

  t.observe({ kind: 'TurnStarted', turnId: 't1' });
  assert.deepEqual(t.status(), { kind: 'Running' });

  t.observe({ kind: 'AgentMessage', turnId: 't1', text: 'hi' }); // 不影响
  assert.deepEqual(t.status(), { kind: 'Running' }, '内容事件不改变状态');

  t.observe({ kind: 'TurnComplete', turnId: 't1', lastMessage: 'done' });
  assert.deepEqual(t.status(), { kind: 'Completed', lastMessage: 'done' });

  const hist = t.transitions();
  assert.equal(hist.length, 2, '只有两次真实变化');
  assert.deepEqual(hist[0]!.from, { kind: 'PendingInit' });
  assert.deepEqual(hist[0]!.to, { kind: 'Running' });
  assert.equal(hist[0]!.event.kind, 'TurnStarted');
});

test('★ Tracker 历史可追溯触发事件（判据 6）', () => {
  const t = new AgentStatusTracker();
  t.observe({ kind: 'TurnStarted', turnId: 't1' });
  t.observe({ kind: 'TurnAborted', turnId: 't1', reason: 'budget' });

  const hist = t.transitions();
  assert.equal(hist.length, 2);
  assert.equal(hist[1]!.event.kind, 'TurnAborted', '能回答「为什么变到 Interrupted」');
});

test('★ Interrupted 后可以恢复（再 Running）', () => {
  const t = new AgentStatusTracker();
  t.observe({ kind: 'TurnStarted', turnId: 't1' });
  t.observe({ kind: 'TurnAborted', turnId: 't1', reason: 'user' });
  assert.equal(t.isFinal(), false, '中断不是终态');

  /* 恢复：新 turn 开始 */
  t.observe({ kind: 'TurnStarted', turnId: 't2' });
  assert.deepEqual(t.status(), { kind: 'Running' });
  assert.equal(t.isFinal(), false);
});

test('★ Completed 是终态，但事件本身不阻止后续（状态机只管派生）', () => {
  const t = new AgentStatusTracker();
  t.observe({ kind: 'TurnComplete', turnId: 't1' });
  assert.equal(t.isFinal(), true);
  /*
   * 〔为什么不阻止〕派生器只回答「当前是什么状态」，
   * 不回答「允许不允许」。后者是调用方的策略（与 turn.ts 的 TRANSITIONS 分工不同）。
   */
});

test('Tracker.isFinal 跟随当前状态', () => {
  const t = new AgentStatusTracker();
  assert.equal(t.isFinal(), false, 'PendingInit 不是终态');
  t.observe({ kind: 'TurnStarted', turnId: 't' });
  assert.equal(t.isFinal(), false);
  t.observe({ kind: 'Error', message: 'x' });
  assert.equal(t.isFinal(), true);
});

test('Tracker.reset 回到初始并清空历史', () => {
  const t = new AgentStatusTracker();
  t.observe({ kind: 'TurnStarted', turnId: 't' });
  t.reset();
  assert.deepEqual(t.status(), { kind: 'PendingInit' });
  assert.equal(t.transitions().length, 0);
});

test('Tracker 可自定义初始状态', () => {
  const t = new AgentStatusTracker({ kind: 'Shutdown' });
  assert.deepEqual(t.status(), { kind: 'Shutdown' });
  assert.equal(t.isFinal(), true);
});

// ── 与 TurnState 正交 ─────────────────────────────

test('★ agent 状态与 turn 状态是两层：一个 agent 可有多轮 turn', () => {
  const t = new AgentStatusTracker();
  /* 第一轮 */
  t.observe({ kind: 'TurnStarted', turnId: 't1' });
  t.observe({ kind: 'TurnComplete', turnId: 't1' });
  assert.equal(t.status().kind, 'Completed');

  /* 第二轮：agent 状态从 Completed 直接回 Running —— 这是合法的 */
  t.observe({ kind: 'TurnStarted', turnId: 't2' });
  assert.deepEqual(t.status(), { kind: 'Running' });

  /* 三处变化都在历史里 */
  assert.equal(t.transitions().length, 3);
});

test('★ TurnState 的终态不可重入，但 AgentStatus 的 Completed 不阻止下一轮', () => {
  /*
   * 这是两套状态机的关键区别：
   *   TurnState：DONE 不可重入（同一个 turn 不能再跑）
   *   AgentStatus：Completed 只表示「这一轮结束了」，agent 还能接下一轮
   */
  const t = new AgentStatusTracker();
  t.observe({ kind: 'TurnComplete', turnId: 't1' });
  t.observe({ kind: 'TurnStarted', turnId: 't2' });
  assert.deepEqual(t.status(), { kind: 'Running' }, 'agent 可以开始新一轮');
});
