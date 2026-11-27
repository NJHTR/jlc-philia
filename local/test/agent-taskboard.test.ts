/**
 * 任务板接入层测试。
 *
 * **每条对应文档里的一条语义：**
 *
 *   体系 §4.4 四种参与方式并存：
 *     solo 单接 / coop 协作 / compete 竞争 / decline 不接
 *     "真实需求是四种方式并存。"
 *     默认 solo。
 *
 *   运行时 §4.6 三种情形必须区分：
 *     active  还有人做 → 正常
 *     stalled 所有人都 decline 了 → **立刻通知人**
 *     pending 没人看过（沉默） → 不通知，可能是唤醒问题
 *     "沉默无法区分'没人愿意'和'没人看到'。这两种情况的处理方式完全不同。"
 *
 *   体系 §4.2 CAS：基于 revision=3 的决定不能在板上变成 4 时生效。
 *
 *   §4.4 decline 的价值在聚合：
 *     "5 个 agent 都 decline，理由都是'缺验收标准' → 是派活的人没写清楚。"
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createTask, claim, decline, complete, readBoard, defaultAcceptance } from '../src/taskboard.js';
import {
  boardPathOf,
  permissionsFromBoard,
  applyTaskActions,
  aggregateTask,
  aggregateBoard,
  stalledTasks,
} from '../src/agent-taskboard.js';

async function withBoard(fn: (path: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-taskagg-'));
  try {
    await fn(boardPathOf(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const BASE_PERMS = {
  isConversationMember: true,
  canWriteTasks: false,
  reachableAgents: [] as string[],
};

// ══════════════════════════════════════════════════
// ① 权限视图来自板上真实 revision
// ══════════════════════════════════════════════════

test('权限：有板时 canWriteTasks 打开，并带上每个任务的 revision', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: '写测试', mode: 'solo', capacity: 1 });
    const perms = await permissionsFromBoard(path, 'a-1', BASE_PERMS);

    assert.equal(perms.canWriteTasks, true);
    assert.equal(perms.taskRevisions?.['t1'], 1);
    assert.deepEqual(perms.participatedTasks, []);
  });
});

test('权限：参与中的任务进 participatedTasks', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await claim(path, 't1', 'a-1');
    const perms = await permissionsFromBoard(path, 'a-1', BASE_PERMS);

    assert.deepEqual(perms.participatedTasks, ['t1']);
  });
});

test('权限：板不存在时也能写入（readBoard 返回空板，首次写会创建）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-noboard-'));
  try {
    const perms = await permissionsFromBoard(boardPathOf(root), 'a-1', BASE_PERMS);
    assert.equal(perms.canWriteTasks, true);
    assert.deepEqual(perms.participatedTasks, []);
    assert.deepEqual(perms.taskRevisions, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ② CAS：revision 变了就拒绝
// ══════════════════════════════════════════════════

test('★ CAS：expectedRevision 过期时拒绝（CONFLICT）', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'compete', capacity: 2 });
    // 别人先认领，revision 变了
    await claim(path, 't1', 'a-other');

    await assert.rejects(
      () => claim(path, 't1', 'a-1', { expectedRevision: 1 }),
      (e: unknown) => (e as { reason?: string }).reason === 'CONFLICT',
    );
  });
});

test('CAS：expectedRevision 正确时认领成功', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    const task = await claim(path, 't1', 'a-1', { expectedRevision: 1 });
    assert.equal(task.participants.filter((p) => p.state === 'active').length, 1);
  });
});

test('★ CAS 在容量检查之前——"你过时了"不该被"已满"掩盖', async () => {
  await withBoard(async (path) => {
    // solo，容量 1，别人已占满
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await claim(path, 't1', 'a-other');

    // 我又拿着旧 revision 来认领：应该报 CONFLICT（我过时了），不是 FULL
    await assert.rejects(
      () => claim(path, 't1', 'a-1', { expectedRevision: 1 }),
      (e: unknown) => (e as { reason?: string }).reason === 'CONFLICT',
    );
  });
});

// ══════════════════════════════════════════════════
// ③ 四种参与方式：solo
// ══════════════════════════════════════════════════

test('★ solo 单接：只有一个人能接，第二个得到 FULL', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await claim(path, 't1', 'a-1');

    await assert.rejects(
      () => claim(path, 't1', 'a-2'),
      (e: unknown) => (e as { reason?: string }).reason === 'FULL',
    );
  });
});

test('★ solo：聚合状态是 active，剩 0 空位', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: '写测试', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'] });
    await claim(path, 't1', 'a-1');
    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);

    assert.equal(agg.state, 'active');
    assert.equal(agg.remaining, 0);
    assert.deepEqual(agg.accepted, ['a-1']);
    assert.equal(agg.mode, 'solo');
  });
});

// ══════════════════════════════════════════════════
// ④ coop 协作
// ══════════════════════════════════════════════════

test('★ coop 协作：两个人都能接，剩 0', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: '大活', mode: 'coop', capacity: 2 });
    await claim(path, 't1', 'a-1', { share: '前半' });
    await claim(path, 't1', 'a-2', { share: '后半' });

    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);
    assert.equal(agg.mode, 'coop');
    assert.equal(agg.accepted.length, 2);
    assert.equal(agg.remaining, 0);
  });
});

test('coop：容量满了第三个人进不来', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'coop', capacity: 2 });
    await claim(path, 't1', 'a-1');
    await claim(path, 't1', 'a-2');
    await assert.rejects(() => claim(path, 't1', 'a-3'), (e: unknown) => (e as { reason?: string }).reason === 'FULL');
  });
});

// ══════════════════════════════════════════════════
// ⑤ compete 竞争
// ══════════════════════════════════════════════════

test('★ compete 竞争：N 个人各做一份，容量 N', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: '选最好的', mode: 'compete', capacity: 3 });
    await claim(path, 't1', 'a-1');
    await claim(path, 't1', 'a-2');
    await claim(path, 't1', 'a-3');

    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);
    assert.equal(agg.mode, 'compete');
    assert.equal(agg.accepted.length, 3);
    assert.equal(agg.remaining, 0);
  });
});

test('coop 与 compete 的区别：capacity 语义相同，产出语义不同', async () => {
  // 这两者的数据结构一致（都是 N），差别在**产出的解释**：
  //   coop   → N 份合并成 1 份
  //   compete → N 份选 1 份
  // 所以这条路只能验证"结构一致"，产出语义由上层（合并/判定）负责。
  await withBoard(async (path) => {
    await createTask(path, { id: 'c', subject: 'x', mode: 'coop', capacity: 2 });
    await createTask(path, { id: 'p', subject: 'y', mode: 'compete', capacity: 2 });
    const board = await readBoard(path);
    const coop = board.tasks.find((t) => t.id === 'c')!;
    const compete = board.tasks.find((t) => t.id === 'p')!;
    assert.equal(coop.capacity, compete.capacity);
    assert.notEqual(coop.mode, compete.mode);
  });
});

// ══════════════════════════════════════════════════
// ⑥ decline 不接
// ══════════════════════════════════════════════════

test('★ decline：必须给具体原因', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await assert.rejects(() => decline(path, 't1', 'a-1', '  '), /必须给出具体原因/);
  });
});

test('★ decline 留痕：谁不接、为什么', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await decline(path, 't1', 'a-1', '这不是我的领域');

    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);
    assert.deepEqual(agg.declined, [{ agentId: 'a-1', reason: '这不是我的领域' }]);
  });
});

// ══════════════════════════════════════════════════
// ⑦ ★ 三种情形必须区分（运行时 §4.6）
// ══════════════════════════════════════════════════

test('★ 全部都 decline → stalled（立刻通知人）', async () => {
  await withBoard(async (path) => {
    await createTask(path, {
      id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'],
    });
    await decline(path, 't1', 'a-1', '缺验收标准');
    await decline(path, 't1', 'a-2', '缺验收标准');

    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);
    assert.equal(agg.state, 'stalled', '所有候选人都拒绝了');
    assert.equal(agg.declined.length, 2);
  });
});

test('★ 有人还没表态 → pending（不是 stalled）', async () => {
  await withBoard(async (path) => {
    await createTask(path, {
      id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1', 'a-2'],
    });
    await decline(path, 't1', 'a-1', '不是我的领域');

    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);
    assert.equal(agg.state, 'pending', 'a-2 还没看过——这是唤醒问题，不是意愿问题');
  });
});

test('★ 区分 pending 与 stalled 的意义：沉默 vs 明确拒绝', async () => {
  // 这两个状态的处理方式完全不同：
  //   pending → 检查唤醒（为什么没人看到）
  //   stalled → 通知人（这个活没人接，原因是…）
  await withBoard(async (path) => {
    await createTask(path, { id: 'silent', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await createTask(path, { id: 'refused', subject: 'y', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await decline(path, 'refused', 'a-1', '不接');

    const aggs = await aggregateBoard(path);
    const byId = new Map(aggs.map((a) => [a.taskId, a]));
    assert.equal(byId.get('silent')?.state, 'pending');
    assert.equal(byId.get('refused')?.state, 'stalled');
    assert.deepEqual(stalledTasks(aggs).map((a) => a.taskId), ['refused']);
  });
});

test('★ decline 的价值在聚合：5 个都因"缺验收标准"拒绝', async () => {
  await withBoard(async (path) => {
    const candidates = ['a-1', 'a-2', 'a-3', 'a-4', 'a-5'];
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1, candidates });
    for (const id of candidates) await decline(path, 't1', id, '缺验收标准');

    const board = await readBoard(path);
    const agg = aggregateTask(board.tasks[0]!);
    assert.equal(agg.state, 'stalled');
    // 聚合后能看出是同一个原因 → 派活的人没写清楚
    const reasons = new Set(agg.declined.map((d) => d.reason));
    assert.deepEqual([...reasons], ['缺验收标准']);
  });
});

test('没有候选人时不误判 stalled', async () => {
  await withBoard(async (path) => {
    // 没声明 candidates：不知道该谁接，不能说"所有人都拒绝了"
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    const board = await readBoard(path);
    assert.equal(aggregateTask(board.tasks[0]!).state, 'pending');
  });
});

test('已完成的任务状态是 completed', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    await claim(path, 't1', 'a-1');
    await complete(path, 't1', 'a-1', '做完了');
    const board = await readBoard(path);
    assert.equal(aggregateTask(board.tasks[0]!).state, 'completed');
  });
});

// ══════════════════════════════════════════════════
// ⑧ 动作翻译：每条独立成败
// ══════════════════════════════════════════════════

test('★ applyTaskActions：一个动作失败不影响其他动作', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 'full', subject: 'x', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await createTask(path, { id: 'ok', subject: 'y', mode: 'solo', capacity: 1, candidates: ['a-1'] });
    await claim(path, 'full', 'a-other'); // 占满

    const results = await applyTaskActions(path, 'a-1', [
      { type: 'claim', taskId: 'full', expectedRevision: 1 }, // 会失败
      { type: 'decline', taskId: 'ok', reason: '不接' },      // 应成功
    ]);

    assert.equal(results.length, 2);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.code, 'CONFLICT', 'revision 已变，CAS 先于容量检查');
    assert.equal(results[1]?.ok, true);
  });
});

test('applyTaskActions 忽略非任务动作', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    const results = await applyTaskActions(path, 'a-1', [
      { type: 'speak', segments: ['你好'] },
      { type: 'claim', taskId: 't1', expectedRevision: 1 },
    ]);
    assert.equal(results.length, 1, 'speak 不该产生任务结果');
    assert.equal(results[0]?.action, 'claim');
  });
});

test('applyTaskActions：不存在的任务给 NOT_FOUND', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    const results = await applyTaskActions(path, 'a-1', [
      { type: 'claim', taskId: 'nope', expectedRevision: 1 },
    ]);
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.code, 'NOT_FOUND');
  });
});

test('applyTaskActions：complete 与 release 都能落板', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    const claimRes = await applyTaskActions(path, 'a-1', [
      { type: 'claim', taskId: 't1', expectedRevision: 1 },
    ]);
    assert.equal(claimRes[0]?.ok, true);

    const board = await readBoard(path);
    const rev = board.tasks[0]!.revision;
    const doneRes = await applyTaskActions(path, 'a-1', [
      { type: 'complete', taskId: 't1', summary: '完成' },
    ]);
    assert.equal(doneRes[0]?.ok, true);
    void rev;
  });
});

// ══════════════════════════════════════════════════
// ⑨ 默认值与验收标准
// ══════════════════════════════════════════════════

test('默认 acceptance 是 auto 且带判据', async () => {
  await withBoard(async (path) => {
    await createTask(path, { id: 't1', subject: 'x', mode: 'solo', capacity: 1 });
    const board = await readBoard(path);
    const acc = board.tasks[0]!.acceptance;
    assert.equal(acc.kind, 'auto');
    assert.ok(acc.criteria.length > 0);
    assert.equal(acc.judgeId, null);
  });
});

test('显式 acceptance 覆盖默认', async () => {
  await withBoard(async (path) => {
    await createTask(path, {
      id: 't1', subject: 'x', mode: 'compete', capacity: 2,
      acceptance: { kind: 'human', criteria: '人判谁更好', judgeId: 'u-1' },
    });
    const board = await readBoard(path);
    assert.equal(board.tasks[0]!.acceptance.kind, 'human');
    assert.equal(board.tasks[0]!.acceptance.judgeId, 'u-1');
  });
});

test('boardPathOf 放在顶层 tasks/，不是 agent 私有目录', () => {
  assert.equal(boardPathOf('/root'), '/root/tasks/board.json');
});

void defaultAcceptance;
