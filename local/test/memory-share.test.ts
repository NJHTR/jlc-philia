/**
 * 记忆投递与确认：晋升分级 + 同源判定。
 *
 * 设计见 `docs/memory-share-design.md` §5.3 / §5.4。
 *
 * ══════════════════════════════════════════════════
 * 这一轮解决的问题
 * ══════════════════════════════════════════════════
 *
 * 用户问：「有可能不是发给人的呢？agent 直接也可以吧」
 *
 * 答案是**可以，但后果不同**：
 *
 *   人确认     → 直接 ACTIVE（记忆 §1.6.5 路径①，名字就叫「人类确认」）
 *   agent 确认 → 只计一次复现，仍为 CANDIDATE
 *
 * 三条依据：
 *
 * 1. 记忆 §1.6.5 路径①的名字就是「**人类**确认」——文档把人写进了路径名。
 * 2. 记忆 §1.6.5：「confidence 只来自**确认**与**结果**」。
 *    agent 的同意既不是人的确认，也不是"结果"（它没让这条记忆去干活）——
 *    它是**另一个样本**，属于路径②（独立复现）。
 * 3. 协作 §18.2「知识污染」：A 猜的 → B 信了 → C 引用 → **变成事实**。
 *    如果 agent 的同意直接给 ACTIVE，这条风险会加速。
 *
 * ══════════════════════════════════════════════════
 * 为什么还要"同源判定"（§5.4）
 * ══════════════════════════════════════════════════
 *
 * 记忆 §1.6.5 路径②要求「在**新的** episode 上再观察到一致结论」。
 *
 * 若三个 agent 看到的是**同一批证据**然后都同意，
 * 那不是三次复现，是**一次复现被看了三遍**。
 *
 * > 三个人听到同一句谣言，不等于三个人验证过它。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureAgentConfig } from '../src/agent-state.js';
import {
  addMemory,
  confirmMemory,
  loadForPrompt,
  REPRODUCTION_THRESHOLD,
  MemoryError,
} from '../src/memory-ledger.js';

async function setup(): Promise<{ root: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-share-'));
  await ensureAgentConfig(root, 'a-1');
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function base(over: Record<string, unknown> = {}) {
  return {
    key: 'semantic:rule:x',
    layer: 'SEMANTIC' as const,
    scope: 'PROJECT' as const,
    scopeRef: 'jl',
    canonicalText: '验收单缺少审计审定金额字段时会被退回',
    provenance: {
      from: 'q',
      via: 'CONSOLIDATED' as const,
      at: '2026-11-28T10:00:00Z',
      confidence: 0.3,
    },
    evidence: 'c1#12: 少了金额',
    importance: 4,
    ...over,
  };
}

// ══════════════════════════════════════════════════
// ① 人确认 → ACTIVE
// ══════════════════════════════════════════════════

test('★ 人确认 → 立即 ACTIVE，并且进提示', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base());
    assert.equal((await loadForPrompt(root, 'a-1')).length, 0, '确认前不进提示');

    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' });
    assert.equal(e.status, 'ACTIVE');
    assert.equal(e.provenance.via, 'USER_CONFIRMED');
    assert.equal((await loadForPrompt(root, 'a-1')).length, 1, '确认后进提示');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ② ★ agent 确认 → 仍是 CANDIDATE
// ══════════════════════════════════════════════════

test('★ agent 确认一次 → 状态仍是 CANDIDATE（不直接生效）', async () => {
  // 〔为什么这条最重要〕这是本设计防知识污染的第一道闸门。
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base());
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-writer',
      evidenceKeys: ['c1#99: 另一处的凭证'],
    });

    assert.equal(e.status, 'CANDIDATE', 'agent 同意不许直接 ACTIVE');
    assert.equal(e.reproductionCount, 1);
    assert.equal((await loadForPrompt(root, 'a-1')).length, 0, '仍不进提示');
  } finally {
    await cleanup();
  }
});

test('★ agent 确认不动 confidence（§1.6.5：只来自确认与结果）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ confidence: 0.3 }));
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-writer',
      evidenceKeys: ['c1#99'],
    });
    assert.equal(e.confidence, 0.3, 'agent 的同意不该抬高置信度');
  } finally {
    await cleanup();
  }
});

test('★ agent 的 via 不被改成 USER_CONFIRMED', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base());
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-writer',
      evidenceKeys: ['c1#99'],
    });
    assert.notEqual(e.provenance.via, 'USER_CONFIRMED');
    assert.equal(e.provenance.via, 'CONSOLIDATED', '保持原来源');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ③ ★ 同源判定
// ══════════════════════════════════════════════════

test('★ 同源附和**不计**复现（三个人看同一份证据 ≠ 三次验证）', async () => {
  const { root, cleanup } = await setup();
  try {
    // 记忆里已有证据 c1#12
    await addMemory(root, 'a-1', base({ evidenceKeys: ['c1#12'] }));

    // 三个 agent 都只看到 c1#12
    for (const who of ['agent:a-2', 'agent:a-3', 'agent:a-4']) {
      const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
        by: who,
        evidenceKeys: ['c1#12'],
      });
      assert.equal(e.status, 'CANDIDATE', `${who} 的同源附和不该晋升`);
    }

    const final = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-5',
      evidenceKeys: ['c1#12'],
    });
    assert.equal(final.reproductionCount, 0, '同源附和一次都没算');
    assert.equal(final.status, 'CANDIDATE');
  } finally {
    await cleanup();
  }
});

test('★ 同源附和有留痕，但注明"不计复现"', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ evidenceKeys: ['c1#12'] }));
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-2',
      evidenceKeys: ['c1#12'],
    });
    assert.match(e.evidence, /同源附和/);
    assert.match(e.evidence, /不计复现/);
  } finally {
    await cleanup();
  }
});

test('★ 有**新证据**才算独立复现', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ evidenceKeys: ['c1#12'] }));
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-2',
      evidenceKeys: ['c9#77: 另一张验收单也退了'],
    });
    assert.equal(e.reproductionCount, 1);
    assert.deepEqual(e.evidenceKeys, ['c1#12', 'c9#77: 另一张验收单也退了']);
  } finally {
    await cleanup();
  }
});

test('★ 混合：一部分重复一部分新 → 仍算一次独立复现', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ evidenceKeys: ['c1#12'] }));
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
      by: 'agent:a-2',
      evidenceKeys: ['c1#12', 'c8#70'],
    });
    assert.equal(e.reproductionCount, 1, '只要有一条新的就算独立观察');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ④ ★ 达到 N=3 才 ACTIVE
// ══════════════════════════════════════════════════

test(`★ ${REPRODUCTION_THRESHOLD} 次独立复现才升 ACTIVE`, async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ evidenceKeys: ['e0'] }));

    for (let i = 1; i <= REPRODUCTION_THRESHOLD; i += 1) {
      const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
        by: `agent:a-${i}`,
        evidenceKeys: [`e${i}`],
      });
      if (i < REPRODUCTION_THRESHOLD) {
        assert.equal(e.status, 'CANDIDATE', `第 ${i} 次还不够`);
      } else {
        assert.equal(e.status, 'ACTIVE', `第 ${i} 次应该晋升`);
      }
    }
  } finally {
    await cleanup();
  }
});

test('★ 独立复现凑够后，置信度低于人确认（0.7 vs 0.8）', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ evidenceKeys: ['e0'], confidence: 0.3 }));
    let last;
    for (let i = 1; i <= REPRODUCTION_THRESHOLD; i += 1) {
      last = await confirmMemory(root, 'a-1', 'semantic:rule:x', {
        by: `agent:a-${i}`,
        evidenceKeys: [`e${i}`],
      });
    }
    assert.equal(last?.status, 'ACTIVE');
    assert.ok((last?.confidence ?? 1) <= 0.7, '统计证据该低于人确认');
  } finally {
    await cleanup();
  }
});

// ══════════════════════════════════════════════════
// ⑤ 状态机边界不变
// ══════════════════════════════════════════════════

test('已 ACTIVE 的不能再被 agent 确认', async () => {
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base());
    await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'human' });
    await assert.rejects(
      confirmMemory(root, 'a-1', 'semantic:rule:x', {
        by: 'agent:a-2',
        evidenceKeys: ['x'],
      }),
      (err: unknown) => err instanceof MemoryError && err.code === 'FORBIDDEN',
    );
  } finally {
    await cleanup();
  }
});

test('没给 evidenceKeys 的 agent 确认 = 同源附和（不计复现）', async () => {
  // 〔为什么这样定〕没有证据支持的"我同意"就是没有新观察。
  const { root, cleanup } = await setup();
  try {
    await addMemory(root, 'a-1', base({ evidenceKeys: ['c1#12'] }));
    const e = await confirmMemory(root, 'a-1', 'semantic:rule:x', { by: 'agent:a-2' });
    assert.equal(e.reproductionCount, 0);
    assert.equal(e.status, 'CANDIDATE');
  } finally {
    await cleanup();
  }
});
