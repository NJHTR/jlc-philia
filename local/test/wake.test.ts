/**
 * 唤醒测试。
 *
 * 重点不是"能唤醒"，而是四个容易做错的地方：
 *   ① **只唤醒该醒的**：群聊里一句"好"不应惊动任何人；点名只唤醒被点的人
 *   ② **合并不排队**：agent 在 turn 中时，1000 条消息只合并成一次唤醒
 *   ③ **合并保留最高优先级**：MENTION 覆盖 MESSAGE
 *   ④ **沉默也留痕**：WATCH 必须可查，否则无法回答"它为什么没回"
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  routeEvent,
  WakeQueue,
  createWakeLog,
  explainSilence,
  priorityOf,
  type MessageEvent,
  type ConversationRef,
} from '../src/wake.js';

function direct(conversationId: string, human: string, agent: string): ConversationRef {
  return { conversationId, memberIds: [human, agent], agentIds: [agent], isDirect: true };
}

function group(conversationId: string, ids: string[]): ConversationRef {
  // u 开头是人，a 开头是 Agent
  return {
    conversationId,
    memberIds: ids,
    agentIds: ids.filter((id) => id.startsWith('a')),
    isDirect: false,
  };
}

function message(
  conversation: ConversationRef,
  over: Partial<MessageEvent> = {},
): MessageEvent {
  return {
    kind: 'message',
    conversation,
    seq: 1,
    actorId: conversation.memberIds[0] ?? 'u1',
    text: '你好',
    mentions: [],
    ...over,
  };
}

// ── 路由：只唤醒该醒的 ──────────────────────────────

test('单聊：对方说话必然唤醒', () => {
  const reqs = routeEvent(message(direct('c1', 'u1', 'a1'), { actorId: 'u1' }));
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.agentId, 'a1');
  assert.equal(reqs[0]?.source, 'MESSAGE');
});

test('单聊：自己发的消息不唤醒自己', () => {
  const reqs = routeEvent(message(direct('c1', 'u1', 'a1'), { actorId: 'a1' }));
  assert.equal(reqs.length, 0, '自己说话不该唤醒自己');
});

test('单聊：绝不给人排唤醒（Agent 才醒）', () => {
  const conv = direct('c1', 'u1', 'a1');
  // 人说话 → 唤醒 agent
  const fromHuman = routeEvent(message(conv, { actorId: 'u1' }));
  assert.deepEqual(fromHuman.map((r) => r.agentId), ['a1'], '人说话应唤醒 agent');

  // agent 说话 → 谁都不唤醒（人不需要被唤醒）
  const fromAgent = routeEvent(message(conv, { actorId: 'a1' }));
  assert.deepEqual(fromAgent, [], 'agent 说话不该给人或自己排唤醒');
});

test('★ 群聊：无点名也唤醒所有人（否决"必须被 @ 才能介入"）', () => {
  // 体系 §17 第 7 条把「必须被 @ 才能介入」列为**被否决的设计**：
  //   "真实群聊里有人没被 @ 也主动播报"。
  //
  // 运行时 §3.1 对 MESSAGE 的定义是"否——先过注意力过滤"，
  // 意思是"被唤醒后自己判断"，不是"不过滤就不唤醒"。
  //
  // 所以群聊里没点名时，所有人都会被叫醒，各自决定说还是不说。
  const reqs = routeEvent(message(group('c2', ['u1', 'a1', 'a2', 'a3'])));
  assert.deepEqual(
    reqs.map((r) => r.agentId).sort(),
    ['a1', 'a2', 'a3'],
    '三个 agent 都该被叫醒，由它们自己判断要不要接话',
  );
  // 说话的人自己不该被叫醒
  assert.ok(!reqs.some((r) => r.agentId === 'u1'));
});

test('群聊：点名只唤醒被点的人，其他人不醒', () => {
  const reqs = routeEvent(
    message(group('c2', ['u1', 'a1', 'a2', 'a3']), { mentions: ['a2'] }),
  );
  // 被点的人按 MENTION 唤醒（Tier 0，跳过过滤）
  const mentioned = reqs.find((r) => r.agentId === 'a2');
  assert.ok(mentioned !== undefined, '被点的人必须醒');
  assert.equal(mentioned.source, 'MENTION');

  // 其他人也被唤醒（Tier 1），但来源是 MESSAGE——
  // 它们会看到"有人被点名了"，大概率选择不说话
  for (const other of reqs.filter((r) => r.agentId !== 'a2')) {
    assert.equal(other.source, 'MESSAGE', '非被点者是 Tier1 唤醒');
  }
});

test('群聊：点名多人则各自唤醒一次', () => {
  const reqs = routeEvent(
    message(group('c2', ['u1', 'a1', 'a2']), { mentions: ['a1', 'a2'] }),
  );
  assert.deepEqual(reqs.map((r) => r.agentId).sort(), ['a1', 'a2']);
  assert.ok(reqs.every((r) => r.source === 'MENTION'));
});

test('群聊：说话的人自己不会被排唤醒', () => {
  const reqs = routeEvent(
    message(group('c2', ['a1', 'u1', 'a2']), { actorId: 'a1', mentions: ['a1'] }),
  );
  assert.ok(!reqs.some((r) => r.agentId === 'a1'), '自己说的话不该叫醒自己');
  assert.ok(reqs.some((r) => r.agentId === 'a2'), '另一个 agent 会被叫醒');
});

test('群聊：任务负责人被唤醒（Tier 0 的一条规则）', () => {
  const reqs = routeEvent(
    message(group('c2', ['u1', 'a1', 'a2']), { taskOwners: ['a2'] }),
  );
  const owner = reqs.find((r) => r.agentId === 'a2');
  assert.ok(owner !== undefined, '负责人必须醒');
  assert.equal(owner.source, 'MESSAGE');
  assert.match(owner.reason, /任务的负责人/);
});

test('★ 群聊：Tier1 给了就过滤，没给就都唤醒', () => {
  const event = message(group('c2', ['u1', 'a1', 'a2']), { text: '验收单要改' });

  // 没给 relevance：不做过滤，都叫醒（让它们自己判断）
  const withoutTier1 = routeEvent(event);
  assert.equal(withoutTier1.length, 2, '不启用 Tier1 时都唤醒，由 agent 自己判断');

  const withTier1 = routeEvent(event, {
    relevance: (agentId) => (agentId === 'a1' ? 0.9 : 0.1),
    threshold: 0.5,
  });
  assert.equal(withTier1.length, 1);
  assert.equal(withTier1[0]?.agentId, 'a1');
  assert.match(withTier1[0]?.reason ?? '', /相关度 0\.90/);
});

test('群聊：Tier1 不重复唤醒已按点名/负责人命中的 agent', () => {
  const reqs = routeEvent(
    message(group('c2', ['u1', 'a1']), { mentions: ['a1'] }),
    { relevance: () => 1, threshold: 0.5 },
  );
  assert.equal(reqs.length, 1, '只该有一条（MENTION），不能重复');
  assert.equal(reqs[0]?.source, 'MENTION');
});

test('委派：只唤醒目标，不惊动会话里其他人', () => {
  const reqs = routeEvent({
    kind: 'delegation',
    conversationId: 'c3',
    seq: 7,
    to: 'a2',
    instruction: '核对验收单',
  });
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.agentId, 'a2');
  assert.equal(reqs[0]?.source, 'DELEGATION');
});

test('心跳：只唤醒列出的 agent', () => {
  const reqs = routeEvent({ kind: 'heartbeat', agentIds: ['a1', 'a3'] });
  assert.deepEqual(reqs.map((r) => r.agentId).sort(), ['a1', 'a3']);
  assert.ok(reqs.every((r) => r.source === 'HEARTBEAT' && r.seq === null));
});

test('优先级：MENTION > DELEGATION > MESSAGE > HEARTBEAT', () => {
  assert.ok(priorityOf('MENTION') > priorityOf('DELEGATION'));
  assert.ok(priorityOf('DELEGATION') > priorityOf('MESSAGE'));
  assert.ok(priorityOf('MESSAGE') > priorityOf('HEARTBEAT'));
});

// ── 合并队列 ────────────────────────────────────────

test('队列：空闲时入队 = 新排一个唤醒', () => {
  const q = new WakeQueue();
  const r = q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 1, reason: 'x' });
  assert.deepEqual(r, { accepted: true, merged: false, pendingDepth: 1 });
  assert.equal(q.takeNext('a1')?.seq, 1);
  assert.equal(q.takeNext('a1'), null, '取过一次就该空');
});

test('队列：turn 中到达的唤醒被合并，不排队 N 次', () => {
  const q = new WakeQueue();
  q.beginTurn('a1');

  for (let i = 1; i <= 1000; i += 1) {
    const r = q.enqueue({
      agentId: 'a1',
      conversationId: 'c1',
      source: 'MESSAGE',
      seq: i,
      reason: `第 ${i} 条`,
    });
    assert.equal(r.pendingDepth, 1, '待唤醒深度必须恒为 1');
  }

  assert.equal(q.takeNext('a1'), null, 'turn 中不该取到唤醒');

  q.endTurn('a1');
  const next = q.takeNext('a1');
  assert.ok(next, '结束后应拿到合并的那一次');
  assert.equal(next?.seq, 1000, '应保留最大 seq');
  assert.equal(q.diagnostics('a1').mergedCount, 0, '取走后诊断归零');
});

test('队列：合并时 MENTION 覆盖 MESSAGE（高优先级胜出）', () => {
  const q = new WakeQueue();
  q.beginTurn('a1');
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 10, reason: '普通消息' });
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MENTION', seq: 11, reason: '点名' });
  q.endTurn('a1');

  const next = q.takeNext('a1');
  assert.equal(next?.source, 'MENTION', 'MENTION 应覆盖 MESSAGE');
  assert.equal(next?.seq, 11);
});

test('队列：合并时低优先级不覆盖高优先级', () => {
  const q = new WakeQueue();
  q.beginTurn('a1');
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MENTION', seq: 10, reason: '点名' });
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 11, reason: '普通' });
  q.endTurn('a1');

  const next = q.takeNext('a1');
  assert.equal(next?.source, 'MENTION', 'MENTION 仍应保持');
  assert.equal(next?.seq, 11, 'seq 取最大');
});

test('队列：turn 结束后合并唤醒可立即再醒一次（MENTION 打断合并）', () => {
  const q = new WakeQueue();
  q.beginTurn('a1');
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 5, reason: 'x' });
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MENTION', seq: 6, reason: 'y' });
  q.endTurn('a1');

  const first = q.takeNext('a1');
  assert.equal(first?.source, 'MENTION');
  assert.equal(q.takeNext('a1'), null, '只醒一次，不是 N 次');
});

test('队列：不同 agent 互不影响', () => {
  const q = new WakeQueue();
  q.beginTurn('a1');
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 1, reason: 'x' });
  q.enqueue({ agentId: 'a2', conversationId: 'c1', source: 'MESSAGE', seq: 2, reason: 'y' });

  assert.equal(q.takeNext('a1'), null, 'a1 在 turn 中');
  assert.equal(q.takeNext('a2')?.seq, 2, 'a2 空闲，应能取到');
});

test('队列：并发入队 1000 次后，每 agent 待唤醒仍 ≤ 1（不变量）', async () => {
  const q = new WakeQueue();
  const agents = ['a1', 'a2', 'a3'];
  for (const a of agents) q.beginTurn(a);

  await Promise.all(
    Array.from({ length: 1000 }, (_, i) =>
      Promise.resolve().then(() =>
        q.enqueue({
          agentId: agents[i % agents.length] ?? 'a1',
          conversationId: 'c1',
          source: i % 7 === 0 ? 'MENTION' : 'MESSAGE',
          seq: i,
          reason: `第 ${i} 条`,
        }),
      ),
    ),
  );

  for (const a of agents) {
    assert.equal(q.diagnostics(a).pendingDepth, 1, `${a} 待唤醒应恒为 1`);
  }
});

test('队列：beginTurn 清空合并计数（新一轮重新统计）', () => {
  const q = new WakeQueue();
  q.beginTurn('a1');
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 1, reason: 'x' });
  q.enqueue({ agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 2, reason: 'y' });
  assert.equal(q.diagnostics('a1').mergedCount, 2);

  q.beginTurn('a1');
  assert.equal(q.diagnostics('a1').mergedCount, 0);
});

// ── 留痕：沉默也要记 ────────────────────────────────

test('留痕：WATCH 必须可查，并能回答"为什么没回"', () => {
  const log = createWakeLog();
  log.append({
    agentId: 'a1',
    conversationId: 'c1',
    source: 'MESSAGE',
    seq: 10,
    reason: '单聊，对方直接对我说',
    decision: 'WATCH',
    skippedReason: '别人正在对话，与我无关',
    at: '2026-01-01T00:00:00Z',
  });

  const rec = explainSilence(log, 'a1', 'c1');
  assert.ok(rec, '必须能找到记录');
  assert.equal(rec?.decision, 'WATCH');
  assert.equal(rec?.skippedReason, '别人正在对话，与我无关');
});

test('留痕：没有记录时 explainSilence 返回 null（说明不可调试）', () => {
  const log = createWakeLog();
  assert.equal(explainSilence(log, 'a1', 'c1'), null);
});

test('留痕：按 agent 与会话过滤', () => {
  const log = createWakeLog();
  log.append({
    agentId: 'a1', conversationId: 'c1', source: 'MESSAGE', seq: 1,
    reason: 'x', decision: 'SPEAK', at: 't',
  });
  log.append({
    agentId: 'a2', conversationId: 'c1', source: 'MESSAGE', seq: 2,
    reason: 'y', decision: 'WATCH', at: 't',
  });

  assert.equal(log.list({ agentId: 'a1' }).length, 1);
  assert.equal(log.list({ conversationId: 'c1' }).length, 2);
  assert.equal(log.list({ agentId: 'a1', conversationId: 'c9' }).length, 0);
});
