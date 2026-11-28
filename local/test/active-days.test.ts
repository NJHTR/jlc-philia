/**
 * 资历的 `activeDays` 来源。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 记忆 §1.5 的资历公式里有 `0.10 × min(1, activeDays / 60)`。
 * 而接口里一直传的是 `{ activeDays: 0 }` —— **"老员工"永远到不了**。
 *
 * ── 两个刻意的实现选择 ────────────────────────────
 *
 * ① **从唤醒记录推，不单独存字段**
 *    唤醒记录本来就是"我什么时候干过事"的完整日志。再存一个 firstSeen
 *    就多了一份可能不一致的真相。
 *
 * ② **按"自然日"算，不按 24 小时倍数**
 *    记忆 §1.5 写的是"自然日数"。人说的"来了三天"跨三个日期，
 *    不是满 72 小时。用 24 小时倍数会把"昨天 23:00 到今天 01:00"
 *    算成 0 天——但人会说那跨了两天。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig, agentPaths, activeDaysOf, firstActivityAt } from '../src/agent-state.js';
import { computeConsolidationLevel } from '../src/memory-ledger.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-active-days-'));
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function writeWakes(root: string, lines: string[]): Promise<void> {
  const dir = agentPaths(root, 'a-1').dir;
  await mkdir(dir, { recursive: true });
  await writeFile(agentPaths(root, 'a-1').wakes, lines.join('\n') + '\n', 'utf8');
}

test('★ 没有唤醒记录 → activeDays = 0（新 agent 不该凭空有资历）', async () => {
  const { root, cleanup } = await setup();
  try {
    assert.equal(await activeDaysOf(root, 'a-1', Date.now()), 0);
    assert.equal(await firstActivityAt(root, 'a-1'), null);
  } finally {
    await cleanup();
  }
});

test('★ 取最早那条的 at（记录是 append-only，第一行就是最早）', async () => {
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, [
      JSON.stringify({ at: '2026-11-01T10:00:00Z', agentId: 'a-1' }),
      JSON.stringify({ at: '2026-11-20T10:00:00Z', agentId: 'a-1' }),
    ]);
    assert.equal(await firstActivityAt(root, 'a-1'), '2026-11-01T10:00:00Z');
  } finally {
    await cleanup();
  }
});

test('★ 按自然日算：同一天 = 0 天', async () => {
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, [JSON.stringify({ at: '2026-11-28T00:10:00Z' })]);
    const now = Date.parse('2026-11-28T23:50:00Z');
    assert.equal(await activeDaysOf(root, 'a-1', now), 0, '同一天不该算一天');
  } finally {
    await cleanup();
  }
});

test('★ 跨日期 = 1 天（哪怕只隔两小时）', async () => {
  // 〔为什么这条重要〕用 (now-started)/86400000 会把这种情况算成 0。
  // 人说的"来了两天"是跨了两个日期。
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, [JSON.stringify({ at: '2026-11-27T23:00:00Z' })]);
    const now = Date.parse('2026-11-28T01:00:00Z');
    assert.equal(await activeDaysOf(root, 'a-1', now), 1);
  } finally {
    await cleanup();
  }
});

test('10 天前的记录 → 10', async () => {
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, [JSON.stringify({ at: '2026-11-18T12:00:00Z' })]);
    const now = Date.parse('2026-11-28T12:00:00Z');
    assert.equal(await activeDaysOf(root, 'a-1', now), 10);
  } finally {
    await cleanup();
  }
});

test('坏时间戳不崩，返回 0', async () => {
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, [JSON.stringify({ at: '不是时间' })]);
    assert.equal(await activeDaysOf(root, 'a-1', Date.now()), 0);
  } finally {
    await cleanup();
  }
});

test('坏 JSON 行不崩，返回 null / 0', async () => {
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, ['{ 这不是 JSON']);
    assert.equal(await firstActivityAt(root, 'a-1'), null);
    assert.equal(await activeDaysOf(root, 'a-1', Date.now()), 0);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★ 接进资历公式
// ══════════════════════════════════════════════════

test('★ activeDays 真的影响资历（60 天贡献 0.10）', async () => {
  const empty = { version: 1, entries: [] };
  const young = computeConsolidationLevel(empty, { activeDays: 0 });
  const veteran = computeConsolidationLevel(empty, { activeDays: 60 });
  assert.equal(young.level, 0);
  assert.ok(Math.abs(veteran.level - 0.1) < 1e-9);
  // 单靠天数到不了"老员工"（>0.6）——这是公式的意图：资历主要看积累
  assert.equal(veteran.band, '新人');
});

test('★ 端到端：唤醒记录里的天数传给资历', async () => {
  const { root, cleanup } = await setup();
  try {
    await writeWakes(root, [JSON.stringify({ at: '2026-11-18T00:00:00Z' })]);
    const days = await activeDaysOf(root, 'a-1', Date.parse('2026-11-28T00:00:00Z'));
    assert.equal(days, 10);

    const level = computeConsolidationLevel({ version: 1, entries: [] }, { activeDays: days });
    // 10/60 * 0.1 ≈ 0.0167
    assert.ok(Math.abs(level.level - 0.1 * (10 / 60)) < 1e-9);
  } finally {
    await cleanup();
  }
});
