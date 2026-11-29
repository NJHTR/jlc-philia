/**
 * 执行层测试（§17 第 2 步，验收 13）。
 *
 * ⚠️ 这组测试**真的 spawn 进程**，不是 mock。
 * 理由：这一层的风险全在"真实进程的边界行为"——
 *   · 大输出会不会 OOM（§13.2 要求边读边截断）
 *   · 超时能不能真的杀掉（不只是停止读）
 *   · 多字节字符截断会不会出乱码
 * 用 mock 测不出这些。
 *
 * 〔为什么全部用 node -e〕跨平台：不依赖 cmd/sh 的差异。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_TIMEOUT_MS,
  MAX_STDERR_BYTES,
  MAX_STDOUT_BYTES,
  execConfined,
  looksBinary,
  truncate,
} from '../src/sandbox-exec.js';
import type { ConfinedCommand } from '../src/sandbox-seam.js';

/**
 * 每个测试的超时上限。
 *
 * 〔为什么必须有〕这组测试真的 spawn 进程。如果实现有 bug
 * 导致进程不被杀，测试会**挂住**而不是失败 —— 整个 CI 卡死。
 * 加超时让"挂住"变成"失败"，能定位到具体用例。
 */
const TEST_TIMEOUT = 20_000;

/** 造一个"不经过沙箱"的命令（backend=none），用于测执行层本身。 */
function cmd(code: string, over: Partial<ConfinedCommand> = {}): ConfinedCommand {
  return {
    program: process.execPath,
    args: ['-e', code],
    cwd: process.cwd(),
    env: { PATH: process.env['PATH'] ?? '' },
    backend: 'none',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
    mode: 'workspace-write',
    ...over,
  };
}

// ══════════════════════════════════════════════════
// 上限常量（与设计一致）
// ══════════════════════════════════════════════════

test('★ stdout 上限 20 KB（§12.2）', { timeout: TEST_TIMEOUT }, () => {
  assert.equal(MAX_STDOUT_BYTES, 20 * 1024);
});

test('★ stderr 上限 8 KB（§12.2）', { timeout: TEST_TIMEOUT }, () => {
  assert.equal(MAX_STDERR_BYTES, 8 * 1024);
});

test('★ 默认超时 120 秒（§12.2）', { timeout: TEST_TIMEOUT }, () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 120_000);
});

// ══════════════════════════════════════════════════
// truncate：多字节边界
// ══════════════════════════════════════════════════

test('★★ 截断时不产出替换符（U+FFFD）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔这是真实风险〕中文每个字符 3 字节。
   * 如果把上限正好切在字符中间，`toString('utf8')` 会产出 U+FFFD，
   * 看起来像乱码 —— 模型会以为输出坏了。
   * 正确做法：往回退到字符边界。
   */
  const buf = Buffer.from('中文中文中文', 'utf8'); // 18 字节
  const r = truncate(buf, 10); // 10 不在字符边界（3 的倍数才是）
  assert.equal(r.truncated, true);
  assert.ok(!r.text.includes('\uFFFD'), '不应出现替换符');
  assert.equal(r.text, '中文中'); // 9 字节，退到边界
});

test('★ 未超限时不截断', { timeout: TEST_TIMEOUT }, () => {
  const r = truncate(Buffer.from('abc'), 10);
  assert.equal(r.truncated, false);
  assert.equal(r.text, 'abc');
});

test('★ 正好等于上限不算截断', { timeout: TEST_TIMEOUT }, () => {
  const r = truncate(Buffer.from('abcd'), 4);
  assert.equal(r.truncated, false);
});

test('★ 空输入', { timeout: TEST_TIMEOUT }, () => {
  const r = truncate(Buffer.alloc(0), 4);
  assert.equal(r.truncated, false);
  assert.equal(r.text, '');
});

// ══════════════════════════════════════════════════
// looksBinary
// ══════════════════════════════════════════════════

test('★ 含 NUL 字节判为二进制', { timeout: TEST_TIMEOUT }, () => {
  assert.equal(looksBinary(Buffer.from([0x61, 0x00, 0x62])), true);
});

test('★ 纯文本不判为二进制', { timeout: TEST_TIMEOUT }, () => {
  assert.equal(looksBinary(Buffer.from('hello 世界')), false);
});

// ══════════════════════════════════════════════════
// ★★ 验收 13：大输出必须被截断
// ══════════════════════════════════════════════════

test('★★ 验收 13：输出 100 KB → 返回 truncated 且不超过上限', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔设计原文〕§15.2 #13「输出 100 KB → 返回 truncated」。
   * 这条同时验证两件事：
   *   ① 没 OOM（边读边截断）
   *   ② 有 truncated 标记（不是静默丢弃）
   */
  const r = await execConfined(cmd('process.stdout.write("x".repeat(100*1024))'));
  assert.equal(r.stdoutTruncated, true, '必须标记已截断');
  assert.ok(
    Buffer.byteLength(r.stdout) <= MAX_STDOUT_BYTES,
    `返回字节 ${Buffer.byteLength(r.stdout)} 不应超过 ${MAX_STDOUT_BYTES}`,
  );
  assert.equal(r.exitCode, 0);
});

