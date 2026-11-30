/**
 * 四项配额的端到端强制（§17 第 44 步）。
 *
 * ★ 第 34 步只映射了两项（另两项那时是 unknown）。
 * ★ 第 43 步实测 `JOB_MEMORY` 与 CPU 时间有效 → 本轮装进沙箱。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { toRustPolicy, WindowsRestrictedTokenProvider } from '../src/sandbox-provider.js';
import type { SandboxPolicy } from '../src/sandbox-seam.js';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const hasExe = existsSync(EXE);
const MiB = 1024 * 1024;
const TEST_TIMEOUT = 180_000;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'q44-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  let n = 0;
  const provider = new WindowsRestrictedTokenProvider({
    exePath: EXE,
    policyDir: join(tmp, 'run'),
    nextId: () => `p${++n}`,
  });
  return { tmp, ws, provider, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

// ══════════════════════════════════════════════════
// ★★★ 四项全部映射（toRustPolicy）
// ══════════════════════════════════════════════════

test('★★★ 四项配额全部映射到 RustPolicy', () => {
  const p = toRustPolicy({
    mode: 'workspace-write',
    workspaceRoot: 'C:\\ws',
    limits: {
      maxProcesses: 4,
      maxProcessMemoryBytes: 128 * MiB,
      maxJobMemoryBytes: 256 * MiB,
      maxCpuTimeMs: 5000,
    },
  });
  assert.equal(p.max_processes, 4);
  assert.equal(p.max_process_memory_bytes, 128 * MiB);
  assert.equal(p.max_job_memory_bytes, 256 * MiB);
  assert.equal(p.max_cpu_time_ms, 5000);
});

test('★★★ 未设的配额不出现（不传 undefined）', () => {
  const p = toRustPolicy({
    mode: 'workspace-write',
    workspaceRoot: 'C:\\ws',
    limits: { maxJobMemoryBytes: 64 * MiB },
  });
  assert.equal('max_processes' in p, false);
  assert.equal('max_process_memory_bytes' in p, false);
  assert.equal('max_cpu_time_ms' in p, false);
  assert.equal(p.max_job_memory_bytes, 64 * MiB);
});

// ══════════════════════════════════════════════════
// ★★★ policy.json 落盘
// ══════════════════════════════════════════════════

test('★★★ policy.json 里四项都在', { timeout: 60_000 }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const cmd = await s.provider.confine(
      ['x'],
      {
        mode: 'workspace-write',
        workspaceRoot: s.ws,
        limits: {
          maxProcesses: 4,
          maxProcessMemoryBytes: 128 * MiB,
          maxJobMemoryBytes: 256 * MiB,
          maxCpuTimeMs: 5000,
        },
      },
      { cwd: s.ws, env: { PATH: '' } },
    );
    const obj = JSON.parse(readFileSync(cmd.policyPath as string, 'utf8')) as Record<string, unknown>;
    assert.equal(obj['max_processes'], 4);
    assert.equal(obj['max_process_memory_bytes'], 128 * MiB);
    assert.equal(obj['max_job_memory_bytes'], 256 * MiB);
    assert.equal(obj['max_cpu_time_ms'], 5000);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ JOB_MEMORY 真的生效
// ══════════════════════════════════════════════════

test('★★★ JOB_MEMORY 生效：64 MiB 限额下分配 100 MiB 失败', { timeout: TEST_TIMEOUT }, async () => {
  /*
   * 〔与 PROCESS_MEMORY 测试的区别〕
   * 那条限单进程；这条限**整树**。
   * 单进程分配 100MB，限额 64MB → 应失败。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const code = 'const a=Buffer.alloc(100*1024*1024); a.fill(1); console.log("ALLOC100")';
    const cmd = await s.provider.confine(
      [process.execPath, '-e', code],
      {
        mode: 'workspace-write',
        workspaceRoot: s.ws,
        limits: { maxJobMemoryBytes: 64 * MiB },
      },
      { cwd: s.ws, env: { PATH: process.env.PATH ?? '' } },
    );
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 90_000 });
    assert.ok(!(r.stdout ?? '').includes('ALLOC100'), '超限的分配不该成功');
    assert.ok((r.stderr ?? '').includes('配额已装'), '应报"配额已装"');
    assert.match(r.stderr ?? '', /job-memory<=64 MiB/);
  } finally {
    s.cleanup();
  }
});

test('★★★ JOB_MEMORY 对照组：不限额时 100 MiB 分配成功', { timeout: TEST_TIMEOUT }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const code = 'const a=Buffer.alloc(100*1024*1024); a.fill(1); console.log("ALLOC100")';
    const cmd = await s.provider.confine(
      [process.execPath, '-e', code],
      { mode: 'workspace-write', workspaceRoot: s.ws },
      { cwd: s.ws, env: { PATH: process.env.PATH ?? '' } },
    );
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 90_000 });
    assert.equal(r.status, 0);
    assert.ok((r.stdout ?? '').includes('ALLOC100'));
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ CPU 时间真的生效
// ══════════════════════════════════════════════════

test('★★★ CPU 限额生效：2 秒限额下 60 秒忙循环被中断', { timeout: TEST_TIMEOUT }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const code = 'const t=Date.now(); while(Date.now()-t < 60000){}; console.log("LOOPDONE")';
    const cmd = await s.provider.confine(
      [process.execPath, '-e', code],
      {
        mode: 'workspace-write',
        workspaceRoot: s.ws,
        limits: { maxCpuTimeMs: 2000 },
      },
      { cwd: s.ws, env: { PATH: process.env.PATH ?? '' } },
    );
    const t0 = Date.now();
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 120_000 });
    const elapsed = (Date.now() - t0) / 1000;

    assert.ok(!(r.stdout ?? '').includes('LOOPDONE'), '忙循环不该跑完');

    /*
     * ★★★ 两个方向都要断言 —— 这是破坏 ③ 教我的。
     *
     * 〔原断言只有 elapsed < 30〕太宽：
     *   · 正确换算（2 秒限额）→ 5.7 秒  < 30 ✓
     *   · 单位错（2000 当 100ns = 0.2ms）→ 0.5 秒  < 30 ✓
     *   → **区分不出两种情况**，破坏抓不到。
     *
     * 〔上界 elapsed < 30〕证明限额起了作用（否则要跑满 60 秒）。
     * 〔下界 elapsed >= 1.8〕证明限额**数值被正确理解**：
     *   - 限额是"用户 CPU 时间"，纯忙循环的用户 CPU ≈ 墙钟
     *   - 要用完 2 秒 CPU，墙钟必然 ≥ 2 秒
     *   - 留 10% 余量（1.8）避免边界抖动
     *   - 若单位换算错（当 100ns），0.2ms 就触发 → 墙钟 < 2 秒 → 挂
     */
    /*
     * ★★★ 三个断言，覆盖三种异常：
     *
     * ① elapsed < 30   —— 限额起了作用（否则跑满 60 秒）
     * ② elapsed >= 1.8 —— **限额数值被正确理解**
     *                     （2 秒 CPU 用完，墙钟必然 ≥ 2 秒；留 10% 余量）
     * ③ status !== null —— **进程真的启动过**
     *                     实测：单位换算错时（2000 当 100ns = 0.2ms），
     *                     进程连初始化都来不及就被杀 → status === null、耗时 0 秒。
     *
     * 〔③ 为什么必须有〕
     * 破坏 ③（单位换算错）实测表现为 "耗时 0.00 秒 + status=null"。
     * 只断言 ② 也能挂（0 < 1.8），但断言信息会误导成"太短"，
     * 而真实原因是"进程根本没起来"。
     * 分开断言能让失败信息**指向真正的原因**。
     */
    assert.ok(elapsed < 30, `应被 CPU 限额中断（不跑满 60 秒），实际耗时 ${elapsed.toFixed(1)} 秒`);
    assert.notEqual(
      r.status,
      null,
      `进程应正常启动（status=null 说明它被杀得太快或启动失败，耗时 ${elapsed.toFixed(2)} 秒）`,
    );
    assert.ok(
      elapsed >= 1.8,
      `CPU 限额 2 秒，墙钟不该短于 2 秒 —— 实际 ${elapsed.toFixed(2)} 秒。若过短，说明单位换算错了（ms 被当成 100ns）`,
    );
  } finally {
    s.cleanup();
  }
});

