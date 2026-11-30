/**
 * 生产闸门测试（§17 第 29 步）。
 *
 * 把五维判定（permission-check）接进 executeTool 的 preExecute。
 *
 * 实测缺口：`checkAction` 的调用者 = 0（除测试）；
 * `worker-factory` 的 preExecute = undefined。
 * 于是 writeScope / denyWrite / 命令白名单在生产路径上全都没生效。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  extractPatchIntent,
  extractReadIntent,
  extractRunCommandIntent,
  makeAutoPreExecuteGate,
  makePreExecuteGate,
  defaultExtractor,
} from '../src/pre-execute.js';
import { applyPatchTool } from '../src/tools-write.js';
import { runCommandTool } from '../src/tools-run.js';
import { readFileTool } from '../src/tools-fs.js';

import type { ToolDefinition } from '../src/tools.js';

/** 把具体工具定义当成 `ToolDefinition<unknown, unknown>`（泛型协变的绕过）。 */
function asDef<I, O>(d: ToolDefinition<I, O>): ToolDefinition {
  return d as unknown as ToolDefinition;
}

const patchOf = (file: string): string =>
  ['*** Begin Patch', `*** Update File: ${file}`, '@@', '-a', '+b', '*** End Patch'].join('\n');

// ══════════════════════════════════════════════════
// ★★★ 路径 deny（第 3 步的 DEFAULT_DENY_WRITE）
// ══════════════════════════════════════════════════

test('★★★ 写 .git/config → deny', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write' },
  });
  const r = gate(asDef(applyPatchTool()), { patch: patchOf('.git/config') });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /\.git/);
});

test('★★★ 写 .env → deny', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write' },
  });
  const r = gate(asDef(applyPatchTool()), { patch: patchOf('app/.env') });
  assert.equal(r.kind, 'deny');
});

test('★★★ 写普通文件 → allow', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write' },
  });
  const r = gate(asDef(applyPatchTool()), { patch: patchOf('src/app.ts') });
  assert.equal(r.kind, 'allow');
});

test('★★★ 一次改多个文件，其中一个命中 deny → deny', () => {
  /*
   * 〔为什么这条重要〕只检查第一个路径是漏洞。
   */
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/app.ts',
    '@@',
    '-a',
    '+b',
    '*** Update File: .git/config',
    '@@',
    '-x',
    '+y',
    '*** End Patch',
  ].join('\n');
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write' },
  });
  const r = gate(asDef(applyPatchTool()), { patch });
  assert.equal(r.kind, 'deny', '第二个文件命中 deny 时必须整体拒绝');
});

// ══════════════════════════════════════════════════
// ★★★ 访问级别
// ══════════════════════════════════════════════════

test('★★★ read-only 下写文件 → deny', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-only' },
  });
  const r = gate(asDef(applyPatchTool()), { patch: patchOf('src/app.ts') });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /read-only/);
});

test('★★ read-only 下读文件 → allow', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-only' },
  });
  const r = gate(asDef(readFileTool()), { path: 'src/app.ts' });
  assert.equal(r.kind, 'allow');
});

// ══════════════════════════════════════════════════
// ★★ 工作区授权
// ══════════════════════════════════════════════════

test('★★★ 没有工作区授权 → deny（连读都不行）', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: false,
    workspace: { defaultAccess: 'read-write' },
  });
  assert.equal(gate(asDef(applyPatchTool()), { patch: patchOf('a.ts') }).kind, 'deny');
  assert.equal(gate(asDef(readFileTool()), { path: 'a.ts' }).kind, 'deny');
});

// ══════════════════════════════════════════════════
// ★★★ 命令白名单
// ══════════════════════════════════════════════════

test('★★★ allowCommands=false → run_command 被拒', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write', allowCommands: false },
  });
  const r = gate(asDef(runCommandTool({ backend: 'none' })), { program: 'npm', args: ['--version'] });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /不允许执行命令/);
});

test('★★★ 空白名单 → 命令全拒（不是全允许）', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write', allowCommands: true, allowCommandRules: [] },
  });
  const r = gate(asDef(runCommandTool({ backend: 'none' })), { program: 'npm', args: ['--version'] });
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /白名单/);
});

