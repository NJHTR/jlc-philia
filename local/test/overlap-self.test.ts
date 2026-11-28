/**
 * 同题抢答 → 自我认知测试。
 *
 * ── 这是 C 的第三种尝试 ────────────────────────────
 *
 * 前两次都在**唤醒时**提供信息（静态在场 / 动态正在处理），都无效。
 * 原因：所有 agent 同时被唤醒，那一刻谁都没说话——"有人已答"不存在。
 *
 * 第三次换成**事后学习**：一轮跑完后代码知道"我和别人都发言了"，
 * 写成一条 `self` 记忆。下次它在提示里，agent 自己决定要不要抢。
 *
 * 〔为什么这不是 §17 #1 否决的中央调度器〕记忆不是调度器——
 * 它不决定谁说话，只是 agent 自己的经验。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { detectOverlap, overlapToCandidate } from '../src/overlap-self.js';
import { reviewCandidate } from '../src/memory-extract.js';

// ══════════════════════════════════════════════════
// ① 检测
// ══════════════════════════════════════════════════

test('★ 我发言了 + 别人也发言了 → 算抢答', () => {
  const obs = detectOverlap({
    selfSpoke: true,
    selfId: 'a-code',
    seq: 42,
    conversationId: 'c1',
    topic: '这个接口该用什么状态码',
    othersOnSameSeq: ['a-writer'],
  });
  assert.ok(obs !== null);
  assert.deepEqual(obs.others, ['a-writer']);
});

test('★ 我没发言 → 不算（沉默不是抢答）', () => {
  assert.equal(
    detectOverlap({
      selfSpoke: false,
      selfId: 'a-code',
      seq: 42,
      conversationId: 'c1',
      topic: 'x',
      othersOnSameSeq: ['a-writer'],
    }),
    null,
  );
});

test('★ 别人没发言 → 不算（我一个人回答是对的）', () => {
  assert.equal(
    detectOverlap({
      selfSpoke: true,
      selfId: 'a-code',
      seq: 42,
      conversationId: 'c1',
      topic: 'x',
      othersOnSameSeq: [],
    }),
    null,
  );
});

test('心跳唤醒（seq 为 null）不算抢答', () => {
  assert.equal(
    detectOverlap({
      selfSpoke: true,
      selfId: 'a-code',
      seq: null,
      conversationId: 'c1',
      topic: 'x',
      othersOnSameSeq: ['a-writer'],
    }),
    null,
  );
});

test('自己不会出现在 others 里（去重且排除自己）', () => {
  const obs = detectOverlap({
    selfSpoke: true,
    selfId: 'a-code',
    seq: 1,
    conversationId: 'c1',
    topic: 'x',
    othersOnSameSeq: ['a-code', 'a-writer', 'a-writer'],
  });
  assert.deepEqual(obs?.others, ['a-writer']);
});

// ══════════════════════════════════════════════════
// ② ★ 候选形状
// ══════════════════════════════════════════════════

const obs = {
  seq: 42,
  conversationId: 'c1',
  selfId: 'a-code',
  others: ['a-writer'] as const,
  topic: '这个接口该用什么状态码',
};

test('★ claim 写发生过什么，不写"所以下次别回"', () => {
  const c = overlapToCandidate(obs);
  assert.match(c.claim, /我和 a-writer/);
  assert.match(c.claim, /seq 42/);
  // 不能出现指令
  for (const w of ['不要回', '别说', '禁止', '必须沉默', '让给他']) {
    assert.ok(!c.claim.includes(w), `claim 不该含指令「${w}」`);
  }
});

test('★ 通过 E2 的实际审查', () => {
  const r = reviewCandidate(overlapToCandidate(obs), () => true);
  assert.equal(r, null, `不该被拒：${r?.code} ${r?.message}`);
});

test('★ falsifiable 给出具体的反例条件', () => {
  const c = overlapToCandidate(obs);
  assert.match(c.falsifiable, /只有一个 agent 发言/);
});

test('归类 self / SELF / SEMANTIC；置信度 ≤0.5', () => {
  const c = overlapToCandidate(obs);
  assert.equal(c.category, 'self');
  assert.equal(c.scope, 'SELF');
  assert.ok(c.confidence <= 0.5);
});

test('★ 证据包含自己与他人（可核对是谁和谁）', () => {
  const c = overlapToCandidate(obs);
  const ids = c.evidence.map((e) => e.agentId).sort();
  assert.deepEqual(ids, ['a-code', 'a-writer']);
});

test('shield 五段填满', () => {
  const c = overlapToCandidate(obs);
  for (const k of ['symptom', 'cause', 'fix', 'verification', 'stopRule'] as const) {
    assert.ok(c.selfShield[k].trim() !== '', `${k} 不能为空`);
  }
});

test('超长主题被截断（记忆要短才能进索引）', () => {
  const c = overlapToCandidate({ ...obs, topic: 'x'.repeat(200) });
  assert.ok(c.claim.length < 300, `实际 ${c.claim.length}`);
});

test('多个 agent 时按字母序列出（可复现）', () => {
  const c = overlapToCandidate({ ...obs, others: ['z-9', 'a-2'] });
  assert.match(c.claim, /a-2、z-9/);
});
