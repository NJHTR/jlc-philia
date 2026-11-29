/**
 * 权限判定测试（§17 第 3 步，验收 4、6、7、14）。
 *
 * 重点钉住两条铁律：
 *   ① **deny 优先于 allow** —— 若 allow 能盖住 deny，"禁写 .env"形同虚设
 *   ② **agent 只能收紧不能放宽** —— 使用者不能突破拥有者的边界
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_DENY_WRITE,
  checkAction,
  commandMatchesRule,
  globToRegExp,
  intersectAccess,
  matchesAny,
  modeWidth,
  normalizeRelPath,
  unionDeny,
  validateCommandRule,
  type CheckInput,
  type Verdict,
} from '../src/permission-check.js';

/** 造一个允许一切的工作区策略（除了默认 deny）。 */
function ws(over: Partial<CheckInput['workspace']> = {}): CheckInput['workspace'] {
  return { defaultAccess: 'read-write', ...over };
}

/** 跑判定并断言 kind。 */
function kindOf(input: CheckInput): Verdict['kind'] {
  return checkAction(input).kind;
}

// ══════════════════════════════════════════════════
// glob 匹配
// ══════════════════════════════════════════════════

test('★ .git/** 匹配任意深度', () => {
  assert.ok(matchesAny('.git/config', DEFAULT_DENY_WRITE));
  assert.ok(matchesAny('.git/objects/ab/cdef', DEFAULT_DENY_WRITE));
});

test('★★ 任意层目录的点 env 规则（含根层）', () => {
  assert.ok(matchesAny('.env', DEFAULT_DENY_WRITE), '根层的 .env 必须被禁');
  assert.ok(matchesAny('app/.env', DEFAULT_DENY_WRITE));
  assert.ok(matchesAny('a/b/c/.env', DEFAULT_DENY_WRITE));
});

test('★ 那条规则不误伤 .envrc', () => {
  /*
   * 〔为什么要测这个〕断言里不能写出带"星号紧跟斜杠"的字面模式 ——
   * 那会提前结束块注释（本次已踩两次）。用文字描述代替。
   * 要害：`*` 不跨 `/`，但整条规则若没有结尾约束，
   * 容易把 `.envrc` 也算进去 → 误禁。
   */
  assert.equal(matchesAny('app/.envrc', ['**/.env']), null);
});

test('★ **/.env.* 匹配 .env.local', () => {
  assert.ok(matchesAny('app/.env.local', DEFAULT_DENY_WRITE));
});

test('★ 大小写不敏感（Windows 语义）', () => {
  assert.ok(matchesAny('.GIT/config', DEFAULT_DENY_WRITE));
});

test('★ 反斜杠路径也能匹配', () => {
  assert.ok(matchesAny('app\\.env', DEFAULT_DENY_WRITE), 'Windows 分隔符要能匹配');
});

test('★ 普通源文件不被误禁', () => {
  assert.equal(matchesAny('src/app.ts', DEFAULT_DENY_WRITE), null);
  assert.equal(matchesAny('README.md', DEFAULT_DENY_WRITE), null);
});

test('★ normalizeRelPath 去掉 ./ 前缀', () => {
  assert.equal(normalizeRelPath('./a/b'), 'a/b');
});

test('★ globToRegExp 转义正则元字符', () => {
  // 文件名里有 ( 和 ) 不应被当成正则分组
  const re = globToRegExp('a(1).txt');
  assert.ok(re.test('a(1).txt'));
  assert.equal(re.test('a1.txt'), false);
});

// ══════════════════════════════════════════════════
// ★★ 铁律 1：deny 优先于 allow
// ══════════════════════════════════════════════════

test('★★ 验收 4：写 .git/config 被拒', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    writePath: '.git/config',
  });
  assert.equal(v.kind, 'forbidden');
  if (v.kind === 'forbidden') {
    assert.equal(v.code, 'deny-write-rule');
    assert.equal(v.rule, '.git/**');
  }
});

test('★★ 即使工作区配成完全可写，默认 deny 仍然生效', () => {
  /*
   * 〔这是"deny 优先"的核心测试〕
   * 工作区 defaultAccess=read-write 且没有额外 denyWrite，
   * 但 DEFAULT_DENY_WRITE 必须仍然挡住 .env。
   * 如果实现只在"显式配了 denyWrite"时才检查，这条就挂。
   */
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ defaultAccess: 'read-write' }),
    writePath: 'app/.env',
  });
  assert.equal(v.kind, 'forbidden');
});

test('★★ allow 的路径不受 deny 影响（deny 只挡命中的）', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    writePath: 'src/app.ts',
  });
  assert.equal(v.kind, 'allow');
});

test('★★ agent 的 denyWrite 与工作区取并集', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ denyWrite: ['secrets/**'] }),
    agent: { denyWrite: ['generated/**'] },
    writePath: 'generated/x.ts',
  });
  assert.equal(v.kind, 'forbidden');
  // 工作区那一侧也要生效
  const v2 = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ denyWrite: ['secrets/**'] }),
    agent: { denyWrite: ['generated/**'] },
    writePath: 'secrets/k.txt',
  });
  assert.equal(v2.kind, 'forbidden');
});