test('★★★ 白名单命中 → allow', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: {
      defaultAccess: 'read-write',
      allowCommands: true,
      allowCommandRules: [{ command: 'npm', args: ['--version'] }],
    },
  });
  const r = gate(asDef(runCommandTool({ backend: 'none' })), { program: 'npm', args: ['--version'] });
  assert.equal(r.kind, 'allow');
});

test('★★ 白名单不命中 → deny', () => {
  const gate = makeAutoPreExecuteGate({
    workspaceAuthorized: true,
    workspace: {
      defaultAccess: 'read-write',
      allowCommands: true,
      allowCommandRules: [{ command: 'npm', args: ['--version'] }],
    },
  });
  const r = gate(asDef(runCommandTool({ backend: 'none' })), { program: 'rm', args: ['-rf', '/'] });
  assert.equal(r.kind, 'deny');
});

// ══════════════════════════════════════════════════
// ★★ 工具级三态（没有路径/命令的工具也要检查）
// ══════════════════════════════════════════════════

test('★★★ 没有路径与命令的工具也检查 denyTools', () => {
  /*
   * 〔为什么这条重要〕若闸门只在"有路径/有命令"时调 checkAction，
   * 那些工具（如任务板）的工具级三态就永远不被检查。
   */
  const gate = makePreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write' },
    agent: { denyTools: ['demo'] },
  });
  const def = asDef({ ...applyPatchTool(), name: 'demo' });
  const r = gate(def, {});
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.match(r.reason, /工具 demo 被禁用/);
});

// ══════════════════════════════════════════════════
// ★★ 意图提取器
// ══════════════════════════════════════════════════

test('★★ extractPatchIntent 提取所有文件路径', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: a.txt',
    '+x',
    '*** Update File: b.txt',
    '@@',
    '-y',
    '+z',
    '*** End Patch',
  ].join('\n');
  const intent = extractPatchIntent({ patch });
  assert.deepEqual(intent.writePaths, ['a.txt', 'b.txt']);
});

test('★★ extractPatchIntent 对畸形参数返回空（不抛）', () => {
  /*
   * 〔为什么不能抛〕补丁格式错应该由工具报 invalid，
   * 而不是让闸门拒绝 —— 那是两个不同的失败。
   */
  assert.deepEqual(extractPatchIntent(null), {});
  assert.deepEqual(extractPatchIntent({}), {});
  assert.deepEqual(extractPatchIntent({ patch: 123 }), {});
});

test('★★ extractRunCommandIntent 拼出 argv', () => {
  const intent = extractRunCommandIntent({ program: 'git', args: ['status', '--short'] });
  assert.deepEqual(intent.argv, ['git', 'status', '--short']);
});

test('★★ extractRunCommandIntent 对缺失 args 也能工作', () => {
  assert.deepEqual(extractRunCommandIntent({ program: 'git' }).argv, ['git']);
});

test('★★ extractReadIntent 提取 path', () => {
  assert.deepEqual(extractReadIntent({ path: 'a.txt' }), { readPaths: ['a.txt'] });
  assert.deepEqual(extractReadIntent({}), {});
});

test('★ defaultExtractor 按工具名选', () => {
  assert.equal(defaultExtractor('apply_patch'), extractPatchIntent);
  assert.equal(defaultExtractor('run_command'), extractRunCommandIntent);
  assert.equal(defaultExtractor('read_file'), extractReadIntent);
  /* 未知工具 → 空意图（但工具级三态仍检查） */
  assert.deepEqual(defaultExtractor('unknown-tool')({}), {});
});

// ══════════════════════════════════════════════════
// ★★ 提取器抛错 → 拒绝（不静默放过）
// ══════════════════════════════════════════════════

test('★★★ 提取器抛错 → deny（不静默放过）', () => {
  /*
   * 〔为什么〕提取器 bug 不应该让策略静默失效。
   * 但要给出清楚的原因 —— 那是闸门自身的问题，不是模型的问题。
   */
  const gate = makePreExecuteGate({
    workspaceAuthorized: true,
    workspace: { defaultAccess: 'read-write' },
    extract: () => {
      throw new Error('提取器炸了');
    },
  });
  const r = gate(asDef(applyPatchTool()), {});
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') {
    assert.match(r.reason, /闸门自身问题/);
    assert.match(r.reason, /提取器炸了/);
  }
});