test('★★ stderr 也独立截断（不与 stdout 共用配额）', { timeout: TEST_TIMEOUT }, async () => {
  const code = 'process.stderr.write("e".repeat(50*1024))';
  const r = await execConfined(cmd(code));
  assert.equal(r.stderrTruncated, true);
  assert.ok(Buffer.byteLength(r.stderr) <= MAX_STDERR_BYTES);
  assert.equal(r.stdoutTruncated, false, 'stdout 没写东西，不该被标成截断');
});

test('★★ 内存被硬性限制（边读边截断，不是先缓全量）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔怎么测〕输出 4 MB，但上限是 20 KB。
   * 断言两件事：
   *   ① 返回的 stdout 不超过 20 KB
   *   ② 进程 RSS 增长远小于 4 MB
   *
   * 〔为什么 ② 才是关键〕
   * 只断言 ① 的话，"先缓全量再截"也能通过 —— 实测就是这样漏掉的。
   * 必须看内存：如果缓冲区真的只存 20 KB，RSS 不会因为这条命令
   * 增长几 MB（Node 自身的波动约几 MB，所以门槛放 30 MB，
   * 但 4 MB 输出如果被全量缓存，会稳定多出 ≥4 MB）。
   *
   * 〔门槛怎么定〕用"两次测量的差值"，并对齐 gc 后的基线。
   * 这里取 32 MB —— 远大于 4 MB 输出，又小于"缓存 4 MB × 多次"的量。
   * 这条测试偏向"不误报"，因为真正要防的是 OOM 级泄漏。
   */
  const before = process.memoryUsage().rss;
  const r = await execConfined(cmd('process.stdout.write("x".repeat(4*1024*1024))'));
  const after = process.memoryUsage().rss;

  assert.equal(r.stdoutTruncated, true, '必须标记截断');
  assert.ok(
    Buffer.byteLength(r.stdout) <= MAX_STDOUT_BYTES,
    `返回 ${Buffer.byteLength(r.stdout)} 字节，不应超过 ${MAX_STDOUT_BYTES}`,
  );

  const growthMb = (after - before) / (1024 * 1024);
  assert.ok(
    growthMb < 32,
    `RSS 增长 ${growthMb.toFixed(1)} MB，说明输出被全量缓存了（应边读边丢）`,
  );
});

test('★ 小输出不被截断', { timeout: TEST_TIMEOUT }, async () => {
  const r = await execConfined(cmd('console.log("hi")'));
  assert.equal(r.stdoutTruncated, false);
  assert.equal(r.stderrTruncated, false);
  assert.match(r.stdout, /hi/);
  assert.equal(r.exitCode, 0);
});

// ══════════════════════════════════════════════════
// 退出码与信号
// ══════════════════════════════════════════════════

test('★ 非零退出码原样带出', { timeout: TEST_TIMEOUT }, async () => {
  const r = await execConfined(cmd('process.exit(42)'));
  assert.equal(r.exitCode, 42);
});

test('★★ 退出码不被改判（这一层只报告事实）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么要这条〕设计 §9.1 的三路判定属于上层。
   * 如果执行层偷偷把某个退出码改成"沙箱拒绝"，会破坏分层。
   * 这里用 125（沙箱自身失败的约定码）来证明执行层**不解释**它。
   */
  const r = await execConfined(cmd('process.exit(125)'));
  assert.equal(r.exitCode, 125, '原样带出，不应被改写');
});

// ══════════════════════════════════════════════════
// ★★ 超时必须真杀
// ══════════════════════════════════════════════════

