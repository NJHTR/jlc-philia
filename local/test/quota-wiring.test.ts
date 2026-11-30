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

test('★★★ 未实现的配额不写进 policy（会被 serde 静默忽略）', () => {
  /*
   * 〔为什么重要〕
   * Rust 侧没有 JOB_MEMORY / CPU 时间。
   * 若写进去，serde 会**静默跳过** —— 于是 TS 侧以为设了、实际没设。
   */
  const p = toRustPolicy(
    basePolicy({ limits: { maxCpuTimeMs: 5000, maxJobMemoryBytes: 64 * MiB } }),
  );
  assert.equal('max_processes' in p, false);
  assert.equal('max_process_memory_bytes' in p, false);
});

test('★★ 混合时只写有效的那些', () => {
  const p = toRustPolicy(
    basePolicy({
      limits: { maxProcesses: 4, maxCpuTimeMs: 5000, maxProcessMemoryBytes: 256 * MiB },
    }),
  );
  assert.equal(p.max_processes, 4);
  assert.equal(p.max_process_memory_bytes, 256 * MiB);
  assert.equal(Object.keys(p).some((k) => k.includes('cpu')), false, '不该有 cpu 字段');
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