test('★★ 验收 14 的前半：read-only 工作区 + read-write agent → 仍只读', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ defaultAccess: 'read-only' }),
    agent: { access: 'read-write' },
    writePath: 'src/app.ts',
  });
  assert.equal(v.kind, 'forbidden');
  if (v.kind === 'forbidden') assert.equal(v.code, 'access-read-only');
});

// ══════════════════════════════════════════════════
// ★★ 铁律 2：只能收紧
// ══════════════════════════════════════════════════

test('★★ intersectAccess：工作区可写 + agent 只读 = 只读（收紧）', () => {
  assert.equal(intersectAccess('read-write', 'read-only'), 'read-only');
});

test('★★ intersectAccess：工作区只读 + agent 可写 = 只读（不放宽）', () => {
  assert.equal(intersectAccess('read-only', 'read-write'), 'read-only');
});

test('★ intersectAccess：agent 未指定 = 继承工作区', () => {
  assert.equal(intersectAccess('read-write', undefined), 'read-write');
  assert.equal(intersectAccess('read-only', undefined), 'read-only');
});

test('★ unionDeny 处理 undefined', () => {
  assert.deepEqual(unionDeny(undefined, undefined), []);
  assert.deepEqual(unionDeny(['a'], undefined), ['a']);
});

// ══════════════════════════════════════════════════
// 授权（维度①）
// ══════════════════════════════════════════════════

test('★★ 没有工作区授权 → 拒绝（最先判定）', () => {
  const v = checkAction({
    workspaceAuthorized: false,
    workspace: ws(),
    writePath: 'src/app.ts',
  });
  assert.equal(v.kind, 'forbidden');
  if (v.kind === 'forbidden') assert.equal(v.code, 'workspace-not-authorized');
});

test('★★ 没有授权时连读也不允许', () => {
  const v = checkAction({
    workspaceAuthorized: false,
    workspace: ws(),
    readPath: 'src/app.ts',
  });
  assert.equal(v.kind, 'forbidden');
});

// ══════════════════════════════════════════════════
// 只读模式下的读操作
// ══════════════════════════════════════════════════

test('★★ read-only 下读操作允许（这正是只读的含义）', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ defaultAccess: 'read-only' }),
    readPath: 'src/app.ts',
  });
  assert.equal(v.kind, 'allow');
});

test('★ denyRead 命中 → 拒绝', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ denyRead: ['secret/**'] }),
    readPath: 'secret/k.txt',
  });
  assert.equal(v.kind, 'forbidden');
  if (v.kind === 'forbidden') assert.equal(v.code, 'deny-read-rule');
});

// ══════════════════════════════════════════════════
// 工具三态（维度④）
// ══════════════════════════════════════════════════

test('★★ 工具在 denyTools 里 → 拒绝', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    agent: { denyTools: ['run_command'] },
    tool: 'run_command',
  });
  assert.equal(v.kind, 'forbidden');
});

test('★★ allowTools 非空时，不在列表里的被拒', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    agent: { allowTools: ['read_file'] },
    tool: 'run_command',
  });
  assert.equal(v.kind, 'forbidden');
});

test('★ allowTools 为空数组 = 不限制（不是"全禁"）', () => {
  /*
   * 〔为什么空数组不限制〕设计 §5.4 说"allowTools?: string[]; 空 = 跟随工作区"。
   * 所以空数组表示"没配"，而不是"禁止一切"。
   * 这与 allowCommandRules 的语义**相反** —— 那里空 = 全拒。
   * 两者不同是因为：工具是有限集合（没配就跟随），命令是无限集合（没配就拒）。
   */
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    agent: { allowTools: [] },
    tool: 'run_command',
  });
  assert.equal(v.kind, 'allow');
});

test('★★ 工具闸门 ask → prompt（不是 forbidden）', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    tool: 'apply_patch',
    toolGate: 'ask',
  });
  assert.equal(v.kind, 'prompt');
});

test('★ 工具闸门 deny → forbidden', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    tool: 'apply_patch',
    toolGate: 'deny',
  });
  assert.equal(v.kind, 'forbidden');
});

// ══════════════════════════════════════════════════
// ★★ 命令白名单（维度⑤）
// ══════════════════════════════════════════════════

test('★★ 验收 6：命令不在白名单被拒', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ allowCommandRules: [{ command: 'git', args: ['status'] }] }),
    argv: ['rm', '-rf', '/'],
  });
  assert.equal(v.kind, 'forbidden');
  if (v.kind === 'forbidden') assert.equal(v.code, 'command-not-allowed');
});

test('★★ 验收 7：git status 允许，git push 拒绝', () => {
  const workspace = ws({
    allowCommandRules: [
      { command: 'git', args: ['status'] },
      { command: 'git', args: ['diff', '*'] },
    ],
  });
  assert.equal(kindOf({ workspaceAuthorized: true, workspace, argv: ['git', 'status'] }), 'allow');
  assert.equal(kindOf({ workspaceAuthorized: true, workspace, argv: ['git', 'push'] }), 'forbidden');
  assert.equal(
    kindOf({ workspaceAuthorized: true, workspace, argv: ['git', 'diff', 'HEAD'] }),
    'allow',
  );
});

