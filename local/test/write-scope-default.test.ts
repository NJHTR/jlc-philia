/**
 * 写权限的默认值测试。
 *
 * ★ 核心安全性质：**升级不能让已有 agent 凭空获得写权限**。
 *
 * 新增一个安全相关的配置字段时，最危险的错误是"默认给宽"。
 * 老配置文件里没有 `writeScope`，如果默认成 `'workspace'`，
 * 所有已有 agent 升级后立刻能改文件 —— 而没人做过这个决定。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { loadAgentConfig, agentPaths } from '../src/agent-state.js';

async function setup(root: string, agentId: string, config: unknown): Promise<void> {
  const p = agentPaths(root, agentId);
  await mkdir(join(root, 'agents', agentId), { recursive: true });
  await writeFile(p.config, JSON.stringify(config), 'utf8');
}

test('★★ 老配置（没有 writeScope）默认是 none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-cfg-'));
  try {
    // 模拟第 98 轮之前的配置文件：完全没有 writeScope 字段
    await setup(root, 'a-code', {
      model: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', thinking: true, reasoningEffort: 'high' },
      windowTokens: 32000,
      persona: { name: 'x', description: 'd', abilities: [], boundaries: [] },
      heartbeatMs: 0,
      tools: [],
      workspaces: ['jl'],
    });
    const cfg = await loadAgentConfig(root, 'a-code');
    assert.equal(cfg.writeScope, 'none', '老配置不能凭升级获得写权限');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 配置文件不存在时默认也是 none', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-cfg2-'));
  try {
    const cfg = await loadAgentConfig(root, 'nobody');
    assert.equal(cfg.writeScope, 'none');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★ 显式 workspace 才生效', async () => {
  const root = await mkdtemp(join(tmpdir(), 'jlc-cfg3-'));
  try {
    await setup(root, 'a-writer', { writeScope: 'workspace' });
    const cfg = await loadAgentConfig(root, 'a-writer');
    assert.equal(cfg.writeScope, 'workspace');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('★★ 非法值（比如 fs）被收紧成 none', async () => {
  /*
   * 文档 §7.2 明确：「`write_scope` 的最高值是 `workspace`，没有 `fs`」。
   * 如果有人在配置里手写 'fs'，不能被当成合法值放行。
   */
  const root = await mkdtemp(join(tmpdir(), 'jlc-cfg4-'));
  try {
    for (const bad of ['fs', 'FULL', 'yes', 'true', '', null]) {
      await setup(root, 'x', { writeScope: bad });
      const cfg = await loadAgentConfig(root, 'x');
      assert.equal(cfg.writeScope, 'none', `非法值 ${JSON.stringify(bad)} 应收紧成 none`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
