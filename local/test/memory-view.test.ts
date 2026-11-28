/**
 * 记忆视图与 API 端点测试。
 *
 * ── 为什么需要这一轮 ────────────────────────────────
 *
 * 在此之前记忆只存在于文件里。人能读到它的唯一方式是我在对话里贴出来。
 *
 * > **看不到的记忆是不可信的。**
 *
 * 本轮加 `GET /api/v1/agents/:id/memory` 与记忆面板，让"它学到了什么"可见。
 *
 * ── 本组盯住四件事 ────────────────────────────────
 *
 * ① **`inPrompt` 必须准确反映 ACTIVE** —— 界面靠它区分"会怎么做事"与"只是猜测"。
 * ② ★ **CANDIDATE 必须标成不影响行为**（硬规则①的界面体现）。
 * ③ **三分法归类正确**（偏好/知识/自我认知）。
 * ④ **BROKEN 证据要被计数**（文档说它应该是零，非零说明闸门有 bug）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  toMemoryView,
  memoryOverview,
  categoryOf,
  type MemoryEntry,
} from '../src/memory-ledger.js';
import { ensureAgentConfig } from '../src/agent-state.js';
import { addMemory, confirmMemory, loadLedger, computeConsolidationLevel } from '../src/memory-ledger.js';
import { serve } from '../src/serve.js';
import { writeSelf } from '../src/identity.js';
import { ensureLayout } from '../src/paths.js';

function entry(over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    key: 'semantic:rule:x',
    layer: 'SEMANTIC',
    scope: 'PROJECT',
    scopeRef: 'jl',
    canonicalText: '验收单必须有审计审定金额字段',
    status: 'ACTIVE',
    confidence: 0.8,
    provenance: { from: 'u-1', via: 'USER_CONFIRMED', at: '2026-11-28T10:00:00Z', confidence: 0.8 },
    evidence: 'q1#12: 用户原话「少了金额」',
    supersedesId: null,
    expiresAt: null,
    importance: 4,
    strength: 1,
    lastRecalledAt: null,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① inPrompt 与状态
// ══════════════════════════════════════════════════

test('★ ACTIVE → inPrompt = true（界面据此说"正在影响行为"）', () => {
  const v = toMemoryView(entry({ status: 'ACTIVE' }));
  assert.equal(v.inPrompt, true);
  assert.equal(v.statusLabel, '已生效');
});

test('★ CANDIDATE → inPrompt = false（硬规则①的界面体现）', () => {
  const v = toMemoryView(entry({ status: 'CANDIDATE', confidence: 0.3 }));
  assert.equal(v.inPrompt, false);
  assert.equal(v.statusLabel, '待确认');
});

test('其余状态都不在提示里', () => {
  for (const status of ['ARCHIVED', 'EXPIRED', 'SUPERSEDED'] as const) {
    assert.equal(toMemoryView(entry({ status })).inPrompt, false, status);
  }
});

test('状态中文说法齐全（界面不再自己映射）', () => {
  const labels = (['CANDIDATE', 'ACTIVE', 'SUPERSEDED', 'ARCHIVED', 'EXPIRED'] as const).map(
    (s) => toMemoryView(entry({ status: s })).statusLabel,
  );
  assert.deepEqual(labels, ['待确认', '已生效', '已被取代', '已归档', '已过期']);
});

// ══════════════════════════════════════════════════
// ② 三分法归类
// ══════════════════════════════════════════════════

test('★ 三分法归类正确', () => {
  assert.equal(categoryOf(entry({ scope: 'SELF', layer: 'SEMANTIC' })), 'self');
  assert.equal(categoryOf(entry({ scope: 'PERSON', layer: 'RELATION' })), 'preference');
  assert.equal(categoryOf(entry({ scope: 'PROJECT_USER', layer: 'RELATION' })), 'preference');
  assert.equal(categoryOf(entry({ scope: 'PROJECT', layer: 'SEMANTIC' })), 'rule');
});

// ══════════════════════════════════════════════════
// ③ ★ BROKEN 证据
// ══════════════════════════════════════════════════

test('★ 空证据被标成 BROKEN（文档：应该是零，非零说明闸门有 bug）', () => {
  const v = toMemoryView(entry({ evidence: '' }));
  assert.equal(v.evidenceState, 'BROKEN');
});

test('★ 有证据时标 LIVE', () => {
  assert.equal(toMemoryView(entry()).evidenceState, 'LIVE');
});

test('★ 总览统计 BROKEN 数量', () => {
  const ledger = {
    version: 1,
    entries: [entry({ key: 'a', evidence: '' }), entry({ key: 'b' })],
  };
  const ov = memoryOverview('a-1', ledger, { level: 0, band: '新人' });
  assert.equal(ov.brokenEvidence, 1);
});

// ══════════════════════════════════════════════════
// ④ 总览
// ══════════════════════════════════════════════════

test('★ 总览按三分法分组，且生效的排在前面', () => {
  const ledger = {
    version: 1,
    entries: [
      entry({ key: 'p1', scope: 'PERSON', layer: 'RELATION', status: 'CANDIDATE' }),
      entry({ key: 'p2', scope: 'PERSON', layer: 'RELATION', status: 'ACTIVE' }),
      entry({ key: 'r1', scope: 'PROJECT', layer: 'SEMANTIC' }),
      entry({ key: 's1', scope: 'SELF', layer: 'SEMANTIC' }),
    ],
  };
  const ov = memoryOverview('a-1', ledger, { level: 0.5, band: '普通' });
  const pref = ov.groups.find((g) => g.category === 'preference');
  assert.ok(pref !== undefined);
  assert.equal(pref.items[0]?.key, 'p2', '生效的排第一');
  assert.equal(pref.items[1]?.key, 'p1');
  assert.equal(ov.groups.find((g) => g.category === 'rule')?.items.length, 1);
  assert.equal(ov.groups.find((g) => g.category === 'self')?.items.length, 1);
});

test('计数正确', () => {
  const ledger = {
    version: 1,
    entries: [
      entry({ key: 'a', status: 'ACTIVE' }),
      entry({ key: 'b', status: 'CANDIDATE' }),
      entry({ key: 'c', status: 'ARCHIVED' }),
      entry({ key: 'd', status: 'EXPIRED' }),
      entry({ key: 'e', status: 'SUPERSEDED' }),
    ],
  };
  const ov = memoryOverview('a-1', ledger, { level: 0, band: '新人' });
  assert.deepEqual(ov.counts, {
    total: 5,
    active: 1,
    candidate: 1,
    archived: 1,
    expired: 1,
    superseded: 1,
  });
});

// ══════════════════════════════════════════════════
// ⑤ ★ 端到端：HTTP 端点
// ══════════════════════════════════════════════════

test('★ GET /api/v1/agents/:id/memory 返回三分法分组', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-memory-api-'));
  try {
    await ensureLayout(root);
    await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
    await ensureAgentConfig(root, 'a-1');
    await addMemory(root, 'a-1', {
      key: 'relation:preference:发函先问',
      layer: 'RELATION',
      scope: 'PERSON',
      scopeRef: 'u-1',
      canonicalText: '对外发函前必须先列出缺少的要件清单再问人',
      provenance: { from: 'u-1', via: 'USER_CONFIRMED', at: '2026-11-28T10:00:00Z', confidence: 0.9 },
      evidence: 'u-1 原话：先问我，别自己编',
      importance: 5,
      status: 'ACTIVE',
      confidence: 0.9,
    });

    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(`${handle.url}/api/v1/agents/a-1/memory`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        groups: Array<{ category: string; items: Array<{ text: string; inPrompt: boolean }> }>;
        counts: { active: number };
      };
      const pref = body.groups.find((g) => g.category === 'preference');
      assert.ok(pref !== undefined, '应该有"偏好"分组');
      assert.match(pref.items[0]?.text ?? '', /发函/);
      assert.equal(pref.items[0]?.inPrompt, true, 'ACTIVE 应标成影响行为');
      assert.equal(body.counts.active, 1);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 没有记忆的 agent 返回空分组（不是 404）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-memory-empty-'));
  try {
    await ensureLayout(root);
    await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
    await ensureAgentConfig(root, 'a-1');
    const handle = await serve({ root, port: 0 });
    try {
      const res = await fetch(`${handle.url}/api/v1/agents/a-1/memory`, {
        headers: { Authorization: `Bearer ${handle.token}` },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { counts: { total: number }; groups: unknown[] };
      assert.equal(body.counts.total, 0);
      assert.equal(body.groups.length, 3, '三个分组都在，只是空');
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ⑥ ★ 端到端：确认后从"待确认"变"生效"
// ══════════════════════════════════════════════════

test('★ 确认一条候选后，它在接口里变成"影响行为"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-memory-confirm-'));
  try {
    await ensureLayout(root);
    await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
    await ensureAgentConfig(root, 'a-1');
    await addMemory(root, 'a-1', {
      key: 'semantic:rule:候选',
      layer: 'SEMANTIC',
      scope: 'PROJECT',
      scopeRef: 'jl',
      canonicalText: '这是一条待确认的规律',
      provenance: { from: 'q', via: 'CONSOLIDATED', at: '2026-11-28T10:00:00Z', confidence: 0.3 },
      evidence: 'q1#1: 片段',
      importance: 3,
    });

    const handle = await serve({ root, port: 0 });
    try {
      const before = (await (
        await fetch(`${handle.url}/api/v1/agents/a-1/memory`, {
          headers: { Authorization: `Bearer ${handle.token}` },
        })
      ).json()) as { counts: { candidate: number; active: number } };
      assert.equal(before.counts.candidate, 1);
      assert.equal(before.counts.active, 0);

      await confirmMemory(root, 'a-1', 'semantic:rule:候选', { by: 'human' });

      const after = (await (
        await fetch(`${handle.url}/api/v1/agents/a-1/memory`, {
          headers: { Authorization: `Bearer ${handle.token}` },
        })
      ).json()) as { counts: { candidate: number; active: number } };
      assert.equal(after.counts.candidate, 0);
      assert.equal(after.counts.active, 1);
    } finally {
      await handle.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('资历随记忆积累变化', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-memory-level-'));
  try {
    await ensureLayout(root);
    await writeSelf(root, { actorId: 'u-1', displayName: '老王' });
    await ensureAgentConfig(root, 'a-1');
    for (let i = 0; i < 40; i += 1) {
      await addMemory(root, 'a-1', {
        key: `semantic:rule:k${i}`,
        layer: 'SEMANTIC',
        scope: 'PROJECT',
        scopeRef: 'jl',
        canonicalText: `第 ${i} 条规律`,
        provenance: { from: 'u', via: 'USER_CONFIRMED', at: '2026-11-28T10:00:00Z', confidence: 0.9 },
        evidence: 'e',
        importance: 3,
        status: 'ACTIVE',
        confidence: 0.9,
      });
    }
    const ledger = await loadLedger(root, 'a-1');
    const level = computeConsolidationLevel(ledger, { activeDays: 0 });
    // 40/200 * 0.4 = 0.08 → 仍是新人
    assert.ok(level.level > 0 && level.level <= 0.1);
    assert.equal(level.band, '新人');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
