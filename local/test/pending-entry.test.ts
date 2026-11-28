/**
 * 待办条目化测试。
 *
 * ── 为什么要有这一轮 ────────────────────────────────
 *
 * 阶段 B 里 `pendingSet` 是 `number[]`——只记"有这条"。
 * 到了阶段 E4 要判断「反复搁置变成自我认知」，需要：
 *   · 搁置了几次（deferCount）
 *   · 每次为什么搁置（lastReason）
 *   · 什么时候开始搁置（since）
 *
 * 没有这三样，E4 的 `triagePending` 就是**算得对但没人调用**。
 * 本轮把结构升级，同时**必须兼容旧数据**——
 * 否则已有用户的待办会在升级后全部消失。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createConversation,
  defer,
  settle,
  loadCursor,
  normalizePending,
  type PendingEntry,
} from '../src/conversation.js';
import { conversationDir } from '../src/paths.js';
import { triagePending, REPEATED_DEFER_THRESHOLD } from '../src/memory-decay.js';

async function withConv(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-pending-entry-'));
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// ══════════════════════════════════════════════════
// ① 条目化字段
// ══════════════════════════════════════════════════

test('★ 首次 defer 记下 since / deferCount / lastReason', async () => {
  await withConv(async (root) => {
    const now = Date.parse('2026-11-28T10:00:00Z');
    const cursor = await defer(root, 'c1', 'a-1', 7, { reason: '缺要件', now });
    const entry = cursor.pendingSet[0];
    assert.equal(entry?.seq, 7);
    assert.equal(entry?.deferCount, 1);
    assert.equal(entry?.lastReason, '缺要件');
    assert.equal(entry?.since, new Date(now).toISOString());
  });
});

test('★ 再次 defer 累计次数并刷新理由', async () => {
  await withConv(async (root) => {
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 7, { reason: '还是缺要件' });
    const cursor = await defer(root, 'c1', 'a-1', 7, { reason: '人手不够' });
    const entry = cursor.pendingSet[0];
    assert.equal(entry?.deferCount, 3, '三次 defer 要累计');
    assert.equal(entry?.lastReason, '人手不够', '理由要刷新成最近一次');
    assert.equal(cursor.pendingSet.length, 1, '仍然只有一条');
  });
});

test('没给理由时不覆盖已有的理由', async () => {
  await withConv(async (root) => {
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    const cursor = await defer(root, 'c1', 'a-1', 7);
    assert.equal(cursor.pendingSet[0]?.lastReason, '缺要件', '空理由不该清掉已知理由');
    assert.equal(cursor.pendingSet[0]?.deferCount, 2);
  });
});

test('settle 后条目消失', async () => {
  await withConv(async (root) => {
    await defer(root, 'c1', 'a-1', 7);
    const cursor = await settle(root, 'c1', 'a-1', 7);
    assert.deepEqual(cursor.pendingSet, []);
  });
});

// ══════════════════════════════════════════════════
// ② ★ 兼容旧格式（关键）
// ══════════════════════════════════════════════════

test('★ 旧格式 number[] 能被读成条目（升级不丢待办）', async () => {
  await withConv(async (root) => {
    // 手工写一个"旧版"游标文件
    const dir = join(conversationDir(root, 'c1'), 'cursors');
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'a-1.json'),
      JSON.stringify({
        lastReadSeq: 9,
        pendingSet: [3, 5, 5, 8], // 旧格式，还带重复
        updatedAt: '2026-01-01T00:00:00Z',
      }),
    );

    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(
      cursor.pendingSet.map((e) => e.seq),
      [3, 5, 8],
      '顺序稳定、去重',
    );
    for (const entry of cursor.pendingSet) {
      assert.equal(entry.deferCount, 1, '旧条目至少搁置过一次');
      assert.equal(entry.lastReason, '');
      assert.ok(entry.since !== '', '要给一个保守的起始时间');
    }
  });
});

test('normalizePending 容忍各种坏输入', () => {
  assert.deepEqual(normalizePending(null), []);
  assert.deepEqual(normalizePending('x'), []);
  assert.deepEqual(normalizePending([0, -1, 1.5, 'a', null]), []);
  // 混合新旧格式
  const mixed = normalizePending([3, { seq: 5, deferCount: 2, lastReason: 'r', since: 'S' }]);
  assert.deepEqual(mixed.map((e) => e.seq), [3, 5]);
  assert.equal(mixed[1]?.deferCount, 2);
});

test('新格式里非法 deferCount 被纠正为 1', () => {
  const out = normalizePending([{ seq: 4, deferCount: -5 }]);
  assert.equal(out[0]?.deferCount, 1);
});

// ══════════════════════════════════════════════════
// ③ ★ 与 E4 的接线：真实游标能喂给 triagePending
// ══════════════════════════════════════════════════

test('★ 真实游标可以直接喂给 triagePending（E4 与 B 的缺口已补）', async () => {
  await withConv(async (root) => {
    // 搁置三次 → 应转自我认知
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });

    const cursor = await loadCursor(root, 'c1', 'a-1');
    const triage = triagePending(
      cursor.pendingSet.map((e) => ({
        seq: e.seq,
        conversationId: 'c1',
        deferCount: e.deferCount,
        lastReason: e.lastReason,
        since: e.since,
      })),
      { now: Date.now() },
    );

    assert.equal(triage[0]?.disposition, 'PROMOTE_TO_SELF');
    assert.equal(triage[0]?.seq, 7);
  });
});

test('只搁置一次的不转认知', async () => {
  await withConv(async (root) => {
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    const cursor = await loadCursor(root, 'c1', 'a-1');
    const triage = triagePending(
      cursor.pendingSet.map((e) => ({
        seq: e.seq,
        conversationId: 'c1',
        deferCount: e.deferCount,
        lastReason: e.lastReason,
        since: e.since,
      })),
      { now: Date.now() },
    );
    assert.equal(triage[0]?.disposition, 'KEEP');
    assert.ok(REPEATED_DEFER_THRESHOLD > 1);
  });
});

// ══════════════════════════════════════════════════
// ④ 类型
// ══════════════════════════════════════════════════

test('PendingEntry 字段齐全（防止将来少字段导致 E4 静默失效）', () => {
  const e: PendingEntry = { seq: 1, since: 's', deferCount: 1, lastReason: '' };
  assert.deepEqual(Object.keys(e).sort(), ['deferCount', 'lastReason', 'seq', 'since']);
});

test('落盘后读回，条目字段完整', async () => {
  await withConv(async (root) => {
    await defer(root, 'c1', 'a-1', 7, { reason: '缺要件' });
    const raw = JSON.parse(
      await readFile(join(conversationDir(root, 'c1'), 'cursors', 'a-1.json'), 'utf8'),
    ) as { pendingSet: PendingEntry[] };
    assert.equal(raw.pendingSet[0]?.lastReason, '缺要件', '理由必须真的落盘');
  });
});