test('★★ 空白名单 = 全部拒绝（不是全部允许）', () => {
  /*
   * 〔为什么这条极重要〕
   * 如果空列表表示"全部允许"，那"忘了配"就变成"全开"——
   * 这是最糟的默认。白名单的语义是"列出来的才允许"。
   */
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ allowCommandRules: [] }),
    argv: ['git', 'status'],
  });
  assert.equal(v.kind, 'forbidden');
});

test('★★ 没配白名单（undefined）也拒绝', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws(),
    argv: ['git', 'status'],
  });
  assert.equal(v.kind, 'forbidden');
});

test('★★ allowCommands=false 时任何命令都拒', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ allowCommands: false, allowCommandRules: [{ command: 'git' }] }),
    argv: ['git', 'status'],
  });
  assert.equal(v.kind, 'forbidden');
});

test('★ 命令名忽略大小写与 .exe 后缀', () => {
  const rule = { command: 'git', args: ['status'] };
  assert.ok(commandMatchesRule(['GIT.EXE', 'status'], rule));
  assert.ok(commandMatchesRule(['Git.cmd', 'status'], rule));
});

test('★ 命令名比较用 basename（允许全路径）', () => {
  const rule = { command: 'git', args: ['status'] };
  assert.ok(commandMatchesRule(['C:\\Program Files\\Git\\git.exe', 'status'], rule));
});

test('★★ 参数必须逐项精确（不能前缀匹配）', () => {
  /*
   * 若实现用 startsWith 之类，`git statusx` 会被当成 `git status` 放过。
   */
  const rule = { command: 'git', args: ['status'] };
  assert.equal(commandMatchesRule(['git', 'statusx'], rule), false);
});

test('★★ 末位 * 匹配零个或多个', () => {
  const rule = { command: 'git', args: ['diff', '*'] };
  assert.ok(commandMatchesRule(['git', 'diff'], rule), '零个');
  assert.ok(commandMatchesRule(['git', 'diff', 'HEAD'], rule), '一个');
  assert.ok(commandMatchesRule(['git', 'diff', 'HEAD', '--stat'], rule), '多个');
});

test('★★ 末位 * 要求前缀完全相同', () => {
  const rule = { command: 'git', args: ['diff', '*'] };
  assert.equal(commandMatchesRule(['git', 'push', 'HEAD'], rule), false);
});

test('★ 无 * 时参数个数必须相等', () => {
  const rule = { command: 'npm', args: ['test'] };
  assert.equal(commandMatchesRule(['npm', 'test'], rule), true);
  assert.equal(commandMatchesRule(['npm', 'test', '--verbose'], rule), false);
});

test('★ args 省略 = 任意参数', () => {
  const rule = { command: 'node' };
  assert.ok(commandMatchesRule(['node', '-e', 'console.log(1)'], rule));
});

// ══════════════════════════════════════════════════
// 命令规则的合法性校验
// ══════════════════════════════════════════════════

test('★★ * 出现在中间 → 规则非法', () => {
  /*
   * 〔为什么〕`git * push` 语义模糊（一个还是多个？）。
   * 模糊的白名单比没有更危险 —— 实现者会各自理解。
   */
  const bad = validateCommandRule({ command: 'git', args: ['*', 'push'] });
  assert.notEqual(bad, null);
  assert.match(bad ?? '', /末位/);
});

test('★ 多个 * → 非法', () => {
  const bad = validateCommandRule({ command: 'git', args: ['*', '*'] });
  assert.notEqual(bad, null);
});

test('★ command 不能是路径', () => {
  const bad = validateCommandRule({ command: '/usr/bin/git' });
  assert.notEqual(bad, null);
  assert.match(bad ?? '', /路径/);
});

test('★ 合法规则校验通过', () => {
  assert.equal(validateCommandRule({ command: 'git', args: ['diff', '*'] }), null);
  assert.equal(validateCommandRule({ command: 'npm' }), null);
});

// ══════════════════════════════════════════════════
// maxMode 限制
// ══════════════════════════════════════════════════

test('★ modeWidth 单调', () => {
  assert.ok(modeWidth('read-only') < modeWidth('workspace-write'));
  assert.ok(modeWidth('workspace-write') < modeWidth('danger-full-access'));
});

test('★★ 规则的 maxMode 限制请求模式', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ allowCommandRules: [{ command: 'git', args: ['log', '*'], maxMode: 'read-only' }] }),
    argv: ['git', 'log'],
    requestedMode: 'workspace-write',
  });
  assert.equal(v.kind, 'forbidden');
  if (v.kind === 'forbidden') assert.equal(v.code, 'mode-too-wide');
});

test('★ 请求模式不超过 maxMode → 允许', () => {
  const v = checkAction({
    workspaceAuthorized: true,
    workspace: ws({ allowCommandRules: [{ command: 'git', args: ['log'], maxMode: 'read-only' }] }),
    argv: ['git', 'log'],
    requestedMode: 'read-only',
  });
  assert.equal(v.kind, 'allow');
});
