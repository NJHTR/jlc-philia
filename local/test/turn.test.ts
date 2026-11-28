/**
 * turn 生命周期测试。
 *
 * 重点不是"能跑通"，而是四个容易做错的地方：
 *   ① **终态不可重入**：DONE 之后不能继续跑，续做要开新 turn
 *   ② **一条失败整体拒绝**：预检失败必须零副作用（不能"说了话但没认领成功"）
 *   ③ **提交顺序**：先消息后任务板——反过来的失败更糟
 *   ④ **运行时不许改判**：只校验形状与权限，不根据内容调整决策
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  runTurn,
  validateShape,
  validatePermissions,
  deriveLabel,
  transition,
  isTerminal,
  canTransition,
  TurnStateError,
  assertNotTerminal,
  type TurnAction,
  type TurnDrivers,
  type TurnPermissions,
  type TurnDecision,
} from '../src/turn.js';

// ── 测试替身 ────────────────────────────────────────

function memberPerms(over: Partial<TurnPermissions> = {}): TurnPermissions {
  return {
    isConversationMember: true,
    canWriteTasks: true,
    reachableAgents: ['a-other'],
    taskRevisions: { t1: 3 },
    participatedTasks: ['t1'],
    ...over,
  };
}

interface FakeDrivers extends TurnDrivers {
  readonly messageCalls: string[][];
  readonly taskCalls: TurnAction[][];
  readonly cursorCalls: TurnAction[][];
}

function fakeDrivers(over: {
  failMessages?: boolean;
  failTasks?: boolean;
  failCursor?: boolean;
} = {}): FakeDrivers {
  const messageCalls: string[][] = [];
  const taskCalls: TurnAction[][] = [];
  const cursorCalls: TurnAction[][] = [];
  let nextSeq = 100;

  return {
    messageCalls,
    taskCalls,
    cursorCalls,
    async appendMessages(segments: string[]) {
      messageCalls.push([...segments]);
      if (over.failMessages) throw new Error('模拟落盘失败');
      const out = segments.map(() => {
        nextSeq += 1;
        return nextSeq;
      });
      return out;
    },
    async applyCursorOps(ops: TurnAction[]) {
      cursorCalls.push([...ops]);
      if (over.failCursor) throw new Error('模拟游标写失败');
    },
    async applyTaskOps(ops: TurnAction[]) {
      taskCalls.push([...ops]);
      if (over.failTasks) throw new Error('模拟任务板写失败');
    },
  };
}

function decision(actions: TurnAction[], reason = '测试理由'): TurnDecision {
  return { reason, actions };
}

// ── 派生标签 ────────────────────────────────────────

test('派生标签：空动作 = WATCH', () => {
  assert.equal(deriveLabel([]), 'WATCH');
});

test('派生标签：只有 defer = WAIT', () => {
  assert.equal(deriveLabel([{ type: 'defer', seq: 5 }]), 'WAIT');
});

test('派生标签：一段话 = SPEAK，多段 = BURST', () => {
  assert.equal(deriveLabel([{ type: 'speak', segments: ['好'] }]), 'SPEAK');
  assert.equal(deriveLabel([{ type: 'speak', segments: ['好', '我看下'] }]), 'BURST');
});

test('派生标签：含 claim = CLAIM，含 delegate = DELEGATE', () => {
  assert.equal(deriveLabel([{ type: 'claim', taskId: 't1', expectedRevision: 3 }]), 'CLAIM');
  assert.equal(
    deriveLabel([{ type: 'delegate', to: 'a-other', instruction: '看下' }]),
    'DELEGATE',
  );
});

test('派生标签：只有 decline = DECLINE（不被吞成 WATCH）', () => {
  assert.equal(deriveLabel([{ type: 'decline', taskId: 't1', reason: '不是我领域' }]), 'DECLINE');
});

test('派生标签：纯函数，同样输入同样输出（可重放）', () => {
  const actions: TurnAction[] = [{ type: 'speak', segments: ['a', 'b'] }];
  assert.equal(deriveLabel(actions), deriveLabel(actions));
});

// ── 形状校验 ────────────────────────────────────────

test('形状：未知动作类型被拒', () => {
  const issues = validateShape(decision([{ type: 'explode' } as unknown as TurnAction]));
  assert.equal(issues[0]?.code, 'UNKNOWN_ACTION');
});

test('形状：speak 空段被拒', () => {
  const issues = validateShape(decision([{ type: 'speak', segments: ['ok', '  '] }]));
  assert.ok(issues.some((i) => i.code === 'EMPTY_SEGMENT'));
});

test('形状：speak 无段被拒', () => {
  const issues = validateShape(decision([{ type: 'speak', segments: [] }]));
  assert.ok(issues.some((i) => i.code === 'MISSING_FIELD'));
});

test('形状：defer/settle 的 seq 必须是正整数', () => {
  assert.ok(
    validateShape(decision([{ type: 'defer', seq: 0 }])).some((i) => i.code === 'MISSING_FIELD'),
  );
  assert.ok(
    validateShape(decision([{ type: 'settle', seq: -1 }])).some((i) => i.code === 'MISSING_FIELD'),
  );
  assert.equal(validateShape(decision([{ type: 'defer', seq: 1 }])).length, 0);
});

test('形状：claim 缺 expectedRevision 被拒', () => {
  const issues = validateShape(
    decision([{ type: 'claim', taskId: 't1' } as unknown as TurnAction]),
  );
  assert.ok(issues.some((i) => i.code === 'MISSING_FIELD'));
});

test('形状：decline 的 reason 必填且非空', () => {
  assert.ok(
    validateShape(decision([{ type: 'decline', taskId: 't1', reason: '  ' }])).some(
      (i) => i.code === 'MISSING_FIELD',
    ),
  );
});

test('形状：空 actions 是合法的（= WATCH）', () => {
  assert.deepEqual(validateShape(decision([])), []);
});

test('形状：reason 必填', () => {
  assert.ok(validateShape({ reason: '', actions: [] }).some((i) => i.code === 'MISSING_FIELD'));
});

// ── 权限校验 ────────────────────────────────────────

test('权限：非成员不能说话', () => {
  const issues = validatePermissions(
    decision([{ type: 'speak', segments: ['hi'] }]),
    memberPerms({ isConversationMember: false }),
  );
  assert.equal(issues[0]?.code, 'NOT_MEMBER');
});

test('权限：无任务板写权限不能 claim / decline', () => {
  const perms = memberPerms({ canWriteTasks: false });
  assert.ok(
    validatePermissions(decision([{ type: 'claim', taskId: 't1', expectedRevision: 3 }]), perms).some(
      (i) => i.code === 'NO_TASK_WRITE',
    ),
  );
  assert.ok(
    validatePermissions(decision([{ type: 'decline', taskId: 't1', reason: '不接' }]), perms).some(
      (i) => i.code === 'NO_TASK_WRITE',
    ),
  );
});

test('权限：claim 的 expectedRevision 不匹配被拒（别人先改了）', () => {
  const issues = validatePermissions(
    decision([{ type: 'claim', taskId: 't1', expectedRevision: 1 }]),
    memberPerms({ taskRevisions: { t1: 3 } }),
  );
  assert.equal(issues[0]?.code, 'REVISION_MISMATCH');
});

test('权限：委派目标不可达被拒', () => {
  const issues = validatePermissions(
    decision([{ type: 'delegate', to: 'a-ghost', instruction: '看下' }]),
    memberPerms({ reachableAgents: ['a-other'] }),
  );
  assert.equal(issues[0]?.code, 'UNREACHABLE_TARGET');
});

test('权限：非参与者不能 release / complete', () => {
  const perms = memberPerms({ participatedTasks: [] });
  assert.ok(
    validatePermissions(decision([{ type: 'release', taskId: 't1' }]), perms).some(
      (i) => i.code === 'NOT_PARTICIPANT',
    ),
  );
  assert.ok(
    validatePermissions(decision([{ type: 'complete', taskId: 't1', summary: 'done' }]), perms).some(
      (i) => i.code === 'NOT_PARTICIPANT',
    ),
  );
});

// ── 状态机 ──────────────────────────────────────────

test('状态机：终态不可重入', () => {
  assert.equal(isTerminal('DONE'), true);
  assert.equal(isTerminal('RUNNING'), false);
  assert.throws(() => transition('DONE', 'RUNNING'), TurnStateError);
  assert.throws(() => transition('SKIPPED', 'RUNNING'), TurnStateError);
});

test('状态机：assertNotTerminal 对终态抛错、对非终态放行', () => {
  assert.throws(() => assertNotTerminal('DONE'), TurnStateError);
  assert.throws(() => assertNotTerminal('FAILED'), TurnStateError);
  assert.throws(() => assertNotTerminal('SKIPPED'), TurnStateError);
  assert.throws(() => assertNotTerminal('CANCELLED'), TurnStateError);
  assert.doesNotThrow(() => assertNotTerminal('QUEUED'));
  assert.doesNotThrow(() => assertNotTerminal('RUNNING'));
});

test('状态机：允许的迁移', () => {
  assert.equal(transition('QUEUED', 'RUNNING'), 'RUNNING');
  assert.equal(transition('RUNNING', 'DONE'), 'DONE');
  assert.equal(transition('RUNNING', 'SKIPPED'), 'SKIPPED');
  assert.equal(canTransition('QUEUED', 'DONE'), false, '不能跳过 RUNNING');
});

// ── runTurn：全有或全无 ─────────────────────────────

test('runTurn：空动作 → DONE，零副作用（WATCH）', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 'turn-1',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([], '看了，与我无关'),
    permissions: memberPerms(),
    drivers,
  });

  assert.equal(trace.state, 'DONE');
  assert.equal(trace.label, 'WATCH');
  assert.equal(drivers.messageCalls.length, 0, '不该写消息');
  assert.equal(drivers.taskCalls.length, 0, '不该写任务板');
});

test('runTurn：预检失败 → SKIPPED 且**零副作用**（关键）', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 'turn-2',
    agentId: 'a1',
    conversationId: 'c1',
    // 一个合法的 speak + 一个非法的 claim：整体必须拒绝，说话也不能发生
    decision: decision([
      { type: 'speak', segments: ['好'] },
      { type: 'claim', taskId: 't1', expectedRevision: 1 }, // revision 不符
    ]),
    permissions: memberPerms({ taskRevisions: { t1: 3 } }),
    drivers,
  });

  assert.equal(trace.state, 'SKIPPED');
  assert.equal(trace.issues[0]?.code, 'REVISION_MISMATCH');
  assert.equal(drivers.messageCalls.length, 0, '预检失败绝不能写消息');
  assert.equal(drivers.taskCalls.length, 0, '预检失败绝不能写任务板');
  assert.deepEqual(trace.outbox, [], 'outbox 应为空');
});

test('runTurn：消息成功 + 任务板失败 → FAILED，消息已生效（留痕标明）', async () => {
  const drivers = fakeDrivers({ failTasks: true });
  const trace = await runTurn({
    turnId: 'turn-3',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([
      { type: 'speak', segments: ['我来做'] },
      { type: 'claim', taskId: 't1', expectedRevision: 3 },
    ]),
    permissions: memberPerms(),
    drivers,
  });

  assert.equal(trace.state, 'FAILED');
  const messages = trace.outbox.filter((e) => e.kind === 'message');
  const tasks = trace.outbox.filter((e) => e.kind === 'task');
  assert.ok(messages.every((e) => e.status === 'COMMITTED'), '消息应已提交');
  assert.ok(tasks.some((e) => e.status === 'FAILED'), '任务板应失败');
});

test('runTurn：消息落盘失败 → FAILED，任务板一次都不该被调用', async () => {
  const drivers = fakeDrivers({ failMessages: true });
  const trace = await runTurn({
    turnId: 'turn-4',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([
      { type: 'speak', segments: ['好'] },
      { type: 'claim', taskId: 't1', expectedRevision: 3 },
    ]),
    permissions: memberPerms(),
    drivers,
  });

  assert.equal(trace.state, 'FAILED');
  assert.equal(drivers.taskCalls.length, 0, '消息失败时不该动任务板');
});

test('runTurn：提交顺序必须是先消息后任务板', async () => {
  const order: string[] = [];
  const drivers: TurnDrivers = {
    async appendMessages(segments: string[]) {
      order.push(`messages:${segments.length}`);
      return segments.map((_, i) => i + 1);
    },
    applyCursorOps: async () => {},
    async applyTaskOps(ops: TurnAction[]) {
      order.push(`tasks:${ops.length}`);
    },
  };

  await runTurn({
    turnId: 'turn-5',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([
      { type: 'claim', taskId: 't1', expectedRevision: 3 },
      { type: 'speak', segments: ['接了'] },
    ]),
    permissions: memberPerms(),
    drivers,
  });

  assert.deepEqual(order, ['messages:1', 'tasks:1'], '消息必须在任务板之前提交');
});

test('runTurn：正常路径 → DONE，outbox 全部 COMMITTED', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 'turn-6',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([
      { type: 'claim', taskId: 't1', expectedRevision: 3 },
      { type: 'speak', segments: ['好', '我看下'] },
    ]),
    permissions: memberPerms(),
    drivers,
    contextWatermark: 42,
  });

  assert.equal(trace.state, 'DONE');
  assert.equal(trace.label, 'CLAIM', '含 claim 应派生 CLAIM');
  assert.equal(trace.contextWatermark, 42, 'watermark 应留在 trace 里');
  assert.ok(trace.outbox.every((e) => e.status === 'COMMITTED'));
  assert.equal(trace.outbox.filter((e) => e.kind === 'message').length, 2);
});

test('runTurn：运行时只拒绝，不改判（WATCH 不会因为言语急切变成 SPEAK）', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 'turn-7',
    agentId: 'a1',
    conversationId: 'c1',
    // 理由写得很急，但动作集是空的
    decision: decision([], '这事很急！但我判断不该我插手'),
    permissions: memberPerms(),
    drivers,
  });

  assert.equal(trace.label, 'WATCH', '运行时不得按 reason 的内容改判');
  assert.equal(trace.state, 'DONE');
  assert.equal(drivers.messageCalls.length, 0);
});

test('runTurn：多个 speak 段合并成一次批量落盘（一个 burst 一次 fsync）', async () => {
  const drivers = fakeDrivers();
  await runTurn({
    turnId: 'turn-8',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([{ type: 'speak', segments: ['好', '我看下', '马上'] }]),
    permissions: memberPerms(),
    drivers,
  });

  assert.equal(drivers.messageCalls.length, 1, '应只调用一次 appendMessages');
  assert.deepEqual(drivers.messageCalls[0], ['好', '我看下', '马上']);
});

test('runTurn：decline 会进任务板操作，不进消息', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 'turn-9',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([{ type: 'decline', taskId: 't1', reason: '缺验收标准' }]),
    permissions: memberPerms(),
    drivers,
  });

  assert.equal(trace.state, 'DONE');
  assert.equal(trace.label, 'DECLINE');
  assert.equal(drivers.messageCalls.length, 0);
  assert.equal(drivers.taskCalls.length, 1);
});

// ── 同一轮里 claim + complete ────────────────────────

test('★ 同轮 claim 后立刻 complete 不该报 NOT_PARTICIPANT', () => {
  // 实测踩到的真 bug：动作按顺序执行，但校验只看轮次开始时的参与者快照，
  // 于是 claim + complete 放一轮里会失败——claim 把它变成参与者，
  // 可校验时它还"不是参与者"。
  const decision: TurnDecision = {
    reason: '接到就做完了',
    actions: [
      { type: 'claim', taskId: 't1', expectedRevision: 1 },
      { type: 'complete', taskId: 't1', summary: '做完了' },
    ],
  };

  const issues = validatePermissions(decision, {
    isConversationMember: true,
    canWriteTasks: true,
    reachableAgents: [],
    taskRevisions: { t1: 1 },
    participatedTasks: [],   // 轮次开始时还不是参与者
  });

  assert.deepEqual(issues, [], `不该有校验问题，实际：${JSON.stringify(issues)}`);
});

test('同轮没 claim 就 complete 仍然报 NOT_PARTICIPANT', () => {
  const decision: TurnDecision = {
    reason: 'x',
    actions: [{ type: 'complete', taskId: 't1', summary: '做完了' }],
  };

  const issues = validatePermissions(decision, {
    isConversationMember: true,
    canWriteTasks: true,
    reachableAgents: [],
    taskRevisions: { t1: 1 },
    participatedTasks: [],
  });

  assert.equal(issues[0]?.code, 'NOT_PARTICIPANT');
});

test('同轮 claim 只覆盖它自己的任务，别的任务仍需参与资格', () => {
  const decision: TurnDecision = {
    reason: 'x',
    actions: [
      { type: 'claim', taskId: 't1', expectedRevision: 1 },
      { type: 'complete', taskId: 't2', summary: '别的任务' },
    ],
  };

  const issues = validatePermissions(decision, {
    isConversationMember: true,
    canWriteTasks: true,
    reachableAgents: [],
    taskRevisions: { t1: 1, t2: 1 },
    participatedTasks: [],
  });

  assert.equal(issues.length, 1);
  assert.equal(issues[0]?.code, 'NOT_PARTICIPANT');
});

// ── 游标动作（defer / settle）────────────────────────
//
// 这一组盯的是「defer 真的被交出去」。
// 改之前 runTurn 只是把它记进 outbox 就算完事，游标完全没变——
// agent 说"稍后回"，那条消息就永远丢了。

test('★ defer 动作会被交给游标驱动', async () => {
  const drivers = fakeDrivers();
  await runTurn({
    turnId: 't1',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([{ type: 'defer', seq: 7 }], '先不回'),
    permissions: memberPerms(),
    drivers,
  });
  // defer 现在会附带本轮理由（runTurn 填入 decision.reason），
  // 因为"为什么先不回"是判断"反复搁置"的唯一依据。
  assert.deepEqual(drivers.cursorCalls, [[{ type: 'defer', seq: 7, reason: '先不回' }]]);
});

test('★ settle 动作会被交给游标驱动', async () => {
  const drivers = fakeDrivers();
  await runTurn({
    turnId: 't1',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([{ type: 'settle', seq: 9 }], '处理完了'),
    permissions: memberPerms(),
    drivers,
  });
  assert.deepEqual(drivers.cursorCalls, [[{ type: 'settle', seq: 9 }]]);
});

test('游标动作失败 → turn FAILED（不能静默吞掉）', async () => {
  const drivers = fakeDrivers({ failCursor: true });
  const trace = await runTurn({
    turnId: 't1',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([{ type: 'defer', seq: 3 }]),
    permissions: memberPerms(),
    drivers,
  });
  assert.equal(trace.state, 'FAILED');
  assert.ok(trace.outbox.some((e) => e.kind === 'cursor' && e.status === 'FAILED'));
});

test('defer + speak 同时：消息先落盘，游标后更新', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 't1',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([
      { type: 'speak', segments: ['先回这条'], replyToSeq: 2 },
      { type: 'defer', seq: 5 },
    ]),
    permissions: memberPerms(),
    drivers,
  });
  assert.equal(trace.state, 'DONE');
  assert.equal(drivers.messageCalls.length, 1);
  assert.equal(drivers.cursorCalls.length, 1);
  const deferred = drivers.cursorCalls[0]?.[0];
  assert.equal(deferred?.type, 'defer');
  assert.equal(deferred?.seq, 5);
  const kinds = trace.outbox.map((e) => e.kind);
  assert.ok(kinds.indexOf('message') < kinds.indexOf('cursor'), '先提交消息再动游标');
});

test('只有 defer 时标签是 WAIT，且不写任何消息', async () => {
  const drivers = fakeDrivers();
  const trace = await runTurn({
    turnId: 't1',
    agentId: 'a1',
    conversationId: 'c1',
    decision: decision([{ type: 'defer', seq: 4 }]),
    permissions: memberPerms(),
    drivers,
  });
  assert.equal(trace.label, 'WAIT');
  assert.equal(drivers.messageCalls.length, 0, '稍后回不该产生任何消息');
});
