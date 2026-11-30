/**
 * 沙箱 exe 的配额强制测试（§17 第 33 步）。
 *
 * ★ 这一步让 `quota.ts` 的判定变成**实际约束**。
 *
 * 依据 §8.1.5.1 实测：嵌套 Job 下 ACTIVE_PROCESS / PROCESS_MEMORY 有效。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const NODE = process.execPath;
const TEST_TIMEOUT = 120_000;

interface Setup {
  tmp: string;
  ws: string;
  policy: (name: string, obj: Record<string, unknown>) => string;
  cleanup: () => void;
}

function setup(): Setup {
  const tmp = mkdtempSync(join(tmpdir(), 'q-'));
  const ws = join(tmp, 'ws');
  mkdirSync(ws, { recursive: true });
  return {
    tmp,
    ws,
    policy: (name, obj) => {
      const p = join(tmp, name);
      writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8');
      return p;
    },
    cleanup: () => rmSync(tmp, { recursive: true, force: true }),
  };
}

function runSandboxed(args: string[], timeoutMs = 90_000) {
  const r = spawnSync(EXE, args, { encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

const hasExe = existsSync(EXE);

// ══════════════════════════════════════════════════
// ★★★ 装配额：note 是否出现
// ══════════════════════════════════════════════════

test('★★★ 不配额 → 不打"配额已装"的 note', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', { write_scope: 'workspace', workspace: s.ws });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', 'console.log("OK")']);
    assert.equal(r.code, 0);
    assert.ok(!r.stderr.includes('配额已装'), '没配额不该说有');
  } finally {
    s.cleanup();
  }
});

test('★★★ 设 max_processes → note 里写明限额', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', {
      write_scope: 'workspace',
      workspace: s.ws,
      max_processes: 2,
    });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', 'console.log("OK")']);
    assert.equal(r.code, 0, '装配额不该让命令失败');
    assert.ok(r.stderr.includes('配额已装'), '应报"配额已装"');
    assert.match(r.stderr, /processes<=2/);
  } finally {
    s.cleanup();
  }
});

test('★★★ 不设 KILL_ON_JOB_CLOSE（嵌套下无效，不放假保证）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔怎么测〕
   * 源码里不该有 KILL_ON_JOB_CLOSE 被**设置**的代码
   * （注释里提到可以）。
   */
  const src = readFileSync('sandbox/src/main.rs', 'utf8');
  const lines = src.split('\n');
  const sets = lines.filter(
    (l) => l.includes('KILL_ON_JOB_CLOSE') && !l.trim().startsWith('//') && !l.trim().startsWith('*'),
  );
  assert.equal(sets.length, 0, `不该在代码里设 KILL_ON_JOB_CLOSE（找到：${sets.join(' | ')}）`);
});

// ══════════════════════════════════════════════════
// ★★★ max_processes = 0 的语义歧义
// ══════════════════════════════════════════════════

test('★★★ max_processes=0 → 报"语义歧义"且不装（命令仍成功）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么这条重要〕
   * `ACTIVE_PROCESS = 0` 在 Win32 里表示"不限制" ——
   * 而调用方写 0 很可能想说"一个都不许"。
   *
   * 双保险：local 侧 validateLimits 已拒；Rust 侧再拒一次。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', {
      write_scope: 'workspace',
      workspace: s.ws,
      max_processes: 0,
    });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', 'console.log("OK")']);
    assert.equal(r.code, 0, '配置问题不该让命令失败');
    assert.match(r.stderr, /语义歧义/);
    assert.ok(!r.stderr.includes('配额已装'), '歧义的配额不该装');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 内存配额真的生效（带对照组）
// ══════════════════════════════════════════════════

const ALLOC_256M = 'const a = Buffer.alloc(256*1024*1024); a.fill(1); console.log("ALLOCATED");';

test('★★★ 验收 26：内存受限（64 MiB 限额下分配 256 MiB 失败）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', {
      write_scope: 'workspace',
      workspace: s.ws,
      max_process_memory_bytes: 64 * 1024 * 1024,
    });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', ALLOC_256M]);
    assert.ok(r.stderr.includes('配额已装'), '应报"配额已装"');
    assert.ok(!r.stdout.includes('ALLOCATED'), '超限的分配不该成功');
    /*
     * 〔为什么断言 stderr 里有 RangeError〕
     * node 的分配失败会抛 RangeError。
     * 若换成别的错（如启动失败），这条断言会挂 —— 那正是我们要区分的。
     */
    assert.match(r.stderr, /RangeError|allocation failed/);
  } finally {
    s.cleanup();
  }
});

test('★★★ 对照组：不限额时同样的分配成功', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么必须对照组〕
   * 没有它，"分配失败"可能归因于 node 环境而不是配额。
   * 对照组证明分配方式本身没问题。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', { write_scope: 'workspace', workspace: s.ws });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', ALLOC_256M]);
    assert.equal(r.code, 0);
    assert.ok(r.stdout.includes('ALLOCATED'), '不限额时应能分配');
  } finally {
    s.cleanup();
  }
});

test('★★★ 限额足够大时不干扰正常命令', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么这条重要〕
   * 配额太紧会让沙箱不可用。要证明"合理的配额不碍事"。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', {
      write_scope: 'workspace',
      workspace: s.ws,
      max_processes: 8,
      max_process_memory_bytes: 1024 * 1024 * 1024,
    });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', 'console.log("OK")']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /OK/);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 两项都设
// ══════════════════════════════════════════════════

test('★★ 两项都设时 note 列出两项', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const pol = s.policy('p.json', {
      write_scope: 'workspace',
      workspace: s.ws,
      max_processes: 4,
      max_process_memory_bytes: 512 * 1024 * 1024,
    });
    const r = runSandboxed(['--policy', pol, '--', NODE, '-e', 'console.log("OK")']);
    assert.equal(r.code, 0);
    assert.match(r.stderr, /processes<=4/);
    assert.match(r.stderr, /memory<=512 MiB/);
  } finally {
    s.cleanup();
  }
});
