/**
 * 移除外来包 ACE（§17 第 48 步）。
 *
 * ★ 关键实测前提：**我们能造出 `S-1-15-2-*` 的 ACE** ——
 *   实测 `icacls <dir> /grant "*S-1-15-2-1-2-3:(OI)(CI)(M)"` 成功。
 *   所以这条功能**可测**。
 *
 * ★ 本轮发现一个 bug：实现之后忘了改退出码 ——
 *   `verified=true` 但退出码 126。测试钉住"退出码与 verified 一致"。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const DUMP = resolve('sandbox/target/release/probe_dacl_dump.exe');
const hasExe = existsSync(EXE);
const hasDump = existsSync(DUMP);
const TEST_TIMEOUT = 90_000;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'rf-'));
  const dir = join(tmp, 'dir');
  mkdirSync(dir, { recursive: true });
  return { tmp, dir, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

/** 数 DACL 里 `S-1-15-2-*` 的 ACE 条数。 */
function countPackageAces(dir: string): number {
  const r = spawnSync(DUMP, [dir], { encoding: 'utf8', timeout: 60_000 });
  return (r.stdout ?? '').split('\n').filter((l) => l.includes('S-1-15-2-')).length;
}

/** 用 icacls 加一条 AppContainer ACE。返回是否成功。 */
function addPackageAce(dir: string, sid: string): boolean {
  const r = spawnSync('icacls', [dir, '/grant', `*${sid}:(OI)(CI)(M)`], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return r.status === 0;
}

function removeForeign(dir: string) {
  const r = spawnSync(EXE, ['--repair-remove-package', dir], { encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ══════════════════════════════════════════════════
// ★★★ 真的清掉了
// ══════════════════════════════════════════════════

test('★★★ 外来包 ACE 被清空', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe || !hasDump) return;
  const s = setup();
  try {
    assert.equal(addPackageAce(s.dir, 'S-1-15-2-1-2-3'), true, '应能加 AppContainer ACE');
    assert.equal(countPackageAces(s.dir), 1, '加了一条');

    const r = removeForeign(s.dir);
    assert.equal(countPackageAces(s.dir), 0, '清掉之后应为 0');
    assert.equal(r.code, 0, `verified 应返回 0，stderr=${r.stderr.slice(0, 150)}`);
  } finally {
    s.cleanup();
  }
});

test('★★★ 多条外来包 ACE 一次清掉', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe || !hasDump) return;
  const s = setup();
  try {
    addPackageAce(s.dir, 'S-1-15-2-1-2-3');
    addPackageAce(s.dir, 'S-1-15-2-9-8-7');
    assert.equal(countPackageAces(s.dir), 2);

    removeForeign(s.dir);
    assert.equal(countPackageAces(s.dir), 0, '两条应都被清掉');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 只删外来包 ACE，不动别的
// ══════════════════════════════════════════════════

test('★★★ 不清除其它 SID 的 ACE（非包 ACE 条数不变）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么这条最关键〕
   * 删错 ACE 会破坏别人的合法权限 —— 那比不删严重得多。
   *
   * 〔为什么用"非包 ACE 条数"而不是"当前用户 ACE 条数"〕
   * 破坏验证发现：破坏"不判前缀"时退出码是 125（SetEntriesInAclW 报错），
   * **不是因为我们检测到删错人**。
   * 那说明只断言"当前用户那条还在"**不够** ——
   * 其它组的 ACE 也可能被误删。
   *
   * 所以直接数**非 S-1-15-2-* 的 ACE 条数**，清理前后必须相同。
   */
  if (!hasExe || !hasDump) return;
  const s = setup();
  try {
    const beforeDump = spawnSync(DUMP, [s.dir], { encoding: 'utf8', timeout: 60_000 }).stdout ?? '';
    const countNonPackage = (dump: string): number =>
      dump.split('\n').filter((l) => /type=0x/.test(l) && !l.includes('S-1-15-2-')).length;

    const before = countNonPackage(beforeDump);
    assert.ok(before > 0, '基线：应有非包 ACE');

    addPackageAce(s.dir, 'S-1-15-2-1-2-3');
    removeForeign(s.dir);

    const afterDump = spawnSync(DUMP, [s.dir], { encoding: 'utf8', timeout: 60_000 }).stdout ?? '';
    const after = countNonPackage(afterDump);
    assert.equal(after, before, `非包 ACE 条数应不变（${before} → ${after}）`);
  } finally {
    s.cleanup();
  }
});

test('★★★ 当前用户的 ACE 也不被动过', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe || !hasDump) return;
  const s = setup();
  try {
    const beforeDump = spawnSync(DUMP, [s.dir], { encoding: 'utf8', timeout: 60_000 }).stdout ?? '';
    const beforeMine = (beforeDump.match(/mine=true/g) ?? []).length;
    assert.ok(beforeMine > 0, '基线：当前用户应有 ACE');

    addPackageAce(s.dir, 'S-1-15-2-1-2-3');
    removeForeign(s.dir);

    const afterDump = spawnSync(DUMP, [s.dir], { encoding: 'utf8', timeout: 60_000 }).stdout ?? '';
    const afterMine = (afterDump.match(/mine=true/g) ?? []).length;
    assert.equal(afterMine, beforeMine, '当前用户的 ACE 不该被动过');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 幂等
// ══════════════════════════════════════════════════

test('★★★ 没有外来包 ACE 时也算成功（幂等）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔语义〕目标状态是"没有外来包 ACE"。
   * 本来就没有 = 已满足 = verified=true。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const r = removeForeign(s.dir);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /verified=true/);
  } finally {
    s.cleanup();
  }
});

test('★★★ 重复清理仍成功', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    addPackageAce(s.dir, 'S-1-15-2-1-2-3');
    const r1 = removeForeign(s.dir);
    const r2 = removeForeign(s.dir);
    const r3 = removeForeign(s.dir);
    for (const r of [r1, r2, r3]) {
      assert.equal(r.code, 0);
      assert.match(r.stdout, /verified=true/);
    }
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 退出码与 verified 一致（本轮的 bug）
// ══════════════════════════════════════════════════

test('★★★ 退出码与 verified 严格一致（钉住本轮修的 bug）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔这个 bug 是怎么发现的〕
   * 实现之后 `run_repair_remove_package` 还返回硬编码的 126 ——
   * 于是 verified=true 但退出码 126。
   *
   * 若没这条测试，调用方会以为"清理失败了"，
   * 而实际上已经清干净 —— **误判方向相反**。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    addPackageAce(s.dir, 'S-1-15-2-1-2-3');
    const r = removeForeign(s.dir);
    const verified = r.stdout.includes('verified=true');
    assert.equal(r.code === 0, verified, '退出码 0 必须等价于 verified=true');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 拒绝
// ══════════════════════════════════════════════════

test('★★ 非目录 → 126', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const r = spawnSync(EXE, ['--repair-remove-package', join(s.tmp, 'no-such')], {
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(r.status, 126);
  } finally {
    s.cleanup();
  }
});
