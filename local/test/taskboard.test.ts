/**
 * 任务板测试。
 *
 * 重点不是"能认领"，而是三件容易做错的事：
 *   ① **并发认领**：20 路并发抢同一 solo 任务，只能有 1 个成功。
 *      这是实验实测过的失败点——两个写者基于同一快照写回，后写的把先写的抹掉。
 *   ② **不丢更新**：20 路并发写不同任务，boardRevision 必须递增 20，且每个改动都在。
 *   ③ **租约语义**：过期可被接管；续期不改 revision（否则心跳会让别人的 revision 失效）。
 *
 * 并发测试必须重复跑：概率性 bug 单次跑必然漏（运行时 §8.3）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  readBoard,
  createTask,
  claim,
  decline,
  complete,
  renewLease,
  release,
  TaskBoardError,
} from '../src/taskboard.js';

async function withBoard(fn: (boardPath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'jlc-tb-'));
  try {
    await fn(join(dir, 'board.json'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function reasonOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof TaskBoardError) return e.reason;
    return `OTHER:${String(e)}`;
  }
  return 'NO_ERROR';
}

// ── 基本 ────────────────────────────────────────────

test('创建任务：默认 solo、capacity 1、revision 1、boardRevision 1', async () => {
  await withBoard(async (p) => {
    const t = await createTask(p, { id: 't1', subject: '做点事' });
    assert.equal(t.mode, 'solo');
    assert.equal(t.capacity, 1);
    assert.equal(t.revision, 1);
    assert.equal(t.status, 'pending');

    const board = await readBoard(p);
    assert.equal(board.boardRevision, 1);
  });
});

test('创建任务：solo 带 capacity 2 应当拒绝', async () => {
  await withBoard(async (p) => {
    await assert.rejects(() => createTask(p, { id: 't1', subject: 'x', capacity: 2 }), /solo.*capacity/);
  });
});

test('创建任务：同 id 重复创建报 CONFLICT', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });
    assert.equal(await reasonOf(() => createTask(p, { id: 't1', subject: 'y' })), 'CONFLICT');
  });
});

// ── 容量 ────────────────────────────────────────────

test('solo：第二个认领报 FULL', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });
    await claim(p, 't1', 'a1');
    assert.equal(await reasonOf(() => claim(p, 't1', 'a2')), 'FULL');
  });
});

test('coop：容量 3，三个都能认领，第四个 FULL', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x', mode: 'coop', capacity: 3 });
    await claim(p, 't1', 'a1', { share: 'part-1' });
    await claim(p, 't1', 'a2', { share: 'part-2' });
    await claim(p, 't1', 'a3', { share: 'part-3' });
    assert.equal(await reasonOf(() => claim(p, 't1', 'a4')), 'FULL');

    const t = (await readBoard(p)).tasks[0];
    assert.equal(t?.participants.filter((x) => x.state === 'active').length, 3);
    assert.deepEqual(t?.participants.map((x) => x.share), ['part-1', 'part-2', 'part-3']);
  });
});

test('compete：容量 2，两个各留一份产出', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x', mode: 'compete', capacity: 2 });
    await claim(p, 't1', 'a1');
    await claim(p, 't1', 'a2');
    assert.equal(await reasonOf(() => claim(p, 't1', 'a3')), 'FULL');

    await complete(p, 't1', 'a1', 'out/a1');
    const t = (await readBoard(p)).tasks[0];
    const a1 = t?.participants.find((x) => x.agentId === 'a1');
    assert.equal(a1?.resultRef, 'out/a1');
  });
});

test('同一 agent 重复认领：幂等成功，不占两个名额', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });
    await claim(p, 't1', 'a1');
    const t = await claim(p, 't1', 'a1');
    assert.equal(t.participants.length, 1);
  });
});

// ── 依赖 ────────────────────────────────────────────

test('blockedBy 未完成时认领报 BLOCKED；完成后可认领', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 'dep', subject: '前置' });
    await createTask(p, { id: 't1', subject: '后续', blockedBy: ['dep'] });

    assert.equal(await reasonOf(() => claim(p, 't1', 'a1')), 'BLOCKED');

    await claim(p, 'dep', 'a1');
    await complete(p, 'dep', 'a1');
    await claim(p, 't1', 'a1');

    const t = (await readBoard(p)).tasks.find((x) => x.id === 't1');
    assert.equal(t?.status, 'in_progress');
  });
});

// ── decline / stalled ────────────────────────────────

test('decline：留痕并带原因；空原因拒绝', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });
    const t = await decline(p, 't1', 'a1', '这不是我的领域');
    assert.equal(t.declines.length, 1);
    assert.equal(t.declines[0]?.reason, '这不是我的领域');

    await assert.rejects(() => decline(p, 't1', 'a2', '   '), /必须给出具体原因/);
  });
});

test('decline：所有候选人都 decline 后变 stalled', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x', candidates: ['a1', 'a2'] });

    let t = await decline(p, 't1', 'a1', '缺验收标准');
    assert.equal(t.status, 'pending', '还有 a2 没表态，不该 stalled');

    t = await decline(p, 't1', 'a2', '缺验收标准');
    assert.equal(t.status, 'stalled', '全员 decline 应 stalled');
  });
});

test('decline：有人已认领时不会变 stalled', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x', mode: 'coop', capacity: 2, candidates: ['a1', 'a2'] });
    await claim(p, 't1', 'a1');
    const t = await decline(p, 't1', 'a2', '忙');
    assert.notEqual(t.status, 'stalled');
  });
});

// ── 租约 ────────────────────────────────────────────

test('租约：认领写入 leaseUntil；续期不改 revision', async () => {
  await withBoard(async (p) => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    await createTask(p, { id: 't1', subject: 'x' });
    const claimed = await claim(p, 't1', 'a1', { leaseMs: 60_000, now });
    assert.equal(claimed.participants[0]?.leaseUntil, new Date(now + 60_000).toISOString());

    const before = claimed.revision;
    const renewed = await renewLease(p, 't1', 'a1', 120_000, now + 10_000);
    assert.equal(renewed.revision, before, '续期不应改 revision');
    assert.equal(
      renewed.participants[0]?.leaseUntil,
      new Date(now + 130_000).toISOString(),
      '租约应延长',
    );
  });
});

test('租约：过期后可被他人接管，原持有者标 abandoned', async () => {
  await withBoard(async (p) => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    await createTask(p, { id: 't1', subject: 'x' });

    await claim(p, 't1', 'a1', { leaseMs: 1_000, now: t0 });
    // 未过期时抢不到
    assert.equal(await reasonOf(() => claim(p, 't1', 'a2', { now: t0 + 500 })), 'FULL');

    // 过期后 a2 可以接管
    const t = await claim(p, 't1', 'a2', { now: t0 + 2_000, leaseMs: 60_000 });
    const a1 = t.participants.find((x) => x.agentId === 'a1');
    const a2 = t.participants.find((x) => x.agentId === 'a2');
    assert.equal(a1?.state, 'abandoned');
    assert.equal(a2?.state, 'active');
  });
});

test('release：腾出名额，任务回到 pending', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });
    await claim(p, 't1', 'a1');
    const t = await release(p, 't1', 'a1');
    assert.equal(t.status, 'pending');
    const a1 = t.participants.find((x) => x.agentId === 'a1');
    assert.equal(a1?.state, 'abandoned');

    await claim(p, 't1', 'a2');
  });
});

// ── 并发（核心） ────────────────────────────────────

test('并发认领：20 路抢同一 solo 任务，只有 1 个成功', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });

    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => claim(p, 't1', `a${i}`)),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const full = results.filter(
      (r) => r.status === 'rejected' && r.reason instanceof TaskBoardError && r.reason.reason === 'FULL',
    );

    assert.equal(ok.length, 1, `应恰好 1 个成功，实际 ${ok.length}`);
    assert.equal(full.length, 19, `其余 19 个应为 FULL，实际 ${full.length}`);

    const board = await readBoard(p);
    const t = board.tasks[0];
    assert.equal(t?.participants.filter((x) => x.state === 'active').length, 1);
  });
});

test('并发认领：20 路重复跑 20 次，每次都只有 1 个成功（稳定性）', async () => {
  for (let round = 0; round < 20; round += 1) {
    await withBoard(async (p) => {
      await createTask(p, { id: 't1', subject: 'x' });
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => claim(p, 't1', `a${i}`)),
      );
      const ok = results.filter((r) => r.status === 'fulfilled');
      assert.equal(ok.length, 1, `第 ${round + 1} 次：应 1 个成功，实际 ${ok.length}`);
    });
  }
});

test('并发写：20 路并发创建不同任务，boardRevision 递增 20 且无丢失', async () => {
  await withBoard(async (p) => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => createTask(p, { id: `t${i}`, subject: `任务 ${i}` })),
    );

    const board = await readBoard(p);
    assert.equal(board.tasks.length, 20, '20 个任务都应存在，不能丢更新');
    assert.equal(board.boardRevision, 20, 'boardRevision 应恰好 +20');

    const ids = board.tasks.map((t) => t.id).sort();
    assert.deepEqual(ids, Array.from({ length: 20 }, (_, i) => `t${i}`).sort());
  });
});

test('并发写：20 路并发对不同任务认领，全部生效且 revision 各自 +1', async () => {
  await withBoard(async (p) => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => createTask(p, { id: `t${i}`, subject: `任务 ${i}` })),
    );
    const beforeRev = (await readBoard(p)).boardRevision;

    await Promise.all(Array.from({ length: 20 }, (_, i) => claim(p, `t${i}`, 'a1')));

    const board = await readBoard(p);
    assert.equal(board.boardRevision, beforeRev + 20, 'boardRevision 应 +20');
    for (const t of board.tasks) {
      assert.equal(t.status, 'in_progress', `${t.id} 应被认领`);
      assert.equal(t.revision, 2, `${t.id} 的 revision 应 +1`);
    }
  });
});

test('并发写：20 路重复跑 10 次，tasks 数量与 boardRevision 始终一致', async () => {
  for (let round = 0; round < 10; round += 1) {
    await withBoard(async (p) => {
      await Promise.all(
        Array.from({ length: 20 }, (_, i) => createTask(p, { id: `t${i}`, subject: 'x' })),
      );
      const board = await readBoard(p);
      assert.equal(
        board.tasks.length,
        20,
        `第 ${round + 1} 次：应有 20 个任务，实际 ${board.tasks.length}`,
      );
      assert.equal(board.boardRevision, 20, `第 ${round + 1} 次：boardRevision 应为 20`);
    });
  }
});

// ── 边界 ────────────────────────────────────────────

test('不存在的任务：claim / decline / complete 都报 NOT_FOUND', async () => {
  await withBoard(async (p) => {
    assert.equal(await reasonOf(() => claim(p, 'nope', 'a1')), 'NOT_FOUND');
    assert.equal(await reasonOf(() => decline(p, 'nope', 'a1', 'x')), 'NOT_FOUND');
    assert.equal(await reasonOf(() => complete(p, 'nope', 'a1')), 'NOT_FOUND');
  });
});

test('空任务板：readBoard 返回 boardRevision 0 与空数组', async () => {
  await withBoard(async (p) => {
    const board = await readBoard(p);
    assert.equal(board.boardRevision, 0);
    assert.deepEqual(board.tasks, []);
  });
});

test('非参与者不能 complete', async () => {
  await withBoard(async (p) => {
    await createTask(p, { id: 't1', subject: 'x' });
    await claim(p, 't1', 'a1');
    assert.equal(await reasonOf(() => complete(p, 't1', 'a2')), 'CONFLICT');
  });
});
