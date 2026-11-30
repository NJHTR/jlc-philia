/**
 * 验收 1 / 3 / 11 的补充测试（§15.2）。
 *
 * 〔为什么需要单独一个文件〕
 * 前几轮写了大量测试，但**没有一条**真的验：
 *   · #1 沙箱内能跑外部 exe（sandbox-exec-class 只测分类，不证明真的跑了）
 *   · #3 写工作区成功（file-fence 只测围栏判定，不证明真的写成功了）
 *   · #11 进程树被杀（完全没有）
 *
 * 这三条都是"有/无沙箱会得到不同结果"的核心用例（§15.1 的方法论）。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const NODE = process.execPath;
const hasExe = existsSync(EXE);
const TEST_TIMEOUT = 120_000;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'acc-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  const pol = join(tmp, 'p.json');
  const writePolicy = (extra: Record<string, unknown> = {}): string => {
    writeFileSync(
      pol,
      JSON.stringify({ write_scope: 'workspace', workspace: ws, ...extra }, null, 2),
      'utf8',
    );
    return pol;
  };
  return { tmp, ws, writePolicy, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

function runSandboxed(policyPath: string, args: string[], timeoutMs = 90_000) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ══════════════════════════════════════════════════
// ★★★ 验收 1：沙箱内能跑外部 exe
// ══════════════════════════════════════════════════

test('★★★ 验收 1：沙箱内能跑外部 exe（node 真的执行并输出）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.writePolicy();
    /*
     * 〔为什么这条不能靠 sandbox-exec-class 的"成功 → succeeded"〕
     * 那条只验**退出码 0 被分类成 succeeded** ——
     * 用一个直接 exit 0 的假进程也能过。它不证明"外部 exe 真的跑起来了"。
     *
     * 这里让 node 真的执行一段代码并**产生可验证的输出**。
     */
    const r = runSandboxed(pol, [NODE, '-e', 'console.log("EXTERNAL-EXE-RAN")']);
    assert.equal(r.code, 0, `应成功，stderr=${r.stderr.slice(0, 200)}`);
    assert.match(r.stdout, /EXTERNAL-EXE-RAN/, '外部 exe 的输出应原样带回');
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 1 对照：无沙箱也能跑（证明"外部 exe 可跑"不是沙箱的功劳）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么需要对照〕
   * 如果没有这一条，"沙箱内能跑外部 exe"可能只是"系统本来能跑"。
   * 对照证明两边都能跑 —— 那说明**沙箱没有破坏可执行性**。
   */
  const r = spawnSync(NODE, ['-e', 'console.log("EXTERNAL-EXE-RAN")'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout ?? '', /EXTERNAL-EXE-RAN/);
});

// ══════════════════════════════════════════════════
// ★★★ 验收 3：写工作区成功
// ══════════════════════════════════════════════════

test('★★★ 验收 3：写工作区成功（文件真的出现在磁盘上）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.writePolicy();
    const target = join(s.ws, 'written.txt');
    const code = `require('fs').writeFileSync(${JSON.stringify(target)}, 'WROTE-IN-WORKSPACE')`;
    const r = runSandboxed(pol, [NODE, '-e', code]);
    assert.equal(r.code, 0, `写工作区应成功，stderr=${r.stderr.slice(0, 200)}`);
    /*
     * 〔关键断言〕不是"命令退出 0"，而是**文件真的存在且内容正确**。
     * file-fence 的「工作区内写 → allow」只验围栏判定，不证明真的写成功。
     */
    assert.equal(existsSync(target), true, '文件应真的出现在磁盘上');
    assert.equal(readFileSync(target, 'utf8'), 'WROTE-IN-WORKSPACE');
  } finally {
    s.cleanup();
  }
});

test('★★★ 验收 3 对照：read-only 下同样的写失败（§15.1 方法论）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔这是 §15.1 要求的"有/无沙箱得到不同结果"〕
   * 同一个目标路径：
   *   · workspace-write → 成功（上一条）
   *   · read-only       → 失败（这一条）
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.writePolicy({ write_scope: 'none' });
    const target = join(s.ws, 'should-not-exist.txt');
    const code = `require('fs').writeFileSync(${JSON.stringify(target)}, 'x')`;
    runSandboxed(pol, [NODE, '-e', code]);
    assert.equal(existsSync(target), false, 'read-only 下不该写成功');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 验收 11：进程树被杀
// ══════════════════════════════════════════════════

test('★★★ 验收 11：命令结束后后台进程不存在', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.writePolicy();
    /*
     * 〔怎么造"后台进程"〕
     * node 起一个子进程（spawn detached），父进程立刻退出。
     * 沙箱应在命令结束后用 PID 树清理把孙进程杀掉。
     *
     * 〔怎么观测〕
     * 让孙进程把 PID 写进工作区的文件 —— 那是我们唯一的观测点。
     * 然后用 tasklist 查那个 PID 是否还在。
     */
    const pidFile = join(s.ws, 'child.pid');
    const code = [
      "const { spawn } = require('child_process');",
      "const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { detached: true, stdio: 'ignore' });",
      `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      'c.unref();',
      'console.log("SPAWNED " + c.pid);',
    ].join('\n');

    const r = runSandboxed(pol, [NODE, '-e', code]);
    assert.equal(r.code, 0, `父命令应成功，stderr=${r.stderr.slice(0, 200)}`);
    assert.equal(existsSync(pidFile), true, '孙进程应写下自己的 PID');

    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `PID 应是正整数，实际 ${pid}`);

    /*
     * 〔为什么等一会儿〕
     * 进程退出到 PID 从任务表消失有极短延迟。
     */
    const check = spawnSync(
      'tasklist',
      ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { encoding: 'utf8', timeout: 30_000 },
    );
    const stillThere = (check.stdout ?? '').includes(`"${pid}"`);
    /*
     * 〔断言什么〕孙进程必须不在了。
     * 若 PID 树清理失效，它会活到 60 秒后 —— 那就是验收 11 挂。
     */
    assert.equal(stillThere, false, `孙进程 PID ${pid} 应已被清理，但仍在任务表里`);
  } finally {
    s.cleanup();
  }
});
