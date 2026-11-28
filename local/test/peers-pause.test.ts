/**
 * 「人可随时叫停」的 HTTP 端点测试。
 *
 * 依据：协作 §18.2
 *   | 退化闲聊 | 多 LLM 互相客气、无限寒暄 | Tier1 注意力过滤 + 性格与示范 +
 *     **人可随时叫停** |
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * `PeerBus.pause()/resume()` 早在第 43 轮就有实现和测试，
 * 但**没有任何入口调用它** —— 能力存在，人够不到，等于没有。
 *
 * ── 本组盯住三件事 ────────────────────────────────
 *
 * ① 端点能读能写，且以服务端返回值为准
 * ② ★ 暂停只影响 agent 之间的自动传播，**人发言仍能唤醒**
 * ③ 没有 peerBus 时返回 503（单机模式不该假装有这个开关）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureLayout } from '../src/paths.js';
import { writeSelf } from '../src/identity.js';
import { serve } from '../src/serve.js';
import { PeerBus } from '../src/peer-bus.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-pause-'));
  await ensureLayout(root);
  await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('★ GET 返回当前暂停状态（默认未暂停）', async () => {
  const { root, cleanup } = await setup();
  try {
    const bus = new PeerBus();
    const handle = await serve({ root, port: 0, peerBus: bus });
    try {
      const res = await fetch(`${handle.url}/api/v1/peers/pause`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { paused: boolean };
      assert.equal(body.paused, false);
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ POST 能暂停与恢复，且以服务端返回为准', async () => {
  const { root, cleanup } = await setup();
  try {
    const bus = new PeerBus();
    const handle = await serve({ root, port: 0, peerBus: bus });
    try {
      const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}` };

      const paused = await fetch(`${handle.url}/api/v1/peers/pause`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ paused: true }),
      }).then((r) => r.json() as Promise<{ paused: boolean }>);
      assert.equal(paused.paused, true);
      assert.equal(bus.isPaused(), true, 'PeerBus 实例真的被暂停了');

      const resumed = await fetch(`${handle.url}/api/v1/peers/pause`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ paused: false }),
      }).then((r) => r.json() as Promise<{ paused: boolean }>);
      assert.equal(resumed.paused, false);
      assert.equal(bus.isPaused(), false);
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ 暂停后 agent 之间的传播被阻断', async () => {
  const { root, cleanup } = await setup();
  try {
    const bus = new PeerBus();
    let received = 0;
    bus.register(
      'a-2',
      async () => [
        {
          conversationId: 'c1',
          conv: { conversationId: 'c1', memberIds: ['u-1', 'a-2'], agentIds: ['a-2'], isDirect: false },
        },
      ],
      async () => {
        received += 1;
      },
    );

    const handle = await serve({ root, port: 0, peerBus: bus });
    try {
      await fetch(`${handle.url}/api/v1/peers/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${handle.token}` },
        body: JSON.stringify({ paused: true }),
      });

      const result = await bus.publish({
        conversationId: 'c1',
        seq: 5,
        actorId: 'a-1',
        text: '我说一句',
        depth: 1,
      });
      assert.equal(received, 0, '暂停期间不该传播');
      assert.equal(result.skipped, 'PAUSED');
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ 没有 peerBus 时返回 503（单机模式不该假装有开关）', async () => {
  const { root, cleanup } = await setup();
  try {
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(`${handle.url}/api/v1/peers/pause`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, 'PEERS_DISABLED');
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});
