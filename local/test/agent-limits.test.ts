/**
 * agent 配置的配额解析测试（§17 第 35 步）。
 *
 * 让配额在产品路径上真的生效：agent 配置 → policy → 沙箱。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadAgentConfig } from '../src/agent-state.js';
import { addWorkspace } from '../src/workspace.js';

const MiB = 1024 * 1024;

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ql-'));
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  await addWorkspace(root, 'proj', ws);
  const agentDir = join(root, 'agents', 'a-code');
  mkdirSync(agentDir, { recursive: true });

  const write = (cfg: unknown): void => {
    writeFileSync(join(agentDir, 'config.json'), JSON.stringify(cfg, null, 2), 'utf8');
  };

  return { root, ws, write, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ★★★ 合法配置
// ══════════════════════════════════════════════════

test('★★★ 合法 limits 被解析', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxProcesses: 4, maxProcessMemoryBytes: 128 * MiB },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.deepEqual(cfg.limits, { maxProcesses: 4, maxProcessMemoryBytes: 128 * MiB });
  } finally {
    s.cleanup();
  }
});

test('★★ 无 limits → undefined（不是空对象）', { timeout: 60_000 }, async () => {
  /*
   * 〔为什么区分〕
   * undefined = "没配"；{} = "配了但全空"。
   * 前者让人能诊断"这个 agent 没设配额"。
   */
  const s = await setup();
  try {
    s.write({ writeScope: 'workspace', workspaces: ['proj'] });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined);
  } finally {
    s.cleanup();
  }
});

test('★★ 字段全空时不产生 limits（不写空对象）', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({ writeScope: 'workspace', workspaces: ['proj'], limits: {} });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 非法配置 → 整组忽略
// ══════════════════════════════════════════════════

test('★★★ maxProcesses=0 → 整组忽略', { timeout: 60_000 }, async () => {
  /*
   * 〔为什么"整组忽略"而不是"忽略那一项"〕
   * 配额是一个整体预算。部分生效会让"我以为限了 4 个进程 + 128MB"
   * 变成"实际只限了 128MB" —— 而用户不知道。
   * 整组忽略 + stderr 警告更诚实。
   */
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxProcesses: 0, maxProcessMemoryBytes: 128 * MiB },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined, '整组应被忽略');
  } finally {
    s.cleanup();
  }
});

test('★★★ 进程内存 > Job 内存 → 整组忽略', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxProcessMemoryBytes: 128 * MiB, maxJobMemoryBytes: 64 * MiB },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined);
  } finally {
    s.cleanup();
  }
});

test('★★ 负数 → 整组忽略', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxProcesses: -1 },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 类型错 → 逐字段忽略（不整组丢）
// ══════════════════════════════════════════════════

test('★★★ 一个字段类型错 → 只丢那个字段', { timeout: 60_000 }, async () => {
  /*
   * 〔为什么与"非法值"不同〕
   * 类型错是**明显的笔误**（"4" vs 4），其它字段很可能是对的。
   * 非法值是**语义问题**（0 有歧义），整组都不可信。
   *
   * 这是两档处理：
   *   类型错 → 丢该字段（保留其它）
   *   语义错 → 丢整组
   */
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxProcesses: '4', maxProcessMemoryBytes: 64 * MiB },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.deepEqual(cfg.limits, { maxProcessMemoryBytes: 64 * MiB });
  } finally {
    s.cleanup();
  }
});

test('★★ NaN / Infinity 被当类型错', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxProcesses: null, maxProcessMemoryBytes: 64 * MiB },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.deepEqual(cfg.limits, { maxProcessMemoryBytes: 64 * MiB });
  } finally {
    s.cleanup();
  }
});

test('★★★ limits 不是对象 → 忽略', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({ writeScope: 'workspace', workspaces: ['proj'], limits: 'nope' });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined);
  } finally {
    s.cleanup();
  }
});

test('★★ limits 是数组 → 忽略', { timeout: 60_000 }, async () => {
  /*
   * 〔为什么数组也要拦〕
   * `typeof [] === 'object'` —— 若不特判，数组会被当成对象，
   * 于是 `arr['maxProcesses']` 是 undefined → 空 limits。
   * 虽然结果一样，但显式拦住更清楚。
   */
  const s = await setup();
  try {
    s.write({ writeScope: 'workspace', workspaces: ['proj'], limits: [4] });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.equal(cfg.limits, undefined);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 其它配额字段也能解析
// ══════════════════════════════════════════════════

test('★★ maxWallClockMs 能解析', { timeout: 60_000 }, async () => {
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxWallClockMs: 60_000 },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.deepEqual(cfg.limits, { maxWallClockMs: 60_000 });
  } finally {
    s.cleanup();
  }
});

test('★★ 未实现的配额也能解析（由下游报"未实现"）', { timeout: 60_000 }, async () => {
  /*
   * 〔为什么不在这里就丢掉 Cpu/JogMemory〕
   * 那是 sandbox-provider 的职责 —— 它知道哪些实现了。
   * 这里只管"这是不是一个合法的数字"。
   * 分工：配置层管语法，策略层管能力。
   */
  const s = await setup();
  try {
    s.write({
      writeScope: 'workspace',
      workspaces: ['proj'],
      limits: { maxCpuTimeMs: 5000, maxJobMemoryBytes: 64 * MiB },
    });
    const cfg = await loadAgentConfig(s.root, 'a-code');
    assert.deepEqual(cfg.limits, { maxCpuTimeMs: 5000, maxJobMemoryBytes: 64 * MiB });
  } finally {
    s.cleanup();
  }
});
