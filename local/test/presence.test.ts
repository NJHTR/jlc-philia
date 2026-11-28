/**
 * 阶段 C：唤醒时提供他人上下文（让沉默变得理性）。
 *
 * 依据：
 *   · 协作 §5.7「没有发言人、没有轮次、没有抢麦……撞话是特性」
 *   · 协作 §17 #1 否决「中央调度器决定谁说话」——群里五个人不会因为多一个人就崩，
 *     因为每个人本来就独立跑着
 *   · 运行时 §3.2 唤醒记录样例里 `skippedReason: "别人在对话，与我无关"`
 *     —— 这句证明设计**预期** agent 会因"别人在场"而沉默
 *
 * ── 本组测试要钉住两件事 ──────────────────────────
 *
 * ① **事实是齐的**：对着谁、还有谁被叫醒、刚才谁说过话。
 *    缺任何一条，"沉默"都不是理性选择——它只是不知道。
 *
 * ② ★ **事实不是规则**：上下文里不许出现"你应该""如果你是第二个"
 *    "最多一人回复"这类指令。这是本阶段最容易走偏的地方——
 *    一旦写规则，就成了被否决的中央调度器。
 *    这条测试存在的意义就是防止后来者"顺手加个规则"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { routeEvent, mergeWakeForTest, type WakeRequest } from '../src/wake.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';
import { collectSegments } from '../src/agent-chat.js';

async function setup(agentIds: string[] = ['a-1', 'a-2']): Promise<{
  root: string;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-presence-'));
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    ...agentIds.map((id) => ({ actorId: id, kind: 'agent' as const, role: 'member' as const })),
  ]);
  for (const id of agentIds) await ensureAgentConfig(root, id);
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ① routeEvent 提供"还有谁被叫醒"
// ══════════════════════════════════════════════════

test('★ 群的每条唤醒都带上"还有谁也被叫醒"', () => {
  const wakes = routeEvent({
    kind: 'message',
    conversation: {
      conversationId: 'c1',
      memberIds: ['u-1', 'a-1', 'a-2', 'a-3'],
      agentIds: ['a-1', 'a-2', 'a-3'],
      isDirect: false,
    },
    seq: 5,
    actorId: 'u-1',
    text: '大家看下',
    mentions: [],
  });

  assert.equal(wakes.length, 3, '群聊里三个人都被叫醒');
  for (const w of wakes) {
    assert.ok(w.alsoWoken !== undefined, `${w.agentId} 缺少 alsoWoken`);
    assert.deepEqual(
      [...w.alsoWoken].sort(),
      ['a-1', 'a-2', 'a-3'].filter((id) => id !== w.agentId).sort(),
      `${w.agentId} 的 alsoWoken 应该是另外两个（不含自己）`,
    );
  }
});

test('点名时：被点的人知道自己被点，也知道别人在场', () => {
  const wakes = routeEvent({
    kind: 'message',
    conversation: {
      conversationId: 'c1',
      memberIds: ['u-1', 'a-1', 'a-2'],
      agentIds: ['a-1', 'a-2'],
      isDirect: false,
    },
    seq: 7,
    actorId: 'u-1',
    text: '@a-1 你看下',
    mentions: ['a-1'],
  });

  const a1 = wakes.find((w) => w.agentId === 'a-1');
  assert.equal(a1?.source, 'MENTION');
  assert.deepEqual(a1?.alsoWoken, ['a-2'], 'a-1 应该知道 a-2 也在场');

  const a2 = wakes.find((w) => w.agentId === 'a-2');
  assert.equal(a2?.source, 'MESSAGE');
  assert.deepEqual(a2?.alsoWoken, ['a-1'], 'a-2 应该知道被点的是 a-1');
});

test('只有一个人被叫醒时不带 alsoWoken（没有多余噪音）', () => {
  const wakes = routeEvent({
    kind: 'delegation',
    conversationId: 'c1',
    seq: 3,
    to: 'a-1',
    instruction: '做一下',
  });
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]?.alsoWoken, undefined);
});

// ══════════════════════════════════════════════════
// ② mergeWake 不能丢掉 alsoWoken
// ══════════════════════════════════════════════════

test('★ 合并唤醒时 alsoWoken 取并集（不能只留一份）', () => {
  const a: WakeRequest = {
    agentId: 'a-1',
    conversationId: 'c1',
    source: 'MESSAGE',
    seq: 5,
    reason: '第一条',
    alsoWoken: ['a-2'],
  };
  const b: WakeRequest = {
    agentId: 'a-1',
    conversationId: 'c1',
    source: 'MENTION',
    seq: 8,
    reason: '第二条',
    alsoWoken: ['a-2', 'a-3'],
  };
  const merged = mergeWakeForTest(a, b);
  assert.deepEqual([...(merged.alsoWoken ?? [])].sort(), ['a-2', 'a-3'], '并集，且不含自己');
});

// ══════════════════════════════════════════════════
// ③ 装配里出现事实
// ══════════════════════════════════════════════════

test('★ 装配包含三条事实：对着谁、还有谁、刚才谁说过话', async () => {
  const { root, cleanup } = await setup();
  try {
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '先说一句' });
    await appendMessage(root, 'c1', { actorId: 'a-2', kind: 'text', text: '我插一句' });
    const trigger = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '大家看下' });

    const segments = await collectSegments(
      root,
      'c1',
      { seq: trigger.seq, source: 'MESSAGE', alsoWoken: ['a-2'] },
      'a-1',
    );
    const presence = segments.find((s) => s.id === 'presence');
    assert.ok(presence !== undefined, '必须有 presence 段');

    assert.match(presence.text, /没有点名任何人/, '事实①：对着谁');
    assert.match(presence.text, /也唤醒了：a-2/, '事实②：还有谁');
    assert.match(presence.text, /这条之前最近/, '事实③：刚才谁说过话');
  } finally {
    await cleanup();
  }
});

test('点名我时，事实①说的是"点名了你"', async () => {
  const { root, cleanup } = await setup();
  try {
    const trigger = await appendMessage(root, 'c1', {
      actorId: 'u-1',
      kind: 'text',
      text: '@a-1 你看下',
    });
    const segments = await collectSegments(
      root,
      'c1',
      { seq: trigger.seq, source: 'MENTION', alsoWoken: [] },
      'a-1',
    );
    const presence = segments.find((s) => s.id === 'presence');
    assert.ok(presence !== undefined);
    assert.match(presence.text, /点名了你/);
  } finally {
    await cleanup();
  }
});

test('只唤醒我时，事实②说的是"只唤醒了你"', async () => {
  const { root, cleanup } = await setup(['a-1']);
  try {
    const trigger = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '只有你' });
    const segments = await collectSegments(
      root,
      'c1',
      { seq: trigger.seq, source: 'MESSAGE' },
      'a-1',
    );
    const presence = segments.find((s) => s.id === 'presence');
    assert.ok(presence !== undefined);
    assert.match(presence.text, /只唤醒了你/);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ ★ 事实不是规则
// ══════════════════════════════════════════════════

test('★ presence 段只陈述事实，不含任何指令', async () => {
  const { root, cleanup } = await setup();
  try {
    const trigger = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '大家看下' });
    const segments = await collectSegments(
      root,
      'c1',
      { seq: trigger.seq, source: 'MESSAGE', alsoWoken: ['a-2'] },
      'a-1',
    );
    const presence = segments.find((s) => s.id === 'presence');
    assert.ok(presence !== undefined);

    // 这些都是"规则"，出现就说明走偏成了中央调度器（§17 #1 已否决）
    const forbidden = [
      /你应该/,
      /请不要/,
      /别回/,
      /不需要回复/,
      /如果你是第/,
      /最多.{0,4}人/,
      /只能.{0,4}回/,
      /必须等/,
      /轮到/,
      /你先别/,
    ];
    for (const re of forbidden) {
      assert.ok(!re.test(presence.text), `presence 里出现了规则性表述：${re}`);
    }
  } finally {
    await cleanup();
  }
});

test('★ presence 段说的是"他们可能回应"，而不是"他们已经回了"（不能撒谎）', async () => {
  const { root, cleanup } = await setup();
  try {
    const trigger = await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '大家看下' });
    const segments = await collectSegments(
      root,
      'c1',
      { seq: trigger.seq, source: 'MESSAGE', alsoWoken: ['a-2', 'a-3'] },
      'a-1',
    );
    const presence = segments.find((s) => s.id === 'presence');
    assert.ok(presence !== undefined);
    assert.match(presence.text, /可能回应/, '说"可能"，不要说"已经"');
    assert.ok(!/已经回复了|已经答了/.test(presence.text), '不能声称别人已经回复');
  } finally {
    await cleanup();
  }
});
