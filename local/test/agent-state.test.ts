/**
 * per-agent 私有状态的测试。
 *
 * 核心命题（体系 §13.1、§4.3）：
 *   **Agent 的"个体性"来自身份、连续性、自主性、可观察。**
 *   其中「连续性」= 它自己的记忆与轨迹，**不能和别人共享**。
 *
 * 所以这里要证明：
 *   ① 两个 agent 的目录、配置、痕迹互不干扰
 *   ② 配置是 per-agent 的（模型、窗口、persona 可以不同）
 *   ③ 痕迹落盘，重启后还在（这是内存日志做不到的）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';

import {
  agentPaths,
  loadAgentConfig,
  ensureAgentConfig,
  modelConfigOf,
  appendWakeTrace,
  readWakeTraces,
  DEFAULT_AGENT_CONFIG,
} from '../src/agent-state.js';

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-agentstate-'));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// ── ① 目录隔离 ──────────────────────────────────────

test('两个 agent 的目录不同，且都在 agents/ 下', async () => {
  await withRoot(async (root) => {
    const a = agentPaths(root, 'a-1');
    const b = agentPaths(root, 'a-2');

    assert.notEqual(a.dir, b.dir);
    assert.ok(a.dir.endsWith('agents\\a-1') || a.dir.endsWith('agents/a-1'));
    assert.ok(b.dir.endsWith('agents\\a-2') || b.dir.endsWith('agents/a-2'));
  });
});

test('agentId 里的路径穿越被拒绝', async () => {
  await withRoot(async (root) => {
    assert.throws(() => agentPaths(root, '../evil'));
    assert.throws(() => agentPaths(root, 'a/../../x'));
  });
});

test('ensureAgentConfig 建出 config + workspace + memory 三样', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');
    const p = agentPaths(root, 'a-1');

    assert.ok(existsSync(p.config), 'config.json 应存在');
    assert.ok(existsSync(p.workspace), 'workspace/ 应存在');
    assert.ok(existsSync(p.memory), 'memory/ 应存在');
  });
});

// ── ② 配置是 per-agent 的 ───────────────────────────

test('两个 agent 可以有不同模型与窗口（不是全局一份）', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-fast', {
      model: { ...DEFAULT_AGENT_CONFIG.model, model: 'deepseek-flash' },
      windowTokens: 32_000,
    });
    await ensureAgentConfig(root, 'a-deep', {
      model: { ...DEFAULT_AGENT_CONFIG.model, model: 'deepseek-v4-pro', reasoningEffort: 'low' },
      windowTokens: 128_000,
    });

    const fast = await loadAgentConfig(root, 'a-fast');
    const deep = await loadAgentConfig(root, 'a-deep');

    assert.equal(fast.model.model, 'deepseek-flash');
    assert.equal(deep.model.model, 'deepseek-v4-pro');
    assert.equal(fast.windowTokens, 32_000);
    assert.equal(deep.windowTokens, 128_000);
    assert.equal(deep.model.reasoningEffort, 'low', 'effort 也应 per-agent');
  });
});

test('persona 也是 per-agent 的', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-contract', {
      persona: {
        name: '合同助手',
        description: '擅长合同条款与验收单',
        abilities: ['读合同', '核对条款'],
        boundaries: ['不能替人签字'],
      },
    });
    await ensureAgentConfig(root, 'a-code', {
      persona: {
        name: '代码助手',
        description: '擅长改代码',
        abilities: ['读代码', '写补丁'],
        boundaries: ['不能改别人的工作区'],
      },
    });

    const c = await loadAgentConfig(root, 'a-contract');
    const k = await loadAgentConfig(root, 'a-code');

    assert.equal(c.persona.name, '合同助手');
    assert.equal(k.persona.name, '代码助手');
    assert.deepEqual(c.persona.abilities, ['读合同', '核对条款']);
    assert.deepEqual(k.persona.abilities, ['读代码', '写补丁']);
  });
});

test('读不存在的配置返回默认值，且不落盘（读无副作用）', async () => {
  await withRoot(async (root) => {
    const cfg = await loadAgentConfig(root, 'a-new');
    assert.equal(cfg.agentId, 'a-new');
    assert.equal(cfg.windowTokens, DEFAULT_AGENT_CONFIG.windowTokens);

    // 读不该创建文件
    assert.equal(existsSync(agentPaths(root, 'a-new').config), false);
  });
});

test('老配置缺字段时用默认值补（向前兼容）', async () => {
  await withRoot(async (root) => {
    const p = agentPaths(root, 'a-old');
    await ensureAgentConfig(root, 'a-old');
    // 手写一个只有部分字段的配置
    const { writeFileAtomic } = await import('../src/fsx.js');
    await writeFileAtomic(p.config, JSON.stringify({ agentId: 'a-old', windowTokens: 8000 }));

    const cfg = await loadAgentConfig(root, 'a-old');
    assert.equal(cfg.windowTokens, 8000, '已有的值保留');
    assert.equal(cfg.model.model, DEFAULT_AGENT_CONFIG.model.model, '缺的用默认');
    assert.ok(Array.isArray(cfg.persona.boundaries));
  });
});

test('modelConfigOf 把 per-agent 模型配置转成 ModelConfig', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1', {
      model: { ...DEFAULT_AGENT_CONFIG.model, model: 'my-model', thinking: false },
    });
    const cfg = await loadAgentConfig(root, 'a-1');
    const mc = modelConfigOf(cfg, 'sk-test');

    assert.equal(mc.model, 'my-model');
    assert.equal(mc.thinking, false);
    assert.equal(mc.apiKey, 'sk-test');
    assert.equal(mc.baseUrl, cfg.model.baseUrl);
  });
});

// ── ③ 痕迹落盘 ──────────────────────────────────────

test('唤醒痕迹落盘，重启后还能读到（内存日志做不到）', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');

    await appendWakeTrace(root, 'a-1', {
      at: '2026-01-01T00:00:00Z',
      agentId: 'a-1',
      conversationId: 'c-1',
      source: 'MESSAGE',
      seq: 5,
      reason: '单聊',
      decision: 'WATCH',
      skippedReason: '与我无关',
    });

    // 模拟重启：只从磁盘读
    const traces = await readWakeTraces(root, 'a-1');
    assert.equal(traces.length, 1);
    assert.equal(traces[0]?.decision, 'WATCH');
    assert.equal(traces[0]?.skippedReason, '与我无关');
  });
});

test('痕迹按 agent 隔离：a-1 的痕迹不出现在 a-2 里', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');
    await ensureAgentConfig(root, 'a-2');

    await appendWakeTrace(root, 'a-1', {
      at: 't1', agentId: 'a-1', conversationId: 'c-1',
      source: 'MESSAGE', seq: 1, reason: 'x', decision: 'SPEAK',
    });
    await appendWakeTrace(root, 'a-2', {
      at: 't2', agentId: 'a-2', conversationId: 'c-1',
      source: 'MENTION', seq: 2, reason: 'y', decision: 'WATCH',
    });

    const t1 = await readWakeTraces(root, 'a-1');
    const t2 = await readWakeTraces(root, 'a-2');

    assert.equal(t1.length, 1);
    assert.equal(t2.length, 1);
    assert.equal(t1[0]?.agentId, 'a-1');
    assert.equal(t2[0]?.agentId, 'a-2');
    assert.notEqual(t1[0]?.seq, t2[0]?.seq);
  });
});

test('痕迹是 append-only：多次写入按顺序累积', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');
    for (let i = 1; i <= 5; i += 1) {
      await appendWakeTrace(root, 'a-1', {
        at: `t${i}`, agentId: 'a-1', conversationId: 'c-1',
        source: 'MESSAGE', seq: i, reason: `第${i}条`, decision: 'WATCH',
      });
    }
    const traces = await readWakeTraces(root, 'a-1');
    assert.equal(traces.length, 5);
    assert.deepEqual(traces.map((t) => t.seq), [1, 2, 3, 4, 5]);
  });
});

test('痕迹读最近 N 条（尾部），不是从头', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');
    for (let i = 1; i <= 20; i += 1) {
      await appendWakeTrace(root, 'a-1', {
        at: `t${i}`, agentId: 'a-1', conversationId: 'c-1',
        source: 'MESSAGE', seq: i, reason: '', decision: 'WATCH',
      });
    }
    const recent = await readWakeTraces(root, 'a-1', 5);
    assert.deepEqual(recent.map((t) => t.seq), [16, 17, 18, 19, 20]);
  });
});

test('坏行被跳过，不让整次读取失败', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');
    await appendWakeTrace(root, 'a-1', {
      at: 't1', agentId: 'a-1', conversationId: 'c-1',
      source: 'MESSAGE', seq: 1, reason: '', decision: 'WATCH',
    });
    const p = agentPaths(root, 'a-1');
    const { writeFileAtomic } = await import('../src/fsx.js');
    const good = await readFile(p.wakes, 'utf8');
    await writeFileAtomic(p.wakes, `${good}{坏行\n`);

    const traces = await readWakeTraces(root, 'a-1');
    assert.equal(traces.length, 1, '坏行应被跳过，好的那条还在');
  });
});
