/**
 * `SandboxProvider` 实现测试（§17 第 23 步）。
 *
 * 核心风险：**TS → Rust 的字段名翻译写错不会报错** ——
 * Rust 侧 `#[serde(default)]` 会静默用默认值，策略失效。
 * 所以测试要**直接检查生成的 JSON 形状**。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  WindowsRestrictedTokenProvider,
  modeToWriteScope,
  policyWithTemp,
  toRustPolicy,
} from '../src/sandbox-provider.js';
import { SandboxUnavailableError, type SandboxPolicy } from '../src/sandbox-seam.js';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');

function policy(over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { mode: 'workspace-write', workspaceRoot: 'C:\\ws', ...over };
}

// ══════════════════════════════════════════════════
// ★★★ 跨语言契约：字段名必须与 Rust 侧一致
// ══════════════════════════════════════════════════

test('★★★ RustPolicy 用 workspace 而不是 workspaceRoot', () => {
  /*
   * 〔为什么这条最重要〕
   * Rust 侧字段叫 `workspace`。若写成 `workspaceRoot`，
   * serde 会**忽略未知字段**（默认行为），`workspace` 缺失 →
   * `Policy.workspace` 反序列化失败 → 沙箱报错。
   *
   * 但若 Rust 侧字段有 `#[serde(default)]`，那就是**静默失效**。
   * 所以这里直接断言 JSON 的键名。
   */
  const rp = toRustPolicy(policy());
  assert.equal(rp.workspace, 'C:\\ws');
  assert.equal('workspaceRoot' in rp, false, '不能出现 workspaceRoot');
});

test('★★★ RustPolicy 用 write_scope 而不是 mode', () => {
  const rp = toRustPolicy(policy({ mode: 'workspace-write' }));
  assert.equal(rp.write_scope, 'workspace');
  assert.equal('mode' in rp, false, '不能出现 mode');
});

test('★★★ RustPolicy 用 temp_dir 而不是 extraWritableRoots', () => {
  const rp = toRustPolicy(policy({ extraWritableRoots: ['C:\\temp'] }));
  assert.equal(rp.temp_dir, 'C:\\temp');
  assert.equal('extraWritableRoots' in rp, false);
  assert.equal('extraWritableRoot' in rp, false);
});

// ══════════════════════════════════════════════════
// ★★★ mode → write_scope 映射
// ══════════════════════════════════════════════════

test('★★★ read-only → none（不是 read-only）', () => {
  /*
   * 〔为什么〕沙箱侧 write_scope 的值域是 none / workspace / fs，
   * 语义是"允许写到哪"。read-only = 哪都不允许 = none。
   */
  assert.equal(modeToWriteScope('read-only'), 'none');
});

test('★★★ workspace-write → workspace', () => {
  assert.equal(modeToWriteScope('workspace-write'), 'workspace');
});

test('★★★ danger-full-access 抛错（不应被包装）', () => {
  /*
   * 〔为什么抛错而不是返回 'fs'〕
   * 'fs' 是**最宽松**的值 —— 那是危险的默认。
   * 抛错能让误用立刻暴露。
   */
  assert.throws(() => modeToWriteScope('danger-full-access'), /不应被包装/);
});

// ══════════════════════════════════════════════════
// ★★ 多个额外可写根 → 报告而不是静默丢弃
// ══════════════════════════════════════════════════

test('★★★ 两个额外可写根 → 抛错（Rust 只支持一个）', () => {
  /*
   * 〔为什么必须抛错〕静默丢弃会让"我以为授权了三个目录"变成
   * "只授权了一个"，而且无提示。
   */
  assert.throws(
    () => toRustPolicy(policy({ extraWritableRoots: ['C:\\a', 'C:\\b'] })),
    /只支持一个临时目录/,
  );
});

test('★ 零个额外可写根 → temp_dir 不出现', () => {
  const rp = toRustPolicy(policy());
  assert.equal('temp_dir' in rp, false);
});

// ══════════════════════════════════════════════════
// ★★ confine 的三个分支
// ══════════════════════════════════════════════════

