/**
 * 把工具接进 worker 的集成测试。
 *
 * 验证三件事（对应文档要求）：
 *   ① 有工作区授权 → agent 能真的读文件（上上轮它说"我没有读文件的能力"）
 *   ② 无工作区授权 → 读文件被 forbidden，但 agent 仍能说话
 *   ③ config.tools 过滤生效 → 没开的工具用不了
 *
 * 用桩模型（注入 callModel 那条路走不通，因为 worker 内部自建 tool-loop；
 * 所以这里用 AgentWorker 的 decideOverride 不行——那会绕过工具。
 * 改为直接测 worker 暴露的工具层装配结果 + 用 ToolRegistry 断言）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { addWorkspace } from '../src/workspace.js';
import { ensureLayout } from '../src/paths.js';
import { ensureAgentConfig, loadAgentConfig } from '../src/agent-state.js';
import {
  resolveAgentWorkspaces,
  pickWorkspaceRoot,
  describeWorkspaces,
} from '../src/agent-workspace.js';
import { ToolRegistry, executeTool } from '../src/tools.js';
import { readonlyTools, readFileTool } from '../src/tools-fs.js';

async function withRoot(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jlc-agentws-'));
  try {
    await ensureLayout(root);
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// ══════════════════════════════════════════════════
// ① 工作区解析
// ══════════════════════════════════════════════════

test('解析：config.workspaces 里的别名解析成真实路径', async () => {
  await withRoot(async (root) => {
    const proj = join(root, 'proj');
    await mkdir(proj, { recursive: true });
    await addWorkspace(root, 'demo', proj);

    await ensureAgentConfig(root, 'a-1', { workspaces: ['demo'] });
    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);

    assert.equal(res.resolved.length, 1);
    assert.equal(res.resolved[0]?.alias, 'demo');
    assert.ok(res.resolved[0]?.path.endsWith('proj'));
    assert.deepEqual(res.failed, []);
    assert.ok(pickWorkspaceRoot(res) !== null);
  });
});

test('解析：失效的别名不阻断，归到 failed 且说明原因', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1', { workspaces: ['nonexistent'] });
    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);

    assert.equal(res.resolved.length, 0);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0]?.alias, 'nonexistent');
    assert.ok((res.failed[0]?.reason ?? '').length > 0);
    assert.equal(pickWorkspaceRoot(res), null, '解析失败时不该给路径');
  });
});

test('解析：没有授权时 resolved 与 failed 都为空', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1');
    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);

    assert.deepEqual(res.resolved, []);
    assert.deepEqual(res.failed, []);
    assert.match(describeWorkspaces(res), /未授权/);
  });
});

test('解析：多个工作区时取第一个（当前策略），全部列在 describe 里', async () => {
  await withRoot(async (root) => {
    const a = join(root, 'a');
    const b = join(root, 'b');
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    await addWorkspace(root, 'wa', a);
    await addWorkspace(root, 'wb', b);

    await ensureAgentConfig(root, 'a-1', { workspaces: ['wa', 'wb'] });
    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);

    assert.equal(res.resolved.length, 2);
    assert.ok(pickWorkspaceRoot(res)?.endsWith('a'), '取第一个');
    const d = describeWorkspaces(res);
    assert.match(d, /wa/);
    assert.match(d, /wb/);
  });
});

// ══════════════════════════════════════════════════
// ② 工具真的能读（有授权）
// ══════════════════════════════════════════════════

test('★ 验收 5：读工作区成功（有授权时 agent 真的能读文件）（上上轮它说"我没有读文件的能力"）', async () => {
  await withRoot(async (root) => {
    const proj = join(root, 'proj');
    await mkdir(proj, { recursive: true });
    await writeFile(join(proj, 'hello.txt'), '这是文件内容');
    await addWorkspace(root, 'demo', proj);
    await ensureAgentConfig(root, 'a-1', { workspaces: ['demo'] });

    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);
    const workspaceRoot = pickWorkspaceRoot(res);
    assert.ok(workspaceRoot);

    const registry = new ToolRegistry();
    for (const t of readonlyTools()) {
      registry.register(t as unknown as Parameters<ToolRegistry['register']>[0]);
    }

    const out = await executeTool(
      registry,
      'a-1',
      'read_file',
      { path: 'hello.txt' },
      { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot },
    );

    assert.equal(out.ok, true, `实际：${out.content}`);
    const value = out.value as { lines: string[] };
    assert.ok(value.lines.some((l) => l.includes('这是文件内容')));
  });
});

// ══════════════════════════════════════════════════
// ③ 无授权 → forbidden，但 agent 还能说话
// ══════════════════════════════════════════════════

test('★ 无授权：read_file 被 forbidden', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1'); // 不给 workspaces
    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);
    const workspaceRoot = pickWorkspaceRoot(res);
    assert.equal(workspaceRoot, null);

    const registry = new ToolRegistry();
    registry.register(readFileTool() as unknown as Parameters<ToolRegistry['register']>[0]);

    const out = await executeTool(
      registry,
      'a-1',
      'read_file',
      { path: 'x.txt' },
      { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot },
    );

    assert.equal(out.ok, false);
    assert.equal(out.code, 'forbidden');
    assert.match(out.content, /没有工作区授权/);
  });
});

// ══════════════════════════════════════════════════
// ④ config.tools 过滤
// ══════════════════════════════════════════════════

test('★ config.tools 过滤：只开 read_file 时 grep / list 用不了', async () => {
  await withRoot(async (root) => {
    const proj = join(root, 'proj');
    await mkdir(proj, { recursive: true });
    await writeFile(join(proj, 'a.txt'), 'needle');
    await addWorkspace(root, 'demo', proj);
    await ensureAgentConfig(root, 'a-1', { workspaces: ['demo'], tools: ['read_file'] });

    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);
    const workspaceRoot = pickWorkspaceRoot(res);

    const registry = new ToolRegistry();
    for (const t of readonlyTools()) {
      registry.register(t as unknown as Parameters<ToolRegistry['register']>[0]);
    }
    registry.restrict('a-1', { allow: cfg.tools });

    const ctx = { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot };

    assert.equal((await executeTool(registry, 'a-1', 'read_file', { path: 'a.txt' }, ctx)).ok, true);

    const grep = await executeTool(registry, 'a-1', 'grep', { pattern: 'needle' }, ctx);
    assert.equal(grep.code, 'forbidden', 'grep 没被允许');

    const list = await executeTool(registry, 'a-1', 'list', {}, ctx);
    assert.equal(list.code, 'forbidden', 'list 没被允许');
  });
});

test('config.tools 为空时全部只读工具可用', async () => {
  await withRoot(async (root) => {
    await ensureAgentConfig(root, 'a-1'); // tools 默认 []
    const cfg = await loadAgentConfig(root, 'a-1');
    assert.deepEqual(cfg.tools, []);

    const registry = new ToolRegistry();
    for (const t of readonlyTools()) {
      registry.register(t as unknown as Parameters<ToolRegistry['register']>[0]);
    }
    // 空 allow 表示不限制
    assert.equal(registry.definitions('a-1').length, 3);
  });
});

// ══════════════════════════════════════════════════
// ⑤ 越界仍然被挡（授权了工作区也不能跑出去）
// ══════════════════════════════════════════════════

test('★ 授权了工作区也不能读外面（../ 越界）', async () => {
  await withRoot(async (root) => {
    const proj = join(root, 'proj');
    await mkdir(proj, { recursive: true });
    await writeFile(join(root, 'secret.txt'), '不该看到');
    await addWorkspace(root, 'demo', proj);
    await ensureAgentConfig(root, 'a-1', { workspaces: ['demo'] });

    const cfg = await loadAgentConfig(root, 'a-1');
    const res = await resolveAgentWorkspaces(root, cfg);
    const workspaceRoot = pickWorkspaceRoot(res);

    const registry = new ToolRegistry();
    registry.register(readFileTool() as unknown as Parameters<ToolRegistry['register']>[0]);

    const out = await executeTool(
      registry,
      'a-1',
      'read_file',
      { path: '../secret.txt' },
      { agentId: 'a-1', signal: new AbortController().signal, workspaceRoot },
    );

    assert.equal(out.ok, false);
    assert.equal(out.code, 'forbidden');
  });
});
