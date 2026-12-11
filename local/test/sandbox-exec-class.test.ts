/**
 * execConfined 的退出码分类测试（§17 第 19 步）。
 *
 * 这一步暴露了一个真设计冲突：
 * 诊断信息与故障信号共用 `jlc-sandbox:` 前缀，
 * 于是**每一次成功都被判成沙箱失败**。
 */

import { test } from 'node:test';
import { recoveryHint } from '../src/exit-classify.js';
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
  /*
   * ★★★★★ 第 94 项：失败诊断（本项目曾观察到一次 `# fail 1`，9 轮无法复现）。
   *
   * 〔★★★★ 为什么加这些而不是「猜原因」〕
   * 静态分析已排除：路径撞名（mkdtempSync 唯一）、并发（全部 spawnSync 串行）、
   * 超时（实测最慢 118ms，阈值 30s）、cleanup 报错（用 force）。
   * **-> 推不出具体原因 -> 加诊断让下次失败能定位。**
   *
   * 〔★★★ 输出格式〕失败/慢速时打一行 **可 grep** 的标记 ->
   * 下次出现 `# fail 1` 时能直接从日志找到是哪条、耗时多少、stderr 是什么。
   */
  const t0 = Date.now();
  const s = setup();
  try {
    const r = await execConfined(cmdOf(s.policy, s.dir, argv), {});
    const ms = Date.now() - t0;

    /* ★★★★ 慢速预警：超过 5s 就记录（正常 <120ms） */
    if (ms > 5000) {
      console.log(`[diag-slow] ${ms}ms argv=${JSON.stringify(argv)} exit=${r.exitCode} class=${r.class}`);
    }

    /* ★★★★★ 分类异常预警：exitCode 与 class 明显不符时记录 */
    if (r.exitCode === 0 && r.class !== 'succeeded') {
      console.log(`[diag-odd] exit=0 but class=${r.class} argv=${JSON.stringify(argv)} stderr=${JSON.stringify(r.stderr.slice(0, 200))}`);
    }
    if (r.exitCode !== 0 && r.class === 'succeeded') {
      console.log(`[diag-odd] exit=${r.exitCode} but class=succeeded argv=${JSON.stringify(argv)}`);
    }

    return r;
  } catch (e) {
    console.log(`[diag-throw] ${Date.now() - t0}ms argv=${JSON.stringify(argv)} err=${String(e).slice(0, 200)}`);
    throw e;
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

test('★★★★★ 用户命令 exit 125（无前缀）-> command-failed（第 91 项反转）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * ★★★★★ **这条测试原本是「误判的活证据」。**
   *
   * 〔旧断言〕`process.exit(125)` -> `sandbox-failed`。
   * 〔★★★★ 为什么那是错的〕这里 125 是**用户命令自己**退出的 ——
   * 只是**数字碰巧等于**沙箱约定的 125 ->
   * 断言成 `sandbox-failed` 等于**把命令失败误报成沙箱坏了** ->
   * 上层会去降级/重试/改配置。
   *
   * 〔★★★★ 第 91 项修法〕退出码 125 但 **stderr 无沙箱前缀** -> 判 `command-failed`
   * + `basis = exit-code-ambiguous`（数字不可信）。
   */
  const r = await run([nodeExe, '-e', 'process.exit(125)']);
  assert.equal(r.exitCode, 125, '★★ 退出码保留原值');
  assert.equal(r.class, 'command-failed', '★★★★★ 命令自己 exit 125 不是沙箱失败');
  assert.equal(r.basis, 'exit-code-ambiguous', '★★★★ 数字不可信');
});

test('★★★★★ 用户命令 exit 126（无前缀）-> command-failed（第 91 项反转）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * ★★★★★ 与上一条同理 —— 这条原本断言 `denied`，也是**误判的活证据**。
   *
   * 〔★★★★ 现实影响〕很多工具用 126 表示「命令不可执行」（shell 约定）->
   * 把它判成「被沙箱拒绝」会让上层**去改策略/降级权限**，而实际只是命令不可执行。
   */
  const r = await run([nodeExe, '-e', 'process.exit(126)']);
  assert.equal(r.exitCode, 126, '★★ 退出码保留原值');
  assert.equal(r.class, 'command-failed', '★★★★★ 命令自己 exit 126 不是沙箱拒绝');
  assert.equal(r.basis, 'exit-code-ambiguous', '★★★★ 数字不可信');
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

test('★★★★ denied 的 hint 说明可以升权（第 91 项：改为直测函数）', () => {
  /*
   * ★★★★★ **这条测试原本依赖一个误判**。
   *
   * 〔旧写法〕`process.exit(126)` -> 断言 hint 含「升权重试」。
   * 〔★★★★ 为什么那条不成立（第 91 项）〕用户命令 `exit 126` **不再**被判成 `denied`
   * -> 那条路根本产不出 denied 的 hint -> 断言会失败。
   *
   * 〔★★★★ 更重要的是：那条测试断言的是「误判带来的假象」〕
   * 真实环境里**沙箱拒绝**的 hint 才是要验的 ->
   * **直接测 `recoveryHint('denied', ...)`** —— 不依赖任何误判路径。
   */
  const h = recoveryHint('denied', 'workspace-write');
  assert.match(h, /升权重试/);
  assert.match(h, /workspace-write/);
});

test('★★★★ sandbox-failed 的 hint 说明"命令没有运行"（第 91 项：改为直测函数）', () => {
  /*
   * ★★★★ 与上一条同理：用户命令 `exit 125` **不再**被判成 `sandbox-failed` ->
   * 旧写法依赖误判 -> 改为**直接测函数**。
   */
  const h = recoveryHint('sandbox-failed', 'workspace-write');
  assert.match(h, /命令没有运行/);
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

test('★★★★ hint 里带上了模式名（第 91 项：改为直测函数）', () => {
  /* ★★★ 同样改为直测 —— 不依赖会因误判修复而改变的分类路径。 */
  assert.match(recoveryHint('denied', 'workspace-write'), /workspace-write/);
  assert.match(recoveryHint('sandbox-failed', 'workspace-write'), /workspace-write/);
});
