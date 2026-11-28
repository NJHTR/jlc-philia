/**
 * `pendingSet`（稍后回）测试。
 *
 * 依据：协作 §5.2「两个私有指针」、§5.3「沉默是默认」。
 *
 * ── 本轮要钉住的语义 ──────────────────────────────
 *
 *   ① **`defer` 真的落地**：agent 说"稍后回"，游标里必须留下那条消息。
 *      改之前它只是被记进 outbox，游标完全没变——"稍后回"是个空话。
 *
 *   ② **`settle` 真的移除**：处理完要能清掉，否则永远堆积。
 *
 *   ③ **幂等**：同一条 defer 两次，不能出现两份。
 *
 *   ④ ★ **没有"超时强制回复"**：这是文档红线（§5.3「'不回'是合法终态，不是失败」）。
 *      所以要有一条测试**证明** defer 之后的条目不会因为时间流逝而被自动清掉或
 *      自动转成发言。这条测试存在的意义是防止后来者加"自动回"。
 *
 *   ⑤ ★ **装配要给实质内容**：不是 `seq 47, 88`，而是"谁说的、说了什么、多久以前"。
 *      只给 seq，agent 无从判断"挑哪条"，只能再花一次工具调用去读。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig } from '../src/agent-state.js';
import {
  createConversation,
  loadCursor,
  defer,
  settle,
  markRead,
} from '../src/conversation.js';
import { appendMessage } from '../src/message.js';
import { collectSegments, humanAge } from '../src/agent-chat.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-pending-'));
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ① defer 落地
// ══════════════════════════════════════════════════

test('★ defer 之后游标里真的有这条（改之前是空话）', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '帮我看下' });
    const cursor = await defer(root, 'c1', 'a-1', m.seq);
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), [m.seq]);

    // 重新读一遍，确认落盘了而不是只在内存里
    const reloaded = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(reloaded.pendingSet.map((e) => e.seq), [m.seq], '必须持久化');
  } finally {
    await cleanup();
  }
});

test('★ defer 幂等：同一条两次不出两份', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    await defer(root, 'c1', 'a-1', m.seq);
    await defer(root, 'c1', 'a-1', m.seq);
    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), [m.seq]);
  } finally {
    await cleanup();
  }
});

test('defer 多条：按 seq 升序排列', async () => {
  const { root, cleanup } = await setup();
  try {
    const a = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'a' });
    const b = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'b' });
    await defer(root, 'c1', 'a-1', b.seq);
    await defer(root, 'c1', 'a-1', a.seq);
    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), [a.seq, b.seq], '顺序稳定才好读');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② settle 移除
// ══════════════════════════════════════════════════

test('settle 之后从待办里消失', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    await defer(root, 'c1', 'a-1', m.seq);
    const cursor = await settle(root, 'c1', 'a-1', m.seq);
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), []);
  } finally {
    await cleanup();
  }
});

test('settle 不存在的 seq 是空操作（不抛）', async () => {
  const { root, cleanup } = await setup();
  try {
    await assert.doesNotReject(settle(root, 'c1', 'a-1', 999));
    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), []);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ 「已读 ≠ 已处理」
// ══════════════════════════════════════════════════

test('★ markRead 不清空 pendingSet（已读不等于已处理）', async () => {
  const { root, cleanup } = await setup();
  try {
    const a = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'a' });
    const b = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'b' });
    await defer(root, 'c1', 'a-1', a.seq);
    await markRead(root, 'c1', 'a-1', b.seq);

    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.equal(cursor.lastReadSeq, b.seq, '已读前进');
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), [a.seq], '但待办还在——看到了不代表处理了');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ ★ 没有"超时强制回复"
// ══════════════════════════════════════════════════

test('★ 时间流逝不会让待办消失（禁止超时强制回复）', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '很久以前的' });
    await defer(root, 'c1', 'a-1', m.seq);

    // 把游标文件的 updatedAt 改到 30 天前，模拟"很久没动"
    const { readFile, writeFile } = await import('node:fs/promises');
    // 用真实的布局函数算路径——手拼路径会在目录约定变时静默失效
    const { conversationDir } = await import('../src/paths.js');
    const cursorFile = join(conversationDir(root, 'c1'), 'cursors', 'a-1.json');
    const raw = JSON.parse(await readFile(cursorFile, 'utf8')) as Record<string, unknown>;
    raw['updatedAt'] = new Date(Date.now() - 30 * 86_400_000).toISOString();
    await writeFile(cursorFile, JSON.stringify(raw, null, 2) + '\n');

    const cursor = await loadCursor(root, 'c1', 'a-1');
    assert.deepEqual(cursor.pendingSet.map((e) => e.seq), [m.seq],
      '30 天后它还在——文档说沉默是合法终态，不许靠超时清空',
    );
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑤ ★ 装配给实质内容
// ══════════════════════════════════════════════════

test('★ 装配的 pending 段含"谁说的 + 说了什么 + 多久以前"', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '帮我查一下验收单' });
    await defer(root, 'c1', 'a-1', m.seq);

    const segments = await collectSegments(root, 'c1', { seq: m.seq, source: 'MESSAGE' }, 'a-1');
    const pending = segments.find((s) => s.id === 'pending');
    assert.ok(pending !== undefined, '必须有待办段');
    assert.match(pending.text, /u-1/, '要能看到是谁说的');
    assert.match(pending.text, /验收单/, '要能看到说了什么');
    assert.match(pending.text, /前|刚刚/, '要能看到多久以前');
  } finally {
    await cleanup();
  }
});

test('★ pending 段明确说"不处理也是合法的"（防止变相逼它回）', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    await defer(root, 'c1', 'a-1', m.seq);

    const segments = await collectSegments(root, 'c1', { seq: m.seq, source: 'MESSAGE' }, 'a-1');
    const pending = segments.find((s) => s.id === 'pending');
    assert.ok(pending !== undefined);
    assert.match(pending.text, /不处理也是合法/, '必须留出口，否则等于软强制');
  } finally {
    await cleanup();
  }
});

test('没有待办时不产生 pending 段', async () => {
  const { root, cleanup } = await setup();
  try {
    const m = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: 'x' });
    const segments = await collectSegments(root, 'c1', { seq: m.seq, source: 'MESSAGE' }, 'a-1');
    assert.equal(segments.find((s) => s.id === 'pending'), undefined);
  } finally {
    await cleanup();
  }
});

test('待办超过 10 条时截断并说明还有多少', async () => {
  const { root, cleanup } = await setup();
  try {
    let last = 0;
    for (let i = 0; i < 13; i += 1) {
      const m = await appendMessage(root, 'c1', {
        actorId: 'u-1',
        kind: 'text',
        text: `第 ${i} 条`,
      });
      await defer(root, 'c1', 'a-1', m.seq);
      last = m.seq;
    }
    const segments = await collectSegments(root, 'c1', { seq: last, source: 'MESSAGE' }, 'a-1');
    const pending = segments.find((s) => s.id === 'pending');
    assert.ok(pending !== undefined);
    assert.match(pending.text, /另有 3 条/, '13 条里列 10 条，剩 3 条要说明');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑥ humanAge
// ══════════════════════════════════════════════════

test('humanAge 把人话时间算对', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  assert.equal(humanAge('2026-11-28T11:59:30Z', now), '刚刚');
  assert.equal(humanAge('2026-11-28T11:30:00Z', now), '30 分钟前');
  assert.equal(humanAge('2026-11-28T09:00:00Z', now), '3 小时前');
  assert.equal(humanAge('2026-11-25T12:00:00Z', now), '3 天前');
  assert.equal(humanAge('不是时间', now), '时间未知');
});
