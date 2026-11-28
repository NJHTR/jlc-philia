/**
 * 记忆判定（确认 / 否决）测试。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 上一轮做完后，记忆**能看但不能操作**：
 *   接口能读，但没有"这条对/不对"的入口。
 *   而文档给的晋升路径①就是「人类确认」——
 *   **没有这个入口，候选永远升不了级，记忆永远是猜测。**
 *
 * ── 本组盯住四件事 ────────────────────────────────
 *
 * ① 确认 → ACTIVE（之后会进提示）
 * ② ★ 否决 → EXPIRED + 保留否决理由（不是删掉）
 * ③ ★ 状态机不许越界（已 ACTIVE 的不能再确认）
 * ④ 端到端：HTTP 端点真的改账本
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig } from '../src/agent-state.js';
import { ensureLayout } from '../src/paths.js';
import { writeSelf } from '../src/identity.js';
import {
  addMemory,
  confirmMemory,
  rejectMemory,
  loadLedger,
  loadForPrompt,
  MemoryError,
} from '../src/memory-ledger.js';
import { serve } from '../src/serve.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-judge-'));
  await ensureLayout(root);
  await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function baseInput(over: Record<string, unknown> = {}) {
  return {
    key: 'semantic:rule:x',
    layer: 'SEMANTIC' as const,
    scope: 'PROJECT' as const,
    scopeRef: 'jl',
    canonicalText: '验收单缺少审计审定金额字段时会被退回',
    provenance: { from: 'q', via: 'CONSOLIDATED' as const, at: '2026-11-28T10:00:00Z', confidence: 0.3 },
    evidence: 'c1#12: 少了金额',
    importance: 4,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① 确认
// ══════════════════════════════════════════════════

test('★ 确认后进提示（这是晋升路径①的实质）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    assert.equal((await loadForPrompt(root, 'a-1')).length, 0, '确认前不进提示');

    await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' });
    assert.equal((await loadForPrompt(root, 'a-1')).length, 1, '确认后进提示');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② ★ 否决
// ══════════════════════════════════════════════════

test('★ 否决后变 EXPIRED，且强度归零', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const entry = await rejectMemory(root, 'a-1', 'semantic:rule:x', { reason: '这条不对' });
    assert.equal(entry.status, 'EXPIRED');
    assert.equal(entry.strength, 0);
  } finally {
    await cleanup();
  }
});

test('★ 否决理由被保留（不是删掉，可追溯）', async () => {
  // 〔为什么〕"这条被否决"本身是信息：审计链要能回答为什么，
  // 而且同一件事反复被否能说明抽取规则有问题。
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const entry = await rejectMemory(root, 'a-1', 'semantic:rule:x', { reason: '金额字段其实不是必需的' });
    assert.match(entry.evidence, /人否决/);
    assert.match(entry.evidence, /金额字段其实不是必需的/);
    assert.match(entry.evidence, /少了金额/, '原证据也要留着');
  } finally {
    await cleanup();
  }
});

test('没给理由也能否决（不强迫人写）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const entry = await rejectMemory(root, 'a-1', 'semantic:rule:x');
    assert.match(entry.evidence, /人未给理由/);
  } finally {
    await cleanup();
  }
});

test('否决后不进提示', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await rejectMemory(root, 'a-1', 'semantic:rule:x');
    assert.equal((await loadForPrompt(root, 'a-1')).length, 0);
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 状态机不许越界
// ══════════════════════════════════════════════════

test('★ 已 ACTIVE 的不能再确认（防止重复抬高置信度）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' });
    await assert.rejects(
      confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' }),
      (e: unknown) => e instanceof MemoryError && e.code === 'FORBIDDEN',
    );
  } finally {
    await cleanup();
  }
});

test('★ 已 ACTIVE 的不能被否决（否决是"候选"的操作）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' });
    await assert.rejects(
      rejectMemory(root, 'a-1', 'semantic:rule:x'),
      (e: unknown) => e instanceof MemoryError && e.code === 'FORBIDDEN',
    );
  } finally {
    await cleanup();
  }
});

test('找不到的 key 报 INVALID_ENTRY（让 HTTP 层能返回 404）', async () => {
  const { root, cleanup } = await setup();
  try {
    await assert.rejects(
      rejectMemory(root, 'a-1', 'nope'),
      (e: unknown) => e instanceof MemoryError && e.code === 'INVALID_ENTRY',
    );
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ ★ 端到端 HTTP
// ══════════════════════════════════════════════════

test('★ POST confirm accept → 账本里变 ACTIVE', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(
        `${handle.url}/api/v1/agents/a-1/memory/${encodeURIComponent('semantic:rule:x')}/confirm`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${handle.token}`,
          },
          body: JSON.stringify({ verdict: 'accept' }),
        },
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { ok: boolean; status: string };
      assert.equal(body.ok, true);
      assert.equal(body.status, 'ACTIVE');

      const ledger = await loadLedger(root, 'a-1');
      assert.equal(ledger.entries[0]?.status, 'ACTIVE', '账本真的改了');
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ POST confirm reject → 账本里变 EXPIRED', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(
        `${handle.url}/api/v1/agents/a-1/memory/${encodeURIComponent('semantic:rule:x')}/confirm`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${handle.token}`,
          },
          body: JSON.stringify({ verdict: 'reject', reason: '不对' }),
        },
      );
      assert.equal(res.status, 200);
      const ledger = await loadLedger(root, 'a-1');
      assert.equal(ledger.entries[0]?.status, 'EXPIRED');
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ 已 ACTIVE 再确认 → 409（冲突，不是参数错）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' });
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(
        `${handle.url}/api/v1/agents/a-1/memory/${encodeURIComponent('semantic:rule:x')}/confirm`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${handle.token}`,
          },
          body: JSON.stringify({ verdict: 'accept' }),
        },
      );
      assert.equal(res.status, 409);
      const body = (await res.json()) as { code: string };
      assert.equal(body.code, 'FORBIDDEN');
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ 不存在的 key → 404', async () => {
  const { root, cleanup } = await setup();
  try {
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(
        `${handle.url}/api/v1/agents/a-1/memory/nope/confirm`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${handle.token}`,
          },
          body: JSON.stringify({ verdict: 'accept' }),
        },
      );
      assert.equal(res.status, 404);
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});

test('★ 确认后接口的分组把这条移到"生效"', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', baseInput());
    const handle = await serve({ root, port: 0 });
    try {
      const auth = { Authorization: `Bearer ${handle.token}` };
      const before = (await (await fetch(`${handle.url}/api/v1/agents/a-1/memory`, { headers: auth })).json()) as {
        counts: { candidate: number; active: number };
      };
      assert.equal(before.counts.candidate, 1);

      await fetch(
        `${handle.url}/api/v1/agents/a-1/memory/${encodeURIComponent('semantic:rule:x')}/confirm`,
        {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ verdict: 'accept' }),
        },
      );

      const after = (await (await fetch(`${handle.url}/api/v1/agents/a-1/memory`, { headers: auth })).json()) as {
        counts: { candidate: number; active: number };
        groups: Array<{ items: Array<{ inPrompt: boolean }> }>;
      };
      assert.equal(after.counts.candidate, 0);
      assert.equal(after.counts.active, 1);
      const allItems = after.groups.flatMap((g) => g.items);
      assert.equal(allItems[0]?.inPrompt, true, '界面会把它标成"影响行为"');
    } finally {
      await handle.close();
    }
  } finally {
    await cleanup();
  }
});
