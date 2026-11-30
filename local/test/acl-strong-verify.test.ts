/**
 * 强验证（§17 第 47 步）。
 *
 * ★★★ 这一轮有一个**重要的自我纠错**：
 *   我先用 `icacls` 的输出判断"当前用户 SID 不在 ACE 里"，
 *   得出"强验证有 bug"的结论。
 *
 *   **那是错的。** 真正的证据是 `probe_dacl_dump` 逐条 dump：
 *     [56] mask=0x001F01FF full=true **mine=true** S-1-5-21-...-1001
 *   → 当前用户的 ACE **确实存在**。
 *
 *   `icacls` 对能解析出名字的 SID 显示**名字**（如 NJHTR），
 *   我的正则只匹配 `S-1-...` 形式，漏掉了那条。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const hasExe = existsSync(EXE);
const TEST_TIMEOUT = 60_000;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'sv-'));
  const dir = join(tmp, 'dir');
  mkdirSync(dir, { recursive: true });
  return { tmp, dir, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

function check(target: string) {
  const r = spawnSync(EXE, ['--check-full-access', target], { encoding: 'utf8', timeout: 50_000 });
  return { has: (r.stdout ?? '').includes('has-full-access=true'), code: r.status, stdout: r.stdout ?? '' };
}

function repair(target: string) {
  const r = spawnSync(EXE, ['--repair-grant', target], { encoding: 'utf8', timeout: 50_000 });
  return { verified: (r.stdout ?? '').includes('verified=true'), code: r.status };
}

// ══════════════════════════════════════════════════
// ★★★ 强验证能返回 true（且真的在读 ACE）
// ══════════════════════════════════════════════════

test('★★★ --check-full-access 修复后返回 true', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    repair(s.dir);
    const r = check(s.dir);
    assert.equal(r.has, true);
    assert.equal(r.code, 0);
  } finally {
    s.cleanup();
  }
});

test('★★★ 幂等后仍 true（强验证检查"ACE 存在"，不是"数量增加"）', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔与第 46 步的对比〕
   * 第 46 步的判据是 `ACE 数增加`（中强度）→ 幂等时 false。
   * 第 47 步的判据是「ACE 现在存在」（强验证）→ 幂等时**仍 true**。
   *
   * 这比 `a > b` 更符合语义：**"不需要改"就是成功**。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    repair(s.dir);
    repair(s.dir);
    const r = check(s.dir);
    assert.equal(r.has, true, '幂等后仍应有完全控制');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 强验证与修复的一致性
// ══════════════════════════════════════════════════

test('★★★ 修复的 verified 与 --check-full-access 结论一致', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么要这条〕
   * 两者都应基于**同一个强验证函数**。
   * 若不一致，说明其中一个用了别的判据 —— 那会让人不信任结果。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const rep = repair(s.dir);
    const chk = check(s.dir);
    assert.equal(rep.verified, chk.has, 'repair.verified 应等于 check.has');
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★ 边界
// ══════════════════════════════════════════════════

test('★★ --check-full-access 对非目录返回 126', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const r = spawnSync(EXE, ['--check-full-access', join(s.tmp, 'no-such')], {
      encoding: 'utf8',
      timeout: 50_000,
    });
    assert.equal(r.status, 126);
  } finally {
    s.cleanup();
  }
});

test('★★ --check-full-access 缺参数返回 125', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const r = spawnSync(EXE, ['--check-full-access'], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 125);
  assert.match(r.stderr, /后面要跟/);
});

// ══════════════════════════════════════════════════
// ★★ 逐条 dump 探针（诊断工具，保留在仓库）
// ══════════════════════════════════════════════════

test('★★ probe_dacl_dump 能逐条列出 ACE 并标记 mine', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔为什么这条测试有价值〕
   * 它把那轮"自我纠错"的工具留在仓库里。
   * 将来若怀疑强验证读错了 SID，跑这个探针就能直接看到。
   */
  const dumpExe = resolve('sandbox/target/release/probe_dacl_dump.exe');
  if (!existsSync(dumpExe)) return;

  const s = setup();
  try {
    const r = spawnSync(dumpExe, [s.dir], { encoding: 'utf8', timeout: 50_000 });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /AceCount = \d+/);
    assert.match(r.stdout, /mine=(true|false)/);
    assert.match(r.stdout, /匹配当前用户 SID 的 ACE 数: \d+/);
  } finally {
    s.cleanup();
  }
});

test('★★★ dump 证明当前用户在自己的目录里确实有 ACE', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔这条钉住那个自我纠错的结论〕
   * 新建目录（继承父目录 ACE）里，当前用户的 ACE **应该存在**。
   * 若这条挂了，说明环境变了 —— 那时强验证返回 true 才是可疑的。
   */
  const dumpExe = resolve('sandbox/target/release/probe_dacl_dump.exe');
  if (!existsSync(dumpExe)) return;

  const s = setup();
  try {
    const r = spawnSync(dumpExe, [s.dir], { encoding: 'utf8', timeout: 50_000 });
    const m = /匹配当前用户 SID 的 ACE 数: (\d+)/.exec(r.stdout ?? '');
    assert.notEqual(m, null, '应打印匹配数');
    if (m !== null) {
      assert.ok(Number(m[1]) > 0, `当前用户应有至少一条 ACE（实际 ${m[1]}）`);
    }
  } finally {
    s.cleanup();
  }
});
