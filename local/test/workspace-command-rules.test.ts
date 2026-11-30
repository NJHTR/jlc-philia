/**
 * 工作区命令白名单测试（§17 第 30 步）。
 *
 * 让 `run_command` 在产品路径上真正可用：
 * 第 29 步之后闸门的 `allowCommands` 是硬编码 `false` → 命令全拒。
 * 本步从工作区注册表读白名单。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addWorkspace, loadRegistry, resolveWorkspace } from '../src/workspace.js';
import { makeAutoPreExecuteGate } from '../src/pre-execute.js';
import { runCommandTool } from '../src/tools-run.js';
import type { ToolDefinition } from '../src/tools.js';

function setup(): { root: string; ws: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'wsr-'));
  const ws = join(root, 'ws');
  mkdirSync(ws, { recursive: true });
  return { root, ws, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function asDef<I, O>(d: ToolDefinition<I, O>): ToolDefinition {
  return d as unknown as ToolDefinition;
}

const rcDef = asDef(runCommandTool({ backend: 'none' }));

/** 用工作区记录造闸门。 */
function gateOf(ws: { allowCommands?: boolean; allowCommandRules?: readonly unknown[] }, readWrite = true) {
  return makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: {
      defaultAccess: readWrite ? 'read-write' : 'read-only',
      allowCommands: ws.allowCommands === true,
      ...(ws.allowCommandRules !== undefined
        ? { allowCommandRules: ws.allowCommandRules as never }
        : {}),
    },
  });
}

// ══════════════════════════════════════════════════
// ★★ 持久化
// ══════════════════════════════════════════════════

test('★★★ 不带规则时字段缺省（undefined，不是 false）', async () => {
  /*
   * 〔为什么重要〕`undefined` 与 `false` 语义不同：
   *   undefined = "没配"  → 读取方按 `=== true` 判 → 全拒
   *   false     = "明确关" → 也全拒
   * 但 `undefined` 让"没配"这件事可被诊断出来。
   */
  const s = setup();
  try {
    await addWorkspace(s.root, 'plain', s.ws);
    const e = await resolveWorkspace(s.root, 'plain');
    assert.equal(e.allowCommands, undefined);
    assert.equal(e.allowCommandRules, undefined);
  } finally {
    s.cleanup();
  }
});

test('★★★ 带规则时能持久化并读回', async () => {
  const s = setup();
  try {
    await addWorkspace(s.root, 'wr', s.ws, {
      allowCommands: true,
      allowCommandRules: [
        { command: 'npm', args: ['test'] },
        { command: 'git', args: ['status'] },
      ],
    });
    const e = await resolveWorkspace(s.root, 'wr');
    assert.equal(e.allowCommands, true);
    assert.deepEqual(e.allowCommandRules, [
      { command: 'npm', args: ['test'] },
      { command: 'git', args: ['status'] },
    ]);
  } finally {
    s.cleanup();
  }
});

