/**
 * serve + worker 的集成测试：消息落盘后真的会唤醒 agent。
 *
 * 这是"常驻 agent"的关键一环：
 *   浏览器/CLI 发一条消息 → serve 落盘 → 通知 worker → worker 醒来跑一轮
 *
 * 用桩决策，不碰网络。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { serve } from '../src/serve.js';
import { AgentWorker } from '../src/worker.js';
import { createConversation, addParticipant } from '../src/conversation.js';
import { ensureLayout, resolveHome } from '../src/paths.js';
import { writeSelf } from '../src/identity.js';
import type { Segment } from '../src/assemble.js';
import type { ModelConfig } from '../src/model.js';

const modelConfig: ModelConfig = {
  baseUrl: 'https://example.invalid',
  apiKey: 'test',
  model: 'test',
  thinking: false,
  reasoningEffort: 'low',
  timeoutMs: 1000,
  maxRetries: 0,
};

interface Ctx {
  root: string;
  done: () => Promise<void>;
}

async function setup(
  over: { agentId?: string } = {},
): Promise<Ctx & { spoken: string[]; url: string; token: string }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-servew-'));
  await ensureLayout(root);
  await writeSelf(root, { actorId: 'u-1', displayName: '老王' });

  // 建会话：人 + agent
  await createConversation(root, 'c-1', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);
  await addParticipant(root, 'c-1', { actorId: over.agentId ?? 'a-1', kind: 'agent', role: 'member' });

  const spoken: string[] = [];
  const worker = new AgentWorker({
    agentId: over.agentId ?? 'a-1',
    conversations: async () => [],
    collectSegments: async (_cid, wake): Promise<Segment[]> => [
      { id: 'identity', kind: 'identity', retention: { kind: 'Required' }, text: '我是助手' },
      {
        id: 'msg',
        kind: 'mentioned',
        retention: { kind: 'Required' },
        text: '用户: 你好',
        ...(wake.seq === null ? {} : { seq: wake.seq }),
      },
    ],
    drivers: () => ({
      async appendMessages(segments) {
        spoken.push(...segments);
        return segments.map((_, i) => i + 100);
      },
      applyCursorOps: async () => {},
      async applyTaskOps() {},
    }),
    permissions: () => ({
      isConversationMember: true,
      canWriteTasks: false,
      reachableAgents: [],
    }),
    modelConfig: async () => modelConfig,
    decideOverride: () => ({
      reason: '该回一句',
      actions: [{ type: 'speak', segments: ['收到'] }],
    }),
    persona: { name: '助手', description: 'x', abilities: ['说话'], boundaries: [] },
    now: () => 1_000_000,
  });

  const handle = await serve({ root, port: 0, workers: [worker] });

  return {
    root,
    url: handle.url,
    token: handle.token,
    spoken,
    done: async () => {
      await handle.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function post(
  ctx: { url: string; token: string },
  path: string,
  body: unknown,
): Promise<Response> {
  return fetch(`${ctx.url}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ctx.token}`,
    },
    body: JSON.stringify(body),
  });
}

test('发一条消息 → 消息落盘 → worker 被唤醒并说话', async () => {
  const ctx = await setup();
  try {
    const res = await post(ctx, '/api/v1/chat/conversations/c-1/messages', {
      content: '部署一下',
    });
    assert.equal(res.status, 201);

    await waitUntil(() => ctx.spoken.length > 0, 3000);
    assert.deepEqual(ctx.spoken, ['收到'], 'worker 应说出它的话');
  } finally {
    await ctx.done();
  }
});

test('群聊没点名也会唤醒 agent（由它自己判断）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-servew2-'));
  await ensureLayout(root);
  await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
  await createConversation(root, 'c-2', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);
  await addParticipant(root, 'c-2', { actorId: 'a-1', kind: 'agent', role: 'member' });
  await addParticipant(root, 'c-2', { actorId: 'a-2', kind: 'agent', role: 'member' });

  const spoken: string[] = [];
  const worker = new AgentWorker({
    agentId: 'a-1',
    conversations: async () => [],
    collectSegments: async (): Promise<Segment[]> => [
      { id: 'id', kind: 'identity', retention: { kind: 'Required' }, text: 'x' },
    ],
    drivers: () => ({
      async appendMessages(segments) {
        spoken.push(...segments);
        return segments.map((_, i) => i + 1);
      },
      applyCursorOps: async () => {},
      async applyTaskOps() {},
    }),
    permissions: () => ({ isConversationMember: true, canWriteTasks: false, reachableAgents: [] }),
    modelConfig: async () => modelConfig,
    decideOverride: () => ({ reason: 'x', actions: [{ type: 'speak', segments: ['不该说'] }] }),
    persona: { name: 'a-1', description: 'x', abilities: [], boundaries: [] },
  });

  const handle = await serve({ root, port: 0, workers: [worker] });
  try {
    const res = await fetch(`${handle.url}/api/v1/chat/conversations/c-2/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}` },
      body: JSON.stringify({ content: '嗯' }),
    });
    assert.equal(res.status, 201);

    // 群聊没点名也会叫醒它。它会被叫醒，但**可以选择不说话**——
    // 这里桩决策返回"说话"，所以验证的是"确实醒了"。
    await waitUntil(() => spoken.length > 0, 3000);
    assert.ok(spoken.length > 0, '群聊里没点名也会叫醒 agent');
  } finally {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('没有 worker 时 serve 正常工作（纯消息服务）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-servew3-'));
  await ensureLayout(root);
  await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
  await createConversation(root, 'c-3', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);

  const handle = await serve({ root, port: 0 });
  try {
    const res = await post(
      { url: handle.url, token: handle.token },
      '/api/v1/chat/conversations/c-3/messages',
      { content: '你好' },
    );
    assert.equal(res.status, 201);
  } finally {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('close() 会停掉 worker，不会挂住', async () => {
  const ctx = await setup();
  const t0 = Date.now();
  await ctx.done();
  assert.ok(Date.now() - t0 < 3000, 'close 应快速返回，不能被挂起的 worker 卡住');
});

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`等待超时（${timeoutMs}ms）`);
}

void resolveHome;

// ── 旧格式轨迹的兼容 ────────────────────────────────
//
// detail 的格式变过一次：
//   旧：result.content 截 1200 字符的字符串（JSON 文本）
//   新：按类型判别的对象（matches / lines / entries / text）
//
// 旧消息喂给新渲染器时 detail.kind 是 undefined，模板匹配不到分支，
// 表现为「按钮在、内容空白」——用户看到"展开是空的"。
// 服务端在出口把旧格式归一化成 {kind:'text'}。

test('★ 旧格式（字符串 detail）的历史消息仍能正常返回', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-legacy-trace-'));
  await ensureLayout(root);
  await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
  await createConversation(root, 'c1', [{ actorId: 'u-1', kind: 'human', role: 'owner' }]);

  // 手工写一条「旧格式」消息：meta.trace[].tools[].detail 是字符串
  const dir = join(root, 'mirror', 'c1');
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'messages.ndjson'),
    JSON.stringify({
      seq: 1,
      ts: new Date().toISOString(),
      actorId: 'a-1',
      kind: 'text',
      text: '旧的回复',
      meta: {
        trace: [
          {
            step: 1,
            kind: 'tool',
            outputTokens: 10,
            cacheHitTokens: 0,
            latencyMs: 5,
            tools: [
              {
                name: 'grep',
                args: 'pattern=x',
                ok: true,
                digest: '6 条命中',
                durationMs: 1,
                // ← 旧格式：字符串
                detail: '{"pattern":"x","matches":[...]}',
              },
            ],
          },
        ],
      },
    }) + '\n',
  );

  const handle = await serve({ root, port: 0 });
  try {
    const res = await fetch(`${handle.url}/api/v1/chat/conversations/c1`, {
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    assert.equal(res.status, 200, '旧格式不该让接口报错');
    const body = (await res.json()) as { messages: Array<{ trace?: unknown }> };
    const msg = body.messages[0];
    assert.ok(msg?.trace !== undefined && msg.trace !== null, 'trace 应该在');

    const trace = msg.trace as Array<{ tools?: Array<{ detail?: { kind?: string; text?: string } }> }>;
    const detail = trace[0]?.tools?.[0]?.detail;
    assert.equal(detail?.kind, 'text', '旧字符串 detail 应被归一化成 text');
    assert.match(detail?.text ?? '', /pattern/, '内容要保留，不能丢');
  } finally {
    await handle.close();
    await rm(root, { recursive: true, force: true });
  }
});
