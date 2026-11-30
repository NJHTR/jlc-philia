/**
 * 配额接线测试（§17 第 34 步）。
 *
 * `SandboxPolicy.limits` → `RustPolicy` → `policy.json` → 沙箱强制。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { toRustPolicy, WindowsRestrictedTokenProvider } from '../src/sandbox-provider.js';
import type { SandboxPolicy } from '../src/sandbox-seam.js';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const hasExe = existsSync(EXE);
const MiB = 1024 * 1024;

function basePolicy(extra: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { mode: 'workspace-write', workspaceRoot: 'C:\\ws', ...extra };
}

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'lim-'));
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
// ★★★ toRustPolicy 的映射
// ══════════════════════════════════════════════════

test('★★★ 无 limits → 不写配额字段', () => {
  const p = toRustPolicy(basePolicy());
  assert.equal('max_processes' in p, false);
  assert.equal('max_process_memory_bytes' in p, false);
});

test('★★★ maxProcesses 映射到 max_processes', () => {
  const p = toRustPolicy(basePolicy({ limits: { maxProcesses: 3 } }));
  assert.equal(p.max_processes, 3);
});

test('★★★ maxProcessMemoryBytes 映射到 max_process_memory_bytes', () => {
  const p = toRustPolicy(basePolicy({ limits: { maxProcessMemoryBytes: 128 * MiB } }));
  assert.equal(p.max_process_memory_bytes, 128 * MiB);
});

test('★★★ 非法配额抛错（不让荒唐值进 policy.json）', () => {
  /*
   * 〔为什么在 TS 侧就抛〕
   * 一个荒唐的配额会让沙箱要么不可用、要么形同虚设。
   * 抛错比"写进去让 Rust 去猜"好。
   */
  assert.throws(
    () => toRustPolicy(basePolicy({ limits: { maxProcesses: 0 } })),
    /配额非法/,
  );
  assert.throws(
    () => toRustPolicy(basePolicy({ limits: { maxProcessMemoryBytes: 100 } })),
    /配额非法/,
  );
});

test('★★★ 第 44 步后没有"未实现"的配额了（四项全映射）', () => {
  /*
   * 〔历史〕
   * 第 34 步这条断言"JOB_MEMORY / CPU 时间不该写进 policy" ——
   * 因为 Rust 侧那时没装，写进去会被 serde 静默跳过。
   *
   * 〔第 44 步〕四项全部实现 → 全部映射。
   * 这条测试改成断言"四项都能映射"，防止将来有人把某项又删掉。
   */
  const p = toRustPolicy(
    basePolicy({
      limits: {
        maxProcesses: 1,
        maxProcessMemoryBytes: 64 * MiB,
        maxJobMemoryBytes: 128 * MiB,
        maxCpuTimeMs: 1000,
      },
    }),
  );
  assert.equal(p.max_processes, 1);
  assert.equal(p.max_process_memory_bytes, 64 * MiB);
  assert.equal(p.max_job_memory_bytes, 128 * MiB);
  assert.equal(p.max_cpu_time_ms, 1000);
});

test('★★★ 混合时四项全部映射（第 44 步后 cpu 也映射了）', () => {
  /*
   * 〔历史〕
   * 第 34 步时这条断言是 "不该有 cpu 字段" ——
   * 因为那时 maxCpuTimeMs 未实测、Rust 侧没装，
   * 传过去会被 serde 静默忽略（TS 侧以为设了、实际没设）。
   *
   * 〔第 43 步实测有效、第 44 步装进沙箱〕
   * → 现在应该映射，否则就是"能表达但没传下去"。
   */
  const p = toRustPolicy(
    basePolicy({
      limits: {
        maxProcesses: 4,
        maxCpuTimeMs: 5000,
        maxProcessMemoryBytes: 256 * MiB,
        maxJobMemoryBytes: 512 * MiB,
      },
    }),
  );
  assert.equal(p.max_processes, 4);
  assert.equal(p.max_process_memory_bytes, 256 * MiB);
  assert.equal(p.max_job_memory_bytes, 512 * MiB);
  assert.equal(p.max_cpu_time_ms, 5000, '第 44 步后 cpu 时间应映射');
});

// ══════════════════════════════════════════════════
// ★★★ policy.json 的落盘形状
// ══════════════════════════════════════════════════

test('★★★ policy.json 里真的有配额字段', { timeout: 60_000 }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const cmd = await s.provider.confine(
      ['x'],
      {
        mode: 'workspace-write',
        workspaceRoot: s.ws,
        limits: { maxProcesses: 3, maxProcessMemoryBytes: 128 * MiB },
      },
      { cwd: s.ws, env: { PATH: '' } },
    );
    assert.notEqual(cmd.policyPath, undefined, 'confine 应产出 policyPath');
    const obj = JSON.parse(readFileSync(cmd.policyPath as string, 'utf8')) as Record<string, unknown>;
    assert.equal(obj['max_processes'], 3);
    assert.equal(obj['max_process_memory_bytes'], 128 * MiB);
  } finally {
    s.cleanup();
  }
});

test('★★ 无 limits 时 policy.json 没有配额字段', { timeout: 60_000 }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const cmd = await s.provider.confine(
      ['x'],
      { mode: 'workspace-write', workspaceRoot: s.ws },
      { cwd: s.ws, env: { PATH: '' } },
    );
    const obj = JSON.parse(readFileSync(cmd.policyPath as string, 'utf8')) as Record<string, unknown>;
    assert.equal('max_processes' in obj, false);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 端到端：配额真的被执行
// ══════════════════════════════════════════════════

const ALLOC_256M = 'const a=Buffer.alloc(256*1024*1024); a.fill(1); console.log("ALLOCATED");';

test('★★★ 经 provider 的配额真的生效', { timeout: 120_000 }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const cmd = await s.provider.confine(
      [process.execPath, '-e', ALLOC_256M],
      {
        mode: 'workspace-write',
        workspaceRoot: s.ws,
        limits: { maxProcessMemoryBytes: 64 * MiB },
      },
      { cwd: s.ws, env: { PATH: '' } },
    );
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 90_000 });
    assert.ok(!(r.stdout ?? '').includes('ALLOCATED'), '超限的分配不该成功');
  } finally {
    s.cleanup();
  }
});

test('★★★ 对照组：不设配额时同样的分配成功', { timeout: 120_000 }, async () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const cmd = await s.provider.confine(
      [process.execPath, '-e', ALLOC_256M],
      { mode: 'workspace-write', workspaceRoot: s.ws },
      { cwd: s.ws, env: { PATH: '' } },
    );
    const r = spawnSync(cmd.program, cmd.args, { encoding: 'utf8', timeout: 90_000 });
    assert.equal(r.status, 0);
    assert.ok((r.stdout ?? '').includes('ALLOCATED'));
  } finally {
    s.cleanup();
  }
});
