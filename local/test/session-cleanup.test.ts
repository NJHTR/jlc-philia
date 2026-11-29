/**
 * 会话临时目录清理测试（§17 第 26 步）。
 *
 * 修的真问题：buildWorkerForCli 每次建新临时目录但没人清理，
 * 实测同一个 root 跑两次 sandbox-tmp 里就有两个目录。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildWorkerForCli } from '../src/worker-factory.js';
import { addWorkspace } from '../src/workspace.js';

const TEST_TIMEOUT = 60_000;

interface Setup {
  root: string;
  ws: string;
  cleanup: () => void;
}

async function setup(): Promise<Setup> {
  const root = mkdtempSync(join(tmpdir(), 'cl-'));
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  await addWorkspace(root, 'proj', ws);
  const agentDir = join(root, 'agents', 'a-code');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ writeScope: 'workspace', workspaces: ['proj'] }, null, 2),
    'utf8',
  );
  return { root, ws, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function tempsOf(root: string): string[] {
  const d = join(root, 'sandbox-tmp');
  return existsSync(d) ? readdirSync(d) : [];
}

// ══════════════════════════════════════════════════
// ★★★ 清理真的生效
// ══════════════════════════════════════════════════

test('★★★ stop 后临时目录被清理', { timeout: TEST_TIMEOUT }, async () => {
  const s = await setup();
  try {
    const w = await buildWorkerForCli({ agentId: 'a-code', root: s.root });
    assert.equal(tempsOf(s.root).length, 1, '构建后应有一个临时目录');

    await w.stop();
    assert.equal(tempsOf(s.root).length, 0, 'stop 后应被清理');
  } finally {
    s.cleanup();
  }
});

test('★★★ 多次构建-停止不累积（泄漏已修）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这是本步修的真问题〕
   * 修复前：同一个 root 跑两次 → sandbox-tmp 里两个目录。
   */
  const s = await setup();
  try {
    for (let i = 0; i < 3; i += 1) {
      const w = await buildWorkerForCli({ agentId: 'a-code', root: s.root });
      assert.equal(tempsOf(s.root).length, 1, `第 ${i + 1} 次构建后应只有 1 个`);
      await w.stop();
      assert.equal(tempsOf(s.root).length, 0, `第 ${i + 1} 次 stop 后应为 0`);
    }
  } finally {
    s.cleanup();
  }
});

test('★★ stop 可以调用两次（幂等）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么〕清理是幂等的（cleanupSessionTemp 对不存在返回 removed:false 不报错）。
   * 两次 stop 不该抛错。
   */
  const s = await setup();
  try {
    const w = await buildWorkerForCli({ agentId: 'a-code', root: s.root });
    await w.stop();
    await w.stop();
    assert.equal(tempsOf(s.root).length, 0);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 没有 run_command 时不需要清理
// ══════════════════════════════════════════════════

test('★★ writeScope=none 时不建临时目录，stop 也不报错', { timeout: TEST_TIMEOUT }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'cl-'));
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  await addWorkspace(root, 'proj', ws);
  const agentDir = join(root, 'agents', 'a-ro');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ writeScope: 'none', workspaces: ['proj'] }, null, 2),
    'utf8',
  );
  try {
    const w = await buildWorkerForCli({ agentId: 'a-ro', root });
    assert.equal(tempsOf(root).length, 0, 'read-only 不该建临时目录');
    await w.stop();
    assert.equal(tempsOf(root).length, 0, 'stop 后仍然是 0');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★★ 清理不影响其它 agent 的目录
// ══════════════════════════════════════════════════

test('★★ 停止一个 agent 不影响另一个的临时目录', { timeout: TEST_TIMEOUT }, async () => {
  const s = await setup();
  const agentDir = join(s.root, 'agents', 'b-code');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({ writeScope: 'workspace', workspaces: ['proj'] }, null, 2),
    'utf8',
  );
  try {
    const a = await buildWorkerForCli({ agentId: 'a-code', root: s.root });
    const b = await buildWorkerForCli({ agentId: 'b-code', root: s.root });
    assert.equal(tempsOf(s.root).length, 2);

    await a.stop();
    const left = tempsOf(s.root);
    assert.equal(left.length, 1, 'b 的目录应还在');
    assert.ok(left[0]?.startsWith('b-code-'), `剩下的应是 b 的（实际 ${String(left[0])}）`);

    await b.stop();
    assert.equal(tempsOf(s.root).length, 0);
  } finally {
    s.cleanup();
  }
});