test('★★★ danger-full-access → 不包装', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({
      exePath: EXE,
      policyDir: dir,
    });
    const c = await p.confine(
      ['node', '-e', '1'],
      policy({ mode: 'danger-full-access' }),
      { cwd: 'C:\\ws', env: {} },
    );
    assert.equal(c.backend, 'none');
    assert.equal(c.program, 'node');
    assert.deepEqual(c.args, ['-e', '1']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★★ exe 不存在 → 抛 SandboxUnavailableError（不静默无隔离）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({
      exePath: join(dir, 'no-such-sandbox.exe'),
      policyDir: dir,
    });
    await assert.rejects(
      () => p.confine(['node'], policy(), { cwd: 'C:\\ws', env: {} }),
      (e: unknown) => e instanceof SandboxUnavailableError,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★★ 正常包装 → exe + --policy + -- + argv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({ exePath: EXE, policyDir: dir });
    const c = await p.confine(['node', '-e', '1'], policy(), {
      cwd: 'C:\\ws',
      env: { PATH: 'x' },
    });

    assert.equal(c.program, EXE);
    assert.deepEqual(c.args.slice(0, 3), ['--policy', c.policyPath, '--']);
    assert.deepEqual(c.args.slice(3), ['node', '-e', '1']);
    assert.equal(c.backend, 'windows-restricted-token');
    assert.equal(c.enforcement, 'partial', '设备对象/命名管道是已知缺口');
    assert.equal(c.pidTreeCleanup, 'pid-tree', 'Job 在嵌套下失效');
    assert.equal(c.mode, 'workspace-write');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★★★ policy.json 真的写出来了，且内容正确
// ══════════════════════════════════════════════════

test('★★★ policy.json 存在且字段名正确', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({ exePath: EXE, policyDir: dir });
    const c = await p.confine(['node'], policy({ extraWritableRoots: ['C:\\temp'] }), {
      cwd: 'C:\\ws',
      env: {},
    });

    assert.ok(c.policyPath !== undefined);
    assert.ok(existsSync(c.policyPath), 'policy.json 必须存在');
    const raw = JSON.parse(readFileSync(c.policyPath, 'utf8')) as Record<string, unknown>;
    assert.equal(raw['workspace'], 'C:\\ws');
    assert.equal(raw['write_scope'], 'workspace');
    assert.equal(raw['temp_dir'], 'C:\\temp');
    assert.equal('workspaceRoot' in raw, false);
    assert.equal('mode' in raw, false);
    assert.equal('extraWritableRoots' in raw, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★ 并发 confine 不覆盖同一个 policy.json', async () => {
  /*
   * 〔为什么重要〕并发命令会互相覆盖 policy → 一个命令用另一个的策略跑。
   */
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({ exePath: EXE, policyDir: dir });
    const a = await p.confine(['a'], policy({ workspaceRoot: 'C:\\a' }), { cwd: 'C:\\a', env: {} });
    const b = await p.confine(['b'], policy({ workspaceRoot: 'C:\\b' }), { cwd: 'C:\\b', env: {} });
    assert.notEqual(a.policyPath, b.policyPath);
    const ra = JSON.parse(readFileSync(String(a.policyPath), 'utf8')) as Record<string, unknown>;
    const rb = JSON.parse(readFileSync(String(b.policyPath), 'utf8')) as Record<string, unknown>;
    assert.equal(ra['workspace'], 'C:\\a');
    assert.equal(rb['workspace'], 'C:\\b');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★★ probe
// ══════════════════════════════════════════════════

test('★★ probe：exe 存在 → true', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({ exePath: EXE, policyDir: dir });
    assert.equal(await p.probe(), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('★★ 验收 27：沙箱就绪检查（probe：exe 不存在 → false）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sp-'));
  try {
    const p = new WindowsRestrictedTokenProvider({
      exePath: join(dir, 'nope.exe'),
      policyDir: dir,
    });
    assert.equal(await p.probe(), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ══════════════════════════════════════════════════
// ★★ policyWithTemp：把 session-temp 接进来
// ══════════════════════════════════════════════════

test('★★★ policyWithTemp 把 temp 加进额外可写根', () => {
  const out = policyWithTemp(policy(), 'C:\\session-temp');
  assert.deepEqual(out.extraWritableRoots, ['C:\\session-temp']);
});

test('★★ policyWithTemp 不覆盖已有的可写根', () => {
  const out = policyWithTemp(policy({ extraWritableRoots: ['C:\\a'] }), 'C:\\temp');
  assert.deepEqual(out.extraWritableRoots, ['C:\\a', 'C:\\temp']);
});

test('★ policyWithTemp 无 temp 时原样返回', () => {
  const base = policy();
  assert.equal(policyWithTemp(base, undefined), base);
});
