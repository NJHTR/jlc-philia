/**
 * execConfined 的退出码分类测试（§17 第 19 步）。
 *
 * 这一步暴露了一个真设计冲突：
 * 诊断信息与故障信号共用 `jlc-sandbox:` 前缀，
 * 于是**每一次成功都被判成沙箱失败**。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { execConfined } from '../src/sandbox-exec.js';
import type { ConfinedCommand } from '../src/sandbox-seam.js';

const TEST_TIMEOUT = 30_000;
const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');

/** 造一个隔离的沙箱环境。 */
function setup(): { dir: string; policy: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'cls-'));
  mkdirSync(join(dir, 'ws'), { recursive: true });
  const policy = join(dir, 'p.json');
  writeFileSync(
    policy,
    JSON.stringify({ write_scope: 'workspace', workspace: join(dir, 'ws') }, null, 2),
    'utf8',
  );
  return { dir, policy, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 造一条沙箱内命令。 */
function cmdOf(policy: string, dir: string, argv: string[]): ConfinedCommand {
  return {
    program: EXE,
    args: ['--policy', policy, '--', ...argv],
    cwd: join(dir, 'ws'),
    env: { PATH: process.env['PATH'] ?? '' },
    backend: 'windows-restricted-token',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
    mode: 'workspace-write',
  };
}

/** 跑一条命令，返回结果。 */
async function run(argv: string[]): Promise<Awaited<ReturnType<typeof execConfined>>> {
  const s = setup();
  try {
    return await execConfined(cmdOf(s.policy, s.dir, argv), {});
  } finally {
    s.cleanup();
  }
}

const nodeExe = process.execPath;

// ══════════════════════════════════════════════════
// ★★★ 前提：沙箱 exe 存在
// ══════════════════════════════════════════════════

test('★★ 前提：沙箱 exe 存在（否则下面全是假通过）', async () => {
  const { existsSync } = await import('node:fs');
  assert.ok(existsSync(EXE), `找不到 ${EXE} —— 先 cargo build`);
});

// ══════════════════════════════════════════════════
// ★★★ 四分类
// ══════════════════════════════════════════════════

test('★★★ 成功 → succeeded', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条一开始是挂的〕
   * 修前缀之前：成功也被判成 sandbox-failed —— 因为 job-degraded
   * 诊断用了 jlc-sandbox: 前缀。
   */
  const r = await run([nodeExe, '-e', 'process.exit(0)']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.class, 'succeeded');
  assert.equal(r.basis, 'exit-code');
});

test('★★★ 命令自己失败 → command-failed', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([nodeExe, '-e', 'process.exit(7)']);
  assert.equal(r.exitCode, 7);
  assert.equal(r.class, 'command-failed');
  assert.equal(r.basis, 'exit-code-other');
});

test('★★★ 退出码 125 → sandbox-failed', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([nodeExe, '-e', 'process.exit(125)']);
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'exit-code');
});

test('★★★ 退出码 126 → denied', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([nodeExe, '-e', 'process.exit(126)']);
  assert.equal(r.class, 'denied');
  assert.equal(r.basis, 'exit-code');
});

test('★★★ 命令不存在 → sandbox-failed（不是 command-failed）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么〕spawn 阶段失败意味着命令**根本没跑**。
   * 归到 command-failed 会让模型去读一个空输出找原因。
   */
  const r = await run(['definitely-not-a-real-command-xyz']);
  assert.equal(r.class, 'sandbox-failed');
});

// ══════════════════════════════════════════════════
// ★★★ 验收 20：应用输出不影响判定
// ══════════════════════════════════════════════════

test('★★★ 验收 20：应用打印 "Access denied" → 仍是 command-failed', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条钉住"不用关键词猜"〕
   * codex 用关键词判，这类输出会被误判成拒绝。
   */
  const r = await run([
    nodeExe,
    '-e',
    'console.error("Access denied");console.error("Operation not permitted");process.exit(1)',
  ]);
  assert.equal(r.class, 'command-failed', '应用输出不该改变判定');
});

