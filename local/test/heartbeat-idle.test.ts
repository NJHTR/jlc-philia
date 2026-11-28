/**
 * 心跳的「变化检测 + 指数退避」测试。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 第 61 轮的沉默分析发现：
 *
 *   a-code 130 次唤醒里 74 次沉默（57%），
 *   理由绝大多数是「任务板没变化、revision 未变」
 *
 * **心跳在空转**：每 15 秒唤醒一次，每次都发现没事做，烧掉一次模型调用。
 *
 * 文档 §1.6.2 用的是**双过程模型**（压力 + 节律），不是固定节拍空转。
 * 而「什么都没变」这个结论**不需要模型参与**——代码就能判断。
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 有新消息时正常唤醒
 * ② ★ 没有新消息时降频（不是停掉——agent 还需要"主动想做事"的机会）
 * ③ ★ 有新消息时立刻回到正常频率（不能因为之前空闲而漏掉）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentWorker } from '../src/worker.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { createConversation } from '../src/conversation.js';
import { appendMessage } from '../src/message.js';

let wakeCountForTest = 0;
void wakeCountForTest;

async function makeWorker(root: string): Promise<AgentWorker> {
  await ensureAgentConfig(root, 'a-1');
  await createConversation(root, 'c1', [
    { actorId: 'u-1', kind: 'human', role: 'owner' },
    { actorId: 'a-1', kind: 'agent', role: 'member' },
  ]);
  return new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [
      {
        conversationId: 'c1',
        conv: {
          conversationId: 'c1',
          memberIds: ['u-1', 'a-1'],
          agentIds: ['a-1'],
          isDirect: false,
        },
      },
    ],
    collectSegments: async () => [
      { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '你是 a-1' },
    ],
    drivers: () => ({
      appendMessages: async () => [],
      applyTaskOps: async () => {},
      applyCursorOps: async () => {},
    }),
    permissions: async () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
    modelConfig: async () => ({
      baseUrl: 'http://x',
      apiKey: 'k',
      model: 'm',
      thinking: false,
      reasoningEffort: 'medium' as const,
      timeoutMs: 1000,
      maxRetries: 0,
    }),
    stateRoot: root,
  });
}

/**
 * 跑一次心跳，返回这次**是否真的派发了**。
 *
 * 〔为什么不用 pending 差值〕第一版就是这么测的，结果测不出真实行为：
 * 队列里已有未消费的唤醒时，新入队会被**合并**，pending 不变，
 * 于是"派发了"和"跳过了"看起来一样。改用 worker 暴露的 beatStats。
 */
async function beatOnce(w: AgentWorker): Promise<{ dispatched: boolean; skipped: boolean }> {
  const before = w.snapshot().beatStats;
  await w.beatOnceForTest();
  const after = w.snapshot().beatStats;
  return {
    dispatched: after.dispatched > before.dispatched,
    skipped: after.skipped > before.skipped,
  };
}

// ══════════════════════════════════════════════════
// ① 有新消息 → 唤醒
// ══════════════════════════════════════════════════

test('★ 有新消息时心跳会排唤醒', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beat-change-'));
  try {
    const w = await makeWorker(root);
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '有新东西了' });
    const r = await beatOnce(w);
    assert.equal(r.dispatched, true, '有新消息必须派发');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ② ★ 没有新消息 → 降频
// ══════════════════════════════════════════════════

test('★ 没有新消息时，连续心跳会降频（这是"空转"的解药）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beat-idle-'));
  try {
    const w = await makeWorker(root);
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第一条' });

    // 第一次：有变化 → 唤醒，并记录水位
    const first = await beatOnce(w);
    assert.equal(first.dispatched, true, '有变化应派发');

    // 接下来几次：无变化 → 至少有一次被跳过
    let skipped = 0;
    let dispatched = 0;
    for (let i = 0; i < 6; i += 1) {
      const r = await beatOnce(w);
      if (r.skipped) skipped += 1;
      if (r.dispatched) dispatched += 1;
    }
    assert.ok(skipped > 0, '无变化时必须跳过（这是"空转"的解药）');
    assert.ok(dispatched > 0, '仍应周期性放行一次（还要巡视 pendingSet）');
    assert.ok(skipped > dispatched, `跳过应多于派发，实际 skip=${skipped} dispatch=${dispatched}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 新消息立刻恢复正常频率
// ══════════════════════════════════════════════════

test('★ 空闲后退避期间来了新消息 → 立刻唤醒（不能因为退避而漏掉）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beat-resume-'));
  try {
    const w = await makeWorker(root);
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第一条' });
    await beatOnce(w); // 记录水位

    // 制造几次空闲退避
    await beatOnce(w);
    await beatOnce(w);

    // 来一条新消息
    await appendMessage(root, 'c1', { actorId: 'u-1', kind: 'text', text: '第二条，新鲜的事' });
    const r = await beatOnce(w);
    assert.equal(r.dispatched, true, '有新消息必须立刻派发，不能被退避挡住');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('没有 stateRoot 时退回"全部唤醒"（老行为，不能因为缺配置就不巡视）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-beat-noroot-'));
  try {
    // 造一个有会话但没有 stateRoot 的 worker
    const w = new AgentWorker({
      agentId: 'a-1',
      conversations: async () => [
        {
          conversationId: 'c1',
          conv: { conversationId: 'c1', memberIds: ['u-1', 'a-1'], agentIds: ['a-1'], isDirect: false },
        },
      ],
      collectSegments: async () => [],
      drivers: () => ({
        appendMessages: async () => [],
        applyTaskOps: async () => {},
        applyCursorOps: async () => {},
      }),
      permissions: async () => ({
        isConversationMember: true,
        canWriteTasks: false,
        reachableAgents: [],
      }),
      persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
      modelConfig: async () => ({
        baseUrl: 'http://x', apiKey: 'k', model: 'm', thinking: false,
        reasoningEffort: 'medium' as const, timeoutMs: 1000, maxRetries: 0,
      }),
      // 不给 stateRoot
    });
    const r = await beatOnce(w);
    assert.equal(r.dispatched, true, '没有状态根时应该退回全部唤醒');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