test('★★★ CPU 限额对照组：不限额时 3 秒忙循环跑完', { timeout: TEST_TIMEOUT }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const code = 'const t=Date.now(); while(Date.now()-t < 3000){}; console.log("LOOPDONE")';
    const cmd = await s.provider.confine(
      [process.execPath, '-e', code],
      { mode: 'workspace-write', workspaceRoot: s.ws },
      { cwd: s.ws, env: { PATH: process.env.PATH ?? '' } },
    );
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0);
    assert.ok((r.stdout ?? '').includes('LOOPDONE'), '不限额时应跑完');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 四项同时设
// ══════════════════════════════════════════════════

test('★★ 四项同时设时 note 全部列出', { timeout: 60_000 }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const cmd = await s.provider.confine(
      [process.execPath, '-e', 'console.log("OK")'],
      {
        mode: 'workspace-write',
        workspaceRoot: s.ws,
        limits: {
          maxProcesses: 4,
          maxProcessMemoryBytes: 256 * MiB,
          maxJobMemoryBytes: 512 * MiB,
          maxCpuTimeMs: 30_000,
        },
      },
      { cwd: s.ws, env: { PATH: process.env.PATH ?? '' } },
    );
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0);
    assert.match(r.stderr ?? '', /processes<=4/);
    assert.match(r.stderr ?? '', /memory<=256 MiB/);
    assert.match(r.stderr ?? '', /job-memory<=512 MiB/);
    assert.match(r.stderr ?? '', /cpu<=30000 ms/);
  } finally {
    s.cleanup();
  }
});