test('★★ maxMode 也能持久化', async () => {
  const s = setup();
  try {
    await addWorkspace(s.root, 'mm', s.ws, {
      allowCommands: true,
      allowCommandRules: [{ command: 'git', args: ['log', '*'], maxMode: 'read-only' }],
    });
    const e = await resolveWorkspace(s.root, 'mm');
    assert.equal(e.allowCommandRules?.[0]?.maxMode, 'read-only');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 非法规则在写入时抛错
// ══════════════════════════════════════════════════

test('★★★ `*` 在中间 → addWorkspace 抛错', async () => {
  /*
   * 〔为什么必须在写入时抛〕
   * 静默接受会让白名单语义模糊 —— 而模糊的白名单比没有更危险。
   */
  const s = setup();
  try {
    await assert.rejects(
      async () =>
        addWorkspace(s.root, 'bad', s.ws, {
          allowCommands: true,
          allowCommandRules: [{ command: 'git', args: ['*', 'push'] }],
        }),
      /只能在末位/,
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ 非法规则不会被写入注册表', async () => {
  const s = setup();
  try {
    await assert.rejects(async () =>
      addWorkspace(s.root, 'bad2', s.ws, {
        allowCommands: true,
        allowCommandRules: [{ command: '/usr/bin/git' }],
      }),
    );
    const { registry } = await loadRegistry(s.root);
    assert.equal(
      registry.workspaces.find((w) => w.name === 'bad2'),
      undefined,
      '非法配置不该留下半成品',
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ 手改注册表塞入非法规则 → 加载时抛错', async () => {
  /*
   * 〔为什么这条重要〕用户可能手改注册表。
   * 加载时的校验是**最后一道防线**。
   */
  const s = setup();
  try {
    await addWorkspace(s.root, 'x', s.ws);
    const regPath = join(s.root, 'workspaces.json');
    const fs = await import('node:fs');
    const raw = JSON.parse(fs.readFileSync(regPath, 'utf8')) as {
      workspaces: Array<Record<string, unknown>>;
    };
    raw.workspaces[0]!['allowCommandRules'] = [{ command: 'git', args: ['*', 'push'] }];
    fs.writeFileSync(regPath, JSON.stringify(raw, null, 2), 'utf8');
    await assert.rejects(async () => loadRegistry(s.root), /只能在末位/);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 闸门行为（端到端）
// ══════════════════════════════════════════════════

test('★★★ 没配白名单 → run_command 全拒（走"总开关关闭"分支）', () => {
  /*
   * 〔为什么断言的是"不允许执行命令"而不是"白名单"〕
   * `allowCommands` 缺省 → 读取方按 `=== true` 判 → false
   * → checkAction 先命中 `allowCommands === false` 那条，返回"不允许执行命令"。
   *
   * 〔这两条拒绝路径的区别〕
   *   allowCommands: false          → "这个工作区不允许执行命令"（总开关）
   *   allowCommands: true + 空白名单 → "没有配置命令白名单"（细粒度）
   * 前者更早、更明确 —— 缺省配置时给的是最清楚的那句话。
   */
  const g = gateOf({});
  const r = g(rcDef, { program: 'npm', args: ['test'] });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /不允许执行命令/);
});

test('★★★ allowCommands=true 但没配规则 → "没配白名单"', () => {
  const g = gateOf({ allowCommands: true });
  const r = g(rcDef, { program: 'npm', args: ['test'] });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /白名单/);
});

test('★★★ 配了白名单 → 命中的命令放行', () => {
  const g = gateOf({
    allowCommands: true,
    allowCommandRules: [
      { command: 'npm', args: ['test'] },
      { command: 'git', args: ['status'] },
    ],
  });
  assert.equal(g(rcDef, { program: 'npm', args: ['test'] }).kind, 'allow');
  assert.equal(g(rcDef, { program: 'git', args: ['status'] }).kind, 'allow');
});

test('★★★ 配了白名单但命令不在里面 → 拒绝', () => {
  const g = gateOf({
    allowCommands: true,
    allowCommandRules: [{ command: 'npm', args: ['test'] }],
  });
  assert.equal(g(rcDef, { program: 'npm', args: ['install'] }).kind, 'deny');
  assert.equal(g(rcDef, { program: 'rm', args: ['-rf', '/'] }).kind, 'deny');
});

test('★★★ allowCommands=true 但规则为空 → 全拒（不是全允许）', () => {
  /*
   * 〔这是 §5.5 的核心〕
   * 空白名单的语义是"什么都没列" → 全拒。
   * 若空表示"全允许"，那"忘配"就变成裸奔。
   */
  const g = gateOf({ allowCommands: true, allowCommandRules: [] });
  const r = g(rcDef, { program: 'npm', args: ['test'] });
  assert.equal(r.kind, 'deny');
});

test('★★ allowCommands=false 但规则非空 → 仍全拒', () => {
  /*
   * 〔为什么〕`allowCommands` 是总开关。
   * 配了规则但关闭执行能力 → 以关闭为准。
   */
  const g = gateOf({
    allowCommands: false,
    allowCommandRules: [{ command: 'npm', args: ['test'] }],
  });
  const r = g(rcDef, { program: 'npm', args: ['test'] });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /不允许执行命令/);
});

test('★★ 白名单不影响文件工具', async () => {
  /*
   * 〔为什么〕命令白名单只管 run_command。
   * 文件工具的判定走路径维度，不该被它牵连。
   */
  const g = gateOf({ allowCommands: true, allowCommandRules: [{ command: 'npm' }] });
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/app.ts',
    '@@',
    '-a',
    '+b',
    '*** End Patch',
  ].join('\n');
  const { applyPatchTool } = await import('../src/tools-write.js');
  assert.equal(g(asDef(applyPatchTool()), { patch }).kind, 'allow');
});
