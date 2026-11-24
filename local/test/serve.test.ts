import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serve, type ServeHandle } from '../src/serve.js';
import { ensureLayout } from '../src/paths.js';
import { writeSelf } from '../src/identity.js';
import { appendMessage } from '../src/message.js';
import { createConversation } from '../src/conversation.js';

const SELF = { actorId: 'u-a', displayName: '林晓' };

interface Ctx {
  root: string;
  handle: ServeHandle;
}

async function withServer(fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'jlc-serve-'));
  const root = join(base, 'home');
  await ensureLayout(root);
  await writeSelf(root, SELF);
  const handle = await serve({ root, port: 0, token: 'test-token' });
  try {
    await fn({ root, handle });
  } finally {
    await handle.close();
    await rm(base, { recursive: true, force: true });
  }
}

function auth(token = 'test-token'): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

async function get(ctx: Ctx, path: string, headers: Record<string, string> = auth()) {
  return fetch(`${ctx.handle.url}${path}`, { headers });
}

async function post(ctx: Ctx, path: string, body: unknown, headers: Record<string, string> = auth()) {
  return fetch(`${ctx.handle.url}${path}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('缺令牌被拒绝（本地服务是真实攻击面）', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/chat/conversations', {});
    assert.equal(response.status, 401);
  });
});

test('错误令牌被拒绝', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/chat/conversations', auth('wrong'));
    assert.equal(response.status, 401);
  });
});

test('外部 Origin 被拒绝（防 DNS rebinding）', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/chat/conversations', {
      ...auth(),
      Origin: 'https://evil.example.com',
    });
    assert.equal(response.status, 403);
  });
});

test('回环 Origin 被允许并回显 CORS 头', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/chat/conversations', {
      ...auth(),
      Origin: 'http://localhost:5173',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  });
});

test('会话列表只包含我参与的会话', async () => {
  await withServer(async (ctx) => {
    await createConversation(ctx.root, 'mine', [{ actorId: SELF.actorId, kind: 'human', role: 'owner' }]);
    await createConversation(ctx.root, 'other', [{ actorId: 'u-b', kind: 'human', role: 'owner' }]);

    const response = await get(ctx, '/api/v1/chat/conversations');
    const body = (await response.json()) as Array<{ id: string }>;
    assert.deepEqual(body.map((c) => c.id), ['mine'], '不参与他人会话');
  });
});

test('会话摘要：未读数由游标算出，预览取最后一条', async () => {
  await withServer(async (ctx) => {
    await createConversation(ctx.root, 'c1', [
      { actorId: SELF.actorId, kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await appendMessage(ctx.root, 'c1', { actorId: 'a-1', kind: 'text', text: '你好' });
    await appendMessage(ctx.root, 'c1', { actorId: 'a-1', kind: 'text', text: '第二条' });

    const response = await get(ctx, '/api/v1/chat/conversations');
    const [summary] = (await response.json()) as Array<Record<string, unknown>>;

    assert.equal(summary?.['id'], 'c1');
    assert.equal(summary?.['unreadCount'], 2, '两条都未读');
    assert.ok(String(summary?.['preview']).includes('第二条'));
    assert.equal(summary?.['group'], true, '多人会话');
  });
});

test('会话详情返回成员与消息，并标记 own', async () => {
  await withServer(async (ctx) => {
    await createConversation(ctx.root, 'c2', [
      { actorId: SELF.actorId, kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await appendMessage(ctx.root, 'c2', { actorId: SELF.actorId, kind: 'text', text: '我说的' });
    await appendMessage(ctx.root, 'c2', { actorId: 'a-1', kind: 'text', text: '它说的' });

    const response = await get(ctx, '/api/v1/chat/conversations/c2');
    const detail = (await response.json()) as {
      members: Array<{ id: string; kind: string }>;
      messages: Array<{ own: boolean; content: string; id: string }>;
    };

    assert.equal(detail.members.length, 2);
    assert.equal(detail.members[1]?.kind, 'agent');
    assert.equal(detail.messages[0]?.own, true);
    assert.equal(detail.messages[1]?.own, false);
    assert.equal(detail.messages[1]?.content, '它说的');
  });
});

test('发消息分配递增 id 并落盘', async () => {
  await withServer(async (ctx) => {
    await createConversation(ctx.root, 'c3', [{ actorId: SELF.actorId, kind: 'human', role: 'owner' }]);

    const first = await post(ctx, '/api/v1/chat/conversations/c3/messages', { content: '第一条' });
    assert.equal(first.status, 201);
    const second = await post(ctx, '/api/v1/chat/conversations/c3/messages', { content: '第二条' });

    const a = (await first.json()) as { id: string; senderName: string; own: boolean };
    const b = (await second.json()) as { id: string };
    assert.equal(a.id, '1');
    assert.equal(b.id, '2');
    assert.equal(a.senderName, SELF.displayName);
    assert.equal(a.own, true);
  });
});

test('空消息被拒绝', async () => {
  await withServer(async (ctx) => {
    await createConversation(ctx.root, 'c4', [{ actorId: SELF.actorId, kind: 'human', role: 'owner' }]);
    const response = await post(ctx, '/api/v1/chat/conversations/c4/messages', { content: '   ' });
    assert.equal(response.status, 400);
  });
});

test('标记已读把未读清零', async () => {
  await withServer(async (ctx) => {
    await createConversation(ctx.root, 'c5', [
      { actorId: SELF.actorId, kind: 'human', role: 'owner' },
      { actorId: 'a-1', kind: 'agent', role: 'member' },
    ]);
    await appendMessage(ctx.root, 'c5', { actorId: 'a-1', kind: 'text', text: '一' });
    await appendMessage(ctx.root, 'c5', { actorId: 'a-1', kind: 'text', text: '二' });

    const read = await post(ctx, '/api/v1/chat/conversations/c5/read', {});
    assert.equal(read.status, 204);

    const list = await get(ctx, '/api/v1/chat/conversations');
    const [summary] = (await list.json()) as Array<{ unreadCount: number }>;
    assert.equal(summary?.unreadCount, 0);
  });
});

test('未知会话返回 500 且消息可读（当前实现）', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/chat/conversations/nope');
    assert.equal(response.status, 500);
    const body = (await response.json()) as { message: string };
    assert.ok(body.message.includes('会话不存在'));
  });
});

test('未知路径返回 404', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/nope');
    assert.equal(response.status, 404);
  });
});

test('health 返回当前身份', async () => {
  await withServer(async (ctx) => {
    const response = await get(ctx, '/api/v1/health');
    const body = (await response.json()) as { ok: boolean; actorId: string };
    assert.equal(body.ok, true);
    assert.equal(body.actorId, SELF.actorId);
  });
});

test('未设置身份时拒绝启动', async () => {
  const base = await mkdtemp(join(tmpdir(), 'jlc-serve-noid-'));
  const root = join(base, 'home');
  await ensureLayout(root);
  try {
    await assert.rejects(() => serve({ root, port: 0 }), /尚未设置本地身份/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