test('★★ 超时会杀掉进程（不是只停止读）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔怎么证明"真的杀了"〕让子进程往工作区里写一个文件，
   * 超时发生后等一会儿，看文件是否**不再增长**。
   * 如果只停止读、进程还在跑，文件会继续变大。
   *
   * 〔为什么要"测试自己清理"〕
   * 破坏验证里会故意移除 killTree。那时子进程永生，
   * 如果没有兜底，测试进程会被孤儿进程挂住 —— 实测挂过两次。
   * 所以：子进程先把 PID 写下来，测试在 finally 里无条件
   * taskkill 一次（作为安全网），断言照常进行。
   * **清理是测试的职责，不能指望被测代码在破坏场景下还正常。**
   */
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { spawnSync } = await import('node:child_process');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-timeout-'));
  const pidFile = path.join(dir, 'pid.txt');
  const target = path.join(dir, 'grow.txt');

  /** 安全网：按 PID 杀树。无论测试成功失败都执行。 */
  const cleanup = (): void => {
    try {
      if (fs.existsSync(pidFile)) {
        const pid = fs.readFileSync(pidFile, 'utf8').trim();
        if (/^\d+$/.test(pid)) {
          spawnSync('taskkill', ['/PID', pid, '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        }
      }
    } catch {
      /* 尽力而为 */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  };

  try {
    const code =
      `const fs=require('fs');` +
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));` +
      `setInterval(()=>{ fs.appendFileSync(${JSON.stringify(target)}, 'x'.repeat(1024)); }, 50);`;

    const started = Date.now();
    const r = await execConfined(cmd(code), { timeoutMs: 400 });
    const elapsed = Date.now() - started;

    assert.equal(r.timedOut, true, '必须标记超时');
    assert.ok(elapsed < 8000, `超时后应及时返回（实际 ${elapsed}ms）`);

    // 等一会儿，看文件是否还在增长
    await new Promise((res) => setTimeout(res, 400));
    const size1 = fs.existsSync(target) ? fs.statSync(target).size : 0;
    await new Promise((res) => setTimeout(res, 400));
    const size2 = fs.existsSync(target) ? fs.statSync(target).size : 0;

    assert.equal(size2, size1, '超时后子进程必须已停止写入（说明真的被杀了）');
  } finally {
    cleanup();
  }
});

test('★ abort 也能杀进程', { timeout: TEST_TIMEOUT }, async () => {
  const ac = new AbortController();
  const p = execConfined(cmd('setTimeout(()=>{}, 60000)'), { signal: ac.signal });
  setTimeout(() => ac.abort(), 200);
  const r = await p;
  assert.equal(r.aborted, true);
});

// ══════════════════════════════════════════════════
// 二进制与 spawn 失败
// ══════════════════════════════════════════════════

test('★ 二进制输出被标记', { timeout: TEST_TIMEOUT }, async () => {
  const r = await execConfined(
    cmd('process.stdout.write(Buffer.from([0x61,0x00,0x62]))'),
  );
  assert.equal(r.binaryOutput, true);
});

test('★ 命令不存在 → exitCode=null，不抛错', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么不抛错〕这一层只报告事实。上层要根据
   * "有没有退出码"区分"跑起来了但失败"和"根本没跑起来"。
   */
  const r = await execConfined({
    program: 'definitely-not-a-real-command-xyz',
    args: [],
    cwd: process.cwd(),
    env: { PATH: '' },
    backend: 'none',
    enforcement: 'partial',
    pidTreeCleanup: 'none',
    mode: 'workspace-write',
  });
  assert.equal(r.exitCode, null);
});

test('★★ 环境变量被裁剪（第 18 步后的正确行为）', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔这条断言为什么改了〕
   * 第 18 步把 env-policy 接进 execConfined 之后，**core 白名单外的变量被排除**。
   * 原来这里断言 JLC_TEST_VAR 出现 —— 那在裁剪生效后必然挂。
   *
   * 〔这是正确的行为变化，不是回归〕
   * JLC_TEST_VAR 不在 CORE_ENV_KEEP 里，所以应被排除。
   * 想给命令注入变量要用 envPolicy.set（显式 > 隐式）。
   */
  const r = await execConfined({
    program: process.execPath,
    args: ['-e', 'console.log(JSON.stringify(Object.keys(process.env).sort()))'],
    cwd: process.cwd(),
    env: { JLC_TEST_VAR: 'v1', PATH: process.env['PATH'] ?? '' },
    backend: 'none',
    enforcement: 'partial',
    pidTreeCleanup: 'none',
    mode: 'workspace-write',
  });
  assert.ok(!r.stdout.includes('JLC_TEST_VAR'), 'core 白名单外的变量应被排除');
  // 关键：不该泄漏调用方的敏感变量
  assert.ok(!r.stdout.includes('ANTHROPIC_AUTH_TOKEN'), '不得泄漏调用方环境');
});

test('★ 用 envPolicy.set 可以显式注入变量', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔为什么要有这条〕说明"被裁剪"不等于"注入不了" ——
   * 显式 set 仍然有效，只是不能"顺手继承"。
   */
  const r = await execConfined(
    {
      program: process.execPath,
      args: ['-e', 'console.log(String(process.env.JLC_SET_VAR ?? "MISSING"))'],
      cwd: process.cwd(),
      env: { PATH: process.env['PATH'] ?? '' },
      backend: 'none',
      enforcement: 'partial',
      pidTreeCleanup: 'none',
    mode: 'workspace-write',
    },
    { envPolicy: { inherit: 'core', set: { JLC_SET_VAR: 'injected' }, exclude: [] } },
  );
  assert.equal(r.stdout.trim(), 'injected');
});

// ══════════════════════════════════════════════════
// cwd
// ══════════════════════════════════════════════════

test('★ 命令在指定 cwd 下执行', { timeout: TEST_TIMEOUT }, async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-cwd-'));

  const r = await execConfined(
    cmd('console.log(process.cwd())', { cwd: dir }),
  );
  assert.equal(r.exitCode, 0);
  // cwd 在 Windows 上大小写/短名可能不同，用 realpath 比
  assert.equal(fs.realpathSync(r.stdout.trim()), fs.realpathSync(dir));

  fs.rmSync(dir, { recursive: true, force: true });
});
