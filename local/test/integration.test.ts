/**
 * G 联合验收：证明五个模块能串起来。
 *
 * 这是整个最小可用的收口轮。四个目标：
 *   G1  一条消息 → 唤醒路由 → 装配 → 决策 → 说话
 *   G2  两个 agent 认领同一任务，只有一个成功，且不互相覆盖
 *   G3  agent 改文件走 apply_patch，改动可审查（能拿出 diff）
 *   G4  装配不溢出、被 @ 的那条必在、watermark 生效
 *
 * 设计取舍：**不调真实模型**。决策用桩函数代替，否则测试不确定。
 * 模型判断留在装配之后、由真实运行时注入——本轮只证明机制串得通。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { parsePatch, applyHunks, renderDiff, locateHunk } from '../src/patch.js';
import {
  createTask,
  claim,
  readBoard,
  decline,
  TaskBoardError,
} from '../src/taskboard.js';
import { runTurn, deriveLabel, type TurnAction } from '../src/turn.js';
import {
  routeEvent,
  WakeQueue,
  createWakeLog,
  explainSilence,
  type ConversationRef,
} from '../src/wake.js';
import { assemble, type Segment } from '../src/assemble.js';

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'jlc-g-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ══════════════════════════════════════════════════
// G1：消息 → 唤醒 → 装配 → 决策 → 说话
// ══════════════════════════════════════════════════

test('G1：一条消息让该醒的 agent 醒来，判断后说出话', async () => {
  await withTempDir(async (dir) => {
    const boardPath = join(dir, 'board.json');
    const conv: ConversationRef = {
      conversationId: 'c1',
      memberIds: ['u-1', 'a-1'],
      agentIds: ['a-1'],
      isDirect: true,
    };

    // ① 用户发了一条消息
    const event = {
      kind: 'message' as const,
      conversation: conv,
      seq: 7,
      actorId: 'u-1',
      text: '部署一下 hp',
      mentions: [],
    };

    // ② 路由：只唤醒 a-1（不是所有人）
    const wakes = routeEvent(event);
    assert.equal(wakes.length, 1, '单聊应恰好唤醒一个 agent');
    assert.equal(wakes[0]?.agentId, 'a-1');
    assert.equal(wakes[0]?.seq, 7);

    // ③ 入队 → 取出
    const queue = new WakeQueue();
    queue.enqueue(wakes[0]!);
    const wake = queue.takeNext('a-1');
    assert.ok(wake, '应能取到唤醒');

    // ④ 装配上下文（watermark = 唤醒时那条消息的 seq）
    const segments: Segment[] = [
      { id: 'ptr', kind: 'pointer', retention: { kind: 'Required' }, text: '记忆索引' },
      { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: '我是部署助手' },
      {
        id: 'msg-7',
        kind: 'mentioned',
        retention: { kind: 'Required' },
        text: 'u-1: 部署一下 hp',
        seq: 7,
      },
      { id: 'hist', kind: 'recent', retention: { kind: 'Historical' }, text: '昨天的对话', age: 10 },
    ];
    const asm = assemble({
      segments,
      windowTokens: 8000,
      contextWatermark: wake.seq ?? 0,
    });
    assert.equal(asm.ok, true);
    assert.ok(asm.kept.some((s) => s.id === 'msg-7'), '触发它的那条必须在上下文里');

    // ⑤ 桩决策：看到"部署"就说"好，我看下"
    const decision: { reason: string; actions: TurnAction[] } = {
      reason: `看到 u-1 让我部署（上下文含 ${asm.kept.length} 段）`,
      actions: [{ type: 'speak', segments: ['好', '我看下'] }],
    };

    // ⑥ 跑 turn
    let seqCounter = 100;
    const appended: string[] = [];
    const trace = await runTurn({
      turnId: 'turn-g1',
      agentId: 'a-1',
      conversationId: 'c1',
      decision,
      permissions: {
        isConversationMember: true,
        canWriteTasks: true,
        reachableAgents: [],
      },
      drivers: {
        async appendMessages(segments) {
          appended.push(...segments);
          return segments.map(() => (seqCounter += 1));
        },
        applyCursorOps: async () => {},
        async applyTaskOps() {},
      },
      contextWatermark: wake.seq ?? 0,
    });

    // ⑦ 断言：说出来了两段，标签是 BURST
    assert.equal(trace.state, 'DONE');
    assert.equal(trace.label, 'BURST');
    assert.deepEqual(appended, ['好', '我看下']);
    assert.equal(trace.contextWatermark, 7, 'watermark 应留在 trace 里');

    // ⑧ 留痕：这条唤醒有记录
    const log = createWakeLog();
    log.append({
      agentId: 'a-1',
      conversationId: 'c1',
      source: wake.source,
      seq: wake.seq,
      reason: wake.reason,
      decision: trace.label,
      at: '2026-01-01T00:00:00Z',
    });
    assert.equal(explainSilence(log, 'a-1', 'c1')?.decision, 'BURST');

    void boardPath;
  });
});

test('G1：它决定不说话时，沉默也能被解释', async () => {
  await withTempDir(async () => {
    const conv: ConversationRef = {
      conversationId: 'c1',
      memberIds: ['u-1', 'a-1'],
      agentIds: ['a-1'],
      isDirect: true,
    };
    const wakes = routeEvent({
      kind: 'message',
      conversation: conv,
      seq: 8,
      actorId: 'u-1',
      text: '嗯',
      mentions: [],
    });

    const trace = await runTurn({
      turnId: 'turn-g1b',
      agentId: 'a-1',
      conversationId: 'c1',
      decision: { reason: '只是一句确认，不需要接话', actions: [] },
      permissions: { isConversationMember: true, canWriteTasks: true, reachableAgents: [] },
      drivers: {
        async appendMessages() {
          throw new Error('不该写消息');
        },
        applyCursorOps: async () => {},
        async applyTaskOps() {
          throw new Error('不该改任务板');
        },
      },
    });

    assert.equal(trace.state, 'DONE');
    assert.equal(trace.label, 'WATCH');

    const log = createWakeLog();
    log.append({
      agentId: 'a-1',
      conversationId: 'c1',
      source: wakes[0]?.source ?? 'MESSAGE',
      seq: 8,
      reason: wakes[0]?.reason ?? '',
      decision: 'WATCH',
      skippedReason: '只是一句确认，不需要接话',
      at: '2026-01-01T00:00:00Z',
    });

    const rec = explainSilence(log, 'a-1', 'c1');
    assert.equal(rec?.decision, 'WATCH');
    assert.match(rec?.skippedReason ?? '', /不需要接话/);
  });
});

// ══════════════════════════════════════════════════
// G2：两个 agent 认领同一任务，只有一个成功
// ══════════════════════════════════════════════════

test('G2：两个 agent 并发认领同一 solo 任务，只有一个成功且不互相覆盖', async () => {
  await withTempDir(async (dir) => {
    const boardPath = join(dir, 'board.json');
    await createTask(boardPath, { id: 'task-1', subject: '核对验收单' });

    const results = await Promise.allSettled([
      claim(boardPath, 'task-1', 'a-1'),
      claim(boardPath, 'task-1', 'a-2'),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(ok.length, 1, '只应有一个成功');
    assert.equal(rejected.length, 1, '另一个应失败');

    // 失败原因是 FULL，不是静默成功
    const reason = rejected[0];
    assert.ok(reason?.status === 'rejected');
    assert.ok(reason.reason instanceof TaskBoardError);
    assert.equal(reason.reason.reason, 'FULL');

    // 板上只有一个活跃参与者（不是两个都被写了又丢一个）
    const board = await readBoard(boardPath);
    const task = board.tasks[0];
    assert.ok(task);
    const active = task.participants.filter((p) => p.state === 'active');
    assert.equal(active.length, 1, '活跃参与者必须恰好一个');
    assert.equal(task.status, 'in_progress');
    assert.equal(task.revision, 2, '只应发生一次认领变更');
  });
});

test('G2：抢输的一方可以明确 decline（留痕带原因），不会静默消失', async () => {
  await withTempDir(async (dir) => {
    const boardPath = join(dir, 'board.json');
    await createTask(boardPath, { id: 'task-1', subject: '核对验收单', candidates: ['a-1', 'a-2'] });

    await claim(boardPath, 'task-1', 'a-1');
    const after = await decline(boardPath, 'task-1', 'a-2', 'a-1 已经接了，我转去做别的');

    assert.equal(after.declines.length, 1);
    assert.match(after.declines[0]?.reason ?? '', /a-1 已经接了/);
    assert.notEqual(after.status, 'stalled', '有人在做，不该停滞');
  });
});

test('G2：20 路并发认领重复跑 10 次，每次都只有一个赢家', async () => {
  for (let round = 0; round < 10; round += 1) {
    await withTempDir(async (dir) => {
      const boardPath = join(dir, 'board.json');
      await createTask(boardPath, { id: 'task-1', subject: 'x' });

      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => claim(boardPath, 'task-1', `a-${i}`)),
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      assert.equal(ok.length, 1, `第 ${round + 1} 次：应恰好一个成功，实际 ${ok.length}`);

      const board = await readBoard(boardPath);
      const active = board.tasks[0]?.participants.filter((p) => p.state === 'active') ?? [];
      assert.equal(active.length, 1, `第 ${round + 1} 次：活跃参与者应恰好一个`);
    });
  }
});

// ══════════════════════════════════════════════════
// G3：apply_patch 改文件，改动可审查
// ══════════════════════════════════════════════════

test('G3：agent 用补丁改真实文件，改动能被审查（diff 可读）', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'deploy.ts');
    const before = [
      'export function deploy() {',
      '  const host = "staging";',
      '  const retries = 1;',
      '  return { host, retries };',
      '}',
      '',
    ].join('\n');
    await writeFile(filePath, before, 'utf8');

    // agent 提交的补丁：改 host、加 timeout
    const patchText = [
      '*** Begin Patch',
      '*** Update File: deploy.ts',
      '@@ function deploy @@',
      '   const host = "staging";',
      '-  const retries = 1;',
      '+  const retries = 3;',
      '+  const timeoutMs = 30_000;',
      '   return { host, retries };',
      '*** End Patch',
    ].join('\n');

    const parsed = parsePatch(patchText);
    const file = parsed.files[0];
    assert.ok(file);
    const hunks = file.hunks;

    // ① 定位：能在原文件里找到
    assert.equal(locateHunk(before, hunks[0]!), 1, '应定位到 const host 那行');

    // ② 应用到内容
    const applied = applyHunks(before, hunks);
    assert.equal(applied.applied.length, 1);

    const expected = [
      'export function deploy() {',
      '  const host = "staging";',
      '  const retries = 3;',
      '  const timeoutMs = 30_000;',
      '  return { host, retries };',
      '}',
      '',
    ].join('\n');
    assert.equal(applied.content, expected, '应用结果必须逐字符正确');

    // ③ 真的写回文件
    await writeFile(filePath, applied.content, 'utf8');
    assert.equal(await readFile(filePath, 'utf8'), expected);

    // ④ 可审查：diff 能说清改了哪几行
    const diff = renderDiff(hunks);
    assert.match(diff, /-  const retries = 1;/);
    assert.match(diff, /\+  const retries = 3;/);
    assert.match(diff, /\+  const timeoutMs = 30_000;/);
    assert.match(diff, /^@@ function deploy @@/m);
  });
});

test('G3：定位不到时整体失败，不产出半成品文件', async () => {
  await withTempDir(async (dir) => {
    const filePath = join(dir, 'x.ts');
    const before = 'const a = 1;\n';
    await writeFile(filePath, before, 'utf8');

    const hunks = parsePatch([
      '*** Begin Patch',
      '*** Update File: x.ts',
      '@@ 不存在的锚点 @@',
      '-const zzz = 999;',   // 原文里根本没有这一行
      '+const zzz = 1000;',
      '*** End Patch',
    ].join('\n')).files[0]!.hunks;

    assert.throws(() => applyHunks(before, hunks), /无法定位/);
    // 文件没被改动
    assert.equal(await readFile(filePath, 'utf8'), before);
  });
});

test('G3：多个 hunk 重叠时拒绝，不让后一个覆盖前一个', () => {
  const content = ['A', 'B', 'C', 'D'].join('\n');
  const hunks = parsePatch([
    '*** Begin Patch',
    '*** Update File: x.ts',
    ' A',
    '-B',
    '+B1',
    '@@ second @@',
    ' A',
    '-B',
    '+B2',
    '*** End Patch',
  ].join('\n')).files[0]!.hunks;

  assert.equal(hunks.length, 2, '必须有两条 hunk 才能测重叠');
  // 两条都定位到第 0 行开始的 [A,B] → 区间相交
  assert.throws(() => applyHunks(content, hunks), /重叠/);
});

// ══════════════════════════════════════════════════
// G4：装配不溢出、被 @ 必在、watermark 生效
// ══════════════════════════════════════════════════

test('G4：小窗口下 Required（被 @ 那条）必在，预算不溢出', () => {
  const segments: Segment[] = [
    { id: 'tools', kind: 'tools', retention: { kind: 'Required' }, text: 'x'.repeat(200) },
    {
      id: 'mentioned',
      kind: 'mentioned',
      retention: { kind: 'Required' },
      text: 'u-1: @a-1 看下这个',
      seq: 50,
    },
    { id: 'big-summary', kind: 'summary', retention: { kind: 'Optional', priority: 'Commentary' }, text: 'x'.repeat(4000) },
    { id: 'hist-1', kind: 'recent', retention: { kind: 'Historical' }, text: 'x'.repeat(400), age: 9 },
    { id: 'hist-2', kind: 'recent', retention: { kind: 'Historical' }, text: 'x'.repeat(400), age: 1 },
  ];

  const r = assemble({ segments, windowTokens: 800, contextWatermark: 50 });

  assert.equal(r.ok, true);
  assert.ok(r.tokensUsed <= r.budget, `溢出：${r.tokensUsed} > ${r.budget}`);
  assert.ok(r.kept.some((s) => s.id === 'mentioned'), '被 @ 的那条必须在');
  assert.ok(r.kept.some((s) => s.id === 'tools'), '工具清单是 Required，必须在');
  assert.ok(r.evicted.some((s) => s.id === 'big-summary'), '巨大的低优先级段应先被砍');
});

test('G4：watermark 生效——未来的 @ 不进上下文', () => {
  const segments: Segment[] = [
    {
      id: 'past-mention',
      kind: 'mentioned',
      retention: { kind: 'Required' },
      text: 'u-1: @a-1 先看这个',
      seq: 10,
    },
    {
      id: 'future-mention',
      kind: 'mentioned',
      retention: { kind: 'Required' },
      text: 'u-1: @a-1 还有这个',
      seq: 30,
    },
  ];

  const r = assemble({ segments, windowTokens: 8000, contextWatermark: 20 });

  assert.deepEqual(r.kept.map((s) => s.id), ['past-mention']);
  assert.deepEqual(r.notVisible.map((s) => s.id), ['future-mention']);
  assert.equal(r.contextWatermark, 20);
});

test('G4：Required 自己超预算时拒绝装配，不硬塞', () => {
  const segments: Segment[] = [
    { id: 'huge-required', kind: 'mentioned', retention: { kind: 'Required' }, text: 'x'.repeat(40_000) },
  ];
  const r = assemble({ segments, windowTokens: 8000, contextWatermark: 10 });

  assert.equal(r.ok, false);
  assert.equal(r.reason, 'CONTEXT_TOO_SMALL');
  assert.deepEqual(r.kept, []);
});

// ══════════════════════════════════════════════════
// 全链路：一条消息走到"改了文件"
// ══════════════════════════════════════════════════

test('全链路：消息 → 唤醒 → 认领 → 装配 → 决策 → 补丁改文件', async () => {
  await withTempDir(async (dir) => {
    const boardPath = join(dir, 'board.json');
    const filePath = join(dir, 'notes.md');
    await writeFile(filePath, '# 笔记\n\n- 旧条目\n', 'utf8');
    await createTask(boardPath, {
      id: 'task-1',
      subject: '更新笔记',
      acceptance: { kind: 'auto', criteria: 'notes.md 含新条目', judgeId: null },
    });

    const conv: ConversationRef = {
      conversationId: 'c1',
      memberIds: ['u-1', 'a-1'],
      agentIds: ['a-1'],
      isDirect: true,
    };

    // ① 消息进来
    const wakes = routeEvent({
      kind: 'message',
      conversation: conv,
      seq: 1,
      actorId: 'u-1',
      text: '把笔记里的旧条目换掉',
      mentions: [],
    });
    const queue = new WakeQueue();
    queue.enqueue(wakes[0]!);
    assert.ok(queue.takeNext('a-1'));

    // ② agent 看到任务板，决定认领
    const boardBefore = await readBoard(boardPath);
    const task = boardBefore.tasks[0];
    assert.ok(task);

    const claimed = await claim(boardPath, 'task-1', 'a-1');
    assert.equal(claimed.participants[0]?.agentId, 'a-1');

    // ③ 装配
    const asm = assemble({
      segments: [
        { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: '我是笔记助手' },
        { id: 'task', kind: 'pending', retention: { kind: 'Required' }, text: 'task-1 更新笔记' },
        { id: 'msg', kind: 'mentioned', retention: { kind: 'Required' }, text: '把旧条目换掉', seq: 1 },
      ],
      windowTokens: 8000,
      contextWatermark: 1,
    });
    assert.equal(asm.ok, true);

    // ④ 决策：认领 + 说话 + 改文件
    const patchText = [
      '*** Begin Patch',
      '*** Update File: notes.md',
      ' # 笔记',
      ' ',
      '- - 旧条目',
      '+ - 新条目',
      '*** End Patch',
    ].join('\n');
    const hunks = parsePatch(patchText).files[0]!.hunks;
    const before = await readFile(filePath, 'utf8');
    const result = applyHunks(before, hunks);
    await writeFile(filePath, result.content, 'utf8');

    const trace = await runTurn({
      turnId: 'turn-all',
      agentId: 'a-1',
      conversationId: 'c1',
      decision: {
        reason: '认领任务并改文件',
        // 注意：claim 已经把 revision 推进了，所以这里用 claimed.revision；
        // 用认领前的 task.revision 会得到 REVISION_MISMATCH（另一条测试正好验证那个拒绝）
        actions: [
          { type: 'claim', taskId: 'task-1', expectedRevision: claimed.revision },
          { type: 'speak', segments: ['改好了'] },
        ],
      },
      permissions: {
        isConversationMember: true,
        canWriteTasks: true,
        reachableAgents: [],
        taskRevisions: { 'task-1': claimed.revision },
        participatedTasks: ['task-1'],
      },
      drivers: {
        async appendMessages(segments) {
          return segments.map((_, i) => 2 + i);
        },
        applyCursorOps: async () => {},
        async applyTaskOps() {},
      },
      contextWatermark: 1,
    });

    // ⑤ 断言：文件真的变了、trace 记录完整
    assert.equal(trace.state, 'DONE');
    assert.equal(trace.label, 'CLAIM');
    assert.equal(deriveLabel(trace.actions), 'CLAIM');

    const after = await readFile(filePath, 'utf8');
    assert.match(after, /- 新条目/);
    assert.doesNotMatch(after, /旧条目/);
    assert.match(renderDiff(hunks), /^- - 旧条目$/m);
    assert.match(renderDiff(hunks), /^\+ - 新条目$/m);
  });
});

test('全链路：非法动作让整条 turn 被拒，零副作用', async () => {
  await withTempDir(async (dir) => {
    const boardPath = join(dir, 'board.json');
    await createTask(boardPath, { id: 'task-1', subject: 'x' });
    await claim(boardPath, 'task-1', 'a-1');
    const board = await readBoard(boardPath);

    let wroteMessages = false;
    let wroteTasks = false;

    const trace = await runTurn({
      turnId: 'turn-bad',
      agentId: 'a-1',
      conversationId: 'c1',
      decision: {
        reason: '想认领但带错了 revision',
        actions: [
          { type: 'speak', segments: ['我来'] },
          { type: 'claim', taskId: 'task-1', expectedRevision: 999 }, // 错
        ],
      },
      permissions: {
        isConversationMember: true,
        canWriteTasks: true,
        reachableAgents: [],
        taskRevisions: { 'task-1': board.tasks[0]!.revision },
        participatedTasks: ['task-1'],
      },
      drivers: {
        async appendMessages() {
          wroteMessages = true;
          return [1];
        },
        applyCursorOps: async () => {},
        async applyTaskOps() {
          wroteTasks = true;
        },
      },
    });

    assert.equal(trace.state, 'SKIPPED');
    assert.equal(trace.issues[0]?.code, 'REVISION_MISMATCH');
    assert.equal(wroteMessages, false, '预检失败不该写消息');
    assert.equal(wroteTasks, false, '预检失败不该改任务板');
  });
});
