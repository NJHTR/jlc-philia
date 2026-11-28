/**
 * 叫停的删除 + 「干活时被插话」→ self 记忆。
 *
 * ══════════════════════════════════════════════════
 * 上半：为什么删掉叫停按钮
 * ══════════════════════════════════════════════════
 *
 * 协作 §8.3「没有打断」：
 *
 *   > 人想插话时，就是发一条消息——因为他在这个会话里，本来就能说话。
 *   > **系统不需要识别"这是打断"。**
 *   >
 *   > | 不需要的 | 原因 |
 *   > | `interrupt()` 原语 | 发消息就够了 |
 *   > | "谁有权打断"的权限 | 你在群里，你本来就能说 |
 *
 * §17 #15 再次否决：「打断原语 / 优先级 / steering queue ——
 * 插话就是发一条消息。系统不该识别"打断"这种意图」
 *
 * 我在第 58 轮做的 `POST /api/v1/peers/pause` **同时踩了两条**：
 * 它既是 `interrupt()` 原语，又是"谁有权"的权限（只有 owner 能按）。
 *
 * 当时的 log 写的是「能力存在、人够不到，等于没有」——**这句是错的**。
 * 真实情况是：这个原语**根本不该存在**。
 *
 * ══════════════════════════════════════════════════
 * 下半：叫停变成学习信号
 * ══════════════════════════════════════════════════
 *
 * 记忆 §1.6.4：
 *   > | 情况 | surprise | 重放优先级 |
 *   > | 被人类纠正 | 高 | **最先** |
 *
 * 所以"人的干预"应该被学成 `self` 记忆，而不是变成一个开关。
 *
 * 但**不判断意图**（§8.3）——只记录可观察的时序事实：
 * 这一轮进行期间，有人的消息进来了。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { detectInterruption, interruptionToCandidate } from '../src/interrupt-self.js';
import { PeerBus } from '../src/peer-bus.js';
import { reviewCandidate } from '../src/memory-extract.js';

// ══════════════════════════════════════════════════
// 上半：叫停已删除
// ══════════════════════════════════════════════════

test('★ PeerBus 不再有 pause/resume/isPaused（§8.3 否决打断原语）', () => {
  const bus = new PeerBus();
  const anyBus = bus as unknown as Record<string, unknown>;
  assert.equal(anyBus['pause'], undefined, '不该有 pause');
  assert.equal(anyBus['resume'], undefined, '不该有 resume');
  assert.equal(anyBus['isPaused'], undefined, '不该有 isPaused');
});

test('★ 发布不再有 PAUSED 分支（消息就是消息）', async () => {
  const bus = new PeerBus();
  bus.register(
    'a-1',
    async () => [
      {
        conversationId: 'c1',
        conv: { conversationId: 'c1', memberIds: ['a-1', 'a-2'], agentIds: ['a-1', 'a-2'], isDirect: false },
      },
    ],
    async () => {},
  );
  const r = await bus.publish({
    conversationId: 'c1',
    seq: 1,
    actorId: 'a-2',
    text: 'x',
    depth: 1,
  });
  assert.notEqual(r.skipped, 'PAUSED');
});

test('★ 服务端不再暴露 /api/v1/peers/pause（端点已删）', async () => {
  const { ensureLayout } = await import('../src/paths.js');
  const { writeSelf } = await import('../src/identity.js');
  const { serve } = await import('../src/serve.js');

  const root = await mkdtemp(join(tmpdir(), 'jlc-no-pause-'));
  try {
    await ensureLayout(root);
    await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(`${handle.url}/api/v1/peers/pause`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      // 端点不存在 → 落到 404（不是 200、也不是 503）
      assert.equal(res.status, 404, `应该 404，实际 ${res.status}`);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// 下半：检测
// ══════════════════════════════════════════════════

const T0 = Date.parse('2026-11-28T10:00:00Z');
const T1 = Date.parse('2026-11-28T10:00:30Z');

function msg(over: Partial<{ seq: number; actorId: string; text: string; ts: string }> = {}) {
  return {
    seq: 10,
    actorId: 'u-1',
    text: '先别改，等我看一下',
    ts: new Date(T0 + 5000).toISOString(),
    ...over,
  };
}

const isHuman = (id: string) => id === 'u-1';

test('★ 一轮进行期间人插了话 → 算干预', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 9,
    startedAt: T0,
    endedAt: T1,
    messages: [msg()],
    isHuman,
  });
  assert.ok(obs !== null);
  assert.equal(obs.interruptions.length, 1);
  assert.equal(obs.interruptions[0]?.excerpt, '先别改，等我看一下');
});

test('★ 人在这一轮之前说的话不算（不是干预）', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 9,
    startedAt: T0,
    endedAt: T1,
    // 时间在这轮开始之前
    messages: [msg({ seq: 10, ts: new Date(T0 - 60_000).toISOString() })],
    isHuman,
  });
  assert.equal(obs, null);
});

test('★ 人在这一轮之后说的话不算（那是下一轮的触发）', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 9,
    startedAt: T0,
    endedAt: T1,
    messages: [msg({ seq: 10, ts: new Date(T1 + 5000).toISOString() })],
    isHuman,
  });
  assert.equal(obs, null);
});

test('★ agent 的插话不算（那是正常对话，不是人的干预）', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 9,
    startedAt: T0,
    endedAt: T1,
    messages: [msg({ actorId: 'a-2' })],
    isHuman,
  });
  assert.equal(obs, null);
});

test('★ 只算 seq > wakeSeq 的（这条之前的历史不算）', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 10,
    startedAt: T0,
    endedAt: T1,
    messages: [msg({ seq: 10 })],
    isHuman,
  });
  assert.equal(obs, null);
});

test('多条插话最多留 3 条（claim 不能太长）', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 9,
    startedAt: T0,
    endedAt: T1,
    messages: Array.from({ length: 6 }, (_, i) =>
      msg({ seq: 10 + i, text: '插话' + i, ts: new Date(T0 + 1000 * (i + 1)).toISOString() }),
    ),
    isHuman,
  });
  assert.equal(obs?.interruptions.length, 3);
});

test('空文本不算（没说什么就不是干预）', () => {
  const obs = detectInterruption({
    conversationId: 'c1',
    wakeSeq: 9,
    startedAt: T0,
    endedAt: T1,
    messages: [msg({ text: '   ' })],
    isHuman,
  });
  assert.equal(obs, null);
});

// ══════════════════════════════════════════════════
// 下半：候选形状
// ══════════════════════════════════════════════════

const obs = {
  conversationId: 'c1',
  wakeSeq: 9,
  durationMs: 30_000,
  interruptions: [{ seq: 10, actorId: 'u-1', excerpt: '先别改，等我看一下' }],
};

test('★ claim 写时序事实，不写"所以下次别做"', () => {
  const c = interruptionToCandidate(obs);
  assert.match(c.claim, /seq 9/);
  assert.match(c.claim, /30 秒/);
  assert.match(c.claim, /先别改/);
  for (const w of ['不要', '禁止', '必须', '以后别']) {
    assert.ok(!c.claim.includes(w), `claim 不该含指令「${w}」`);
  }
});

test('★ surprise 高（记忆 §1.6.4：被人类纠正 → 高 → 最先）', () => {
  assert.ok(interruptionToCandidate(obs).surprise >= 0.7);
});

test('★ 通过 E2 的实际审查', () => {
  const r = reviewCandidate(interruptionToCandidate(obs) as never, () => true);
  assert.equal(r, null, `不该被拒：${r?.code} ${r?.message}`);
});

test('归类 self / SELF；置信度 ≤0.5', () => {
  const c = interruptionToCandidate(obs);
  assert.equal(c.category, 'self');
  assert.equal(c.scope, 'SELF');
  assert.ok(c.confidence <= 0.5);
});

test('★ 证据含"我"与"人"两侧（可核对是谁在什么时候插话）', () => {
  const c = interruptionToCandidate(obs);
  const decisions = c.evidence.map((e) => e.decision);
  assert.ok(decisions.includes('SPEAKING'));
  assert.ok(decisions.includes('INTERRUPTED_DURING_TURN'));
});

test('shield 五段填满', () => {
  const c = interruptionToCandidate(obs);
  for (const k of ['symptom', 'cause', 'fix', 'verification', 'stopRule'] as const) {
    assert.ok(c.selfShield[k].trim() !== '', `${k} 不能为空`);
  }
});