test('★★★ 应用打印行首 "jlc-sandbox:" → 判为 sandbox-failed', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条的边界在哪〕
   * 行首前缀**确实会被**当成沙箱故障 —— 这是设计选择的代价：
   * 我们信任行首前缀（因为命令很少在行首打这个），
   * 但能挡住"输出中间出现"的误判。
   */
  const r = await run([
    nodeExe,
    '-e',
    'console.error("jlc-sandbox: fake failure");process.exit(1)',
  ]);
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix');
});

test('★★★ 应用打印中间位置的 "jlc-sandbox:" → 仍是 command-failed', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([
    nodeExe,
    '-e',
    'console.error("log: jlc-sandbox: in the middle");process.exit(1)',
  ]);
  assert.equal(r.class, 'command-failed', '非行首前缀不该命中');
});

// ══════════════════════════════════════════════════
// ★★★ 诊断前缀不污染分类（本步修的真 bug）
// ══════════════════════════════════════════════════

test('★★★ jlc-sandbox-note: 前缀不影响分类', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这是本步修的真 bug〕
   * 沙箱每次都会打 `jlc-sandbox-note: job-degraded ...`（第 14 步加的）。
   * 若它与故障共用前缀，**每一次成功都会被判成沙箱失败**。
   *
   * 〔怎么验证〕跑一条正常命令，看 stderr 里有没有 note 行，
   * 同时 class 必须是 succeeded。
   */
  const r = await run([nodeExe, '-e', 'process.exit(0)']);
  assert.equal(r.class, 'succeeded', '有 note 行时仍应判为成功');
  assert.ok(
    r.stderr.includes('jlc-sandbox-note:') || r.stderr === '',
    'stderr 里应有 note 行（或为空）',
  );
});

// ══════════════════════════════════════════════════
// ★★ hint
// ══════════════════════════════════════════════════

test('★★ denied 的 hint 说明可以升权', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([nodeExe, '-e', 'process.exit(126)']);
  assert.match(r.hint, /升权重试/);
});

test('★★ sandbox-failed 的 hint 说明"命令没有运行"', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([nodeExe, '-e', 'process.exit(125)']);
  assert.match(r.hint, /命令没有运行/);
});

test('★★★ succeeded / command-failed 没有"恢复"提示（但可能有网络提示）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条断言为什么改了〕
   * 第 31 步之后，hint 还承载**网络未强制**这个事实。
   * 即使命令成功，模型也必须知道"这次成功是在没有网络隔离下发生的"。
   *
   * 〔所以断言的是"没有恢复提示"而不是"hint 为空"〕
   * 恢复提示（"可以升权重试" / "命令没有运行"）只属于失败情形。
   */
  const a = await run([nodeExe, '-e', 'process.exit(0)']);
  assert.ok(!/升权重试/.test(a.hint), '成功的命令不该有"升权重试"提示');
  assert.ok(!/命令没有运行/.test(a.hint), '成功的命令不该有"命令没有运行"提示');

  const b = await run([nodeExe, '-e', 'process.exit(3)']);
  assert.ok(!/升权重试/.test(b.hint), '命令失败不该有"升权重试"提示');
});

test('★★★ 网络未强制时 hint 里带上这条事实', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么这条重要〕
   * 模型的判断依赖"网络是否被隔离"。
   * 若它以为被隔离，会把"连接失败"归因于沙箱 —— 而实际可能是别的错。
   */
  const r = await run([nodeExe, '-e', 'process.exit(0)']);
  assert.match(r.hint, /未被强制/, 'hint 应说明网络未被强制');
  assert.match(r.hint, /不要假设网络被隔离/);
});

test('★★ hint 里带上了模式名', { timeout: TEST_TIMEOUT }, async () => {
  const r = await run([nodeExe, '-e', 'process.exit(126)']);
  assert.match(r.hint, /workspace-write/);
});
