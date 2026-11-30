/**
 * ACL 修复的端到端测试（§17 第 46 步）。
 *
 * ★★★ 本轮有三条实测推翻了我的假设：
 *   ① 「未提权」≠「不能改 DACL」—— 预先检查会拒绝掉本来能做的修复
 *   ② `verified = ACE 数增加` 是错的 —— 幂等时数不变但仍算成功
 *   ③ EpERM 歧义（第 42 轮的经验）在这里也适用：分 ACCESS_DENIED 与其它
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const EXE = resolve('sandbox/target/release/jlc-sandbox.exe');
const hasExe = existsSync(EXE);
const TEST_TIMEOUT = 60_000;

function setup() {
  const tmp = mkdtempSync(join(tmpdir(), 'rp-'));
  const dir = join(tmp, 'target-dir');
  mkdirSync(dir, { recursive: true });
  return { tmp, dir, cleanup: () => rmSync(tmp, { recursive: true, force: true }) };
}

function runRepair(target: string) {
  const r = spawnSync(EXE, ['--repair-grant', target], { encoding: 'utf8', timeout: 50_000 });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ══════════════════════════════════════════════════
// ★★★ 正常路径：真的改成功
// ══════════════════════════════════════════════════

test('★★★ --repair-grant 成功：verified=true 且退出码 0', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const r = runRepair(s.dir);
    /*
     * 〔注意：本会话是未提权用户，但普通用户对自己拥有的目录可以改 DACL〕
     * 这正是第 46 步推翻的第一个假设。
     */
    assert.match(r.stdout, /completed=true/);
    assert.match(r.stdout, /verified=true/);
    assert.equal(r.code, 0, `verified 应返回 0，stderr=${r.stderr.slice(0, 200)}`);
  } finally {
    s.cleanup();
  }
});

test('★★★ 修复后 ACE 数真的增加', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const r = runRepair(s.dir);
    const m = /ace-count=(\d+)->(\d+)/.exec(r.stdout);
    assert.notEqual(m, null, '应打印 ACE 数变化');
    if (m !== null) {
      const before = Number(m[1]);
      const after = Number(m[2]);
      assert.ok(after > before, `ACE 数应增加：${String(before)} → ${String(after)}`);
    }
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 幂等性（推翻 `verified = a > b` 的那个实测）
// ══════════════════════════════════════════════════

test('★★★ 重复修复是幂等的：每次都 verified=true', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔这条测试为什么存在〕
   * 第一版判据是 `verified = ACE 数增加`。
   * 第二次运行时 ACE 数不变（幂等合并）→ verified=false → 退出码 125
   * —— **把"不需要改"误判成"没修好"**。
   *
   * 修法：verified 改为"重新读取成功"（详见 acl_repair.rs 的注释）。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const r1 = runRepair(s.dir);
    assert.equal(r1.code, 0);

    const r2 = runRepair(s.dir);
    assert.equal(r2.code, 0, '第二次也应成功（幂等）');
    assert.match(r2.stdout, /verified=true/);

    const m2 = /ace-count=(\d+)->(\d+)/.exec(r2.stdout);
    if (m2 !== null) {
      assert.equal(m2[1], m2[2], '第二次 ACE 数不该变');
    }
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 拒绝的情形（都要 126）
// ══════════════════════════════════════════════════

test('★★★ 非目录 → 拒绝（126）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const f = join(s.tmp, 'a-file.txt');
    writeFileSync(f, 'x');
    const r = runRepair(f);
    assert.equal(r.code, 126);
    assert.match(r.stderr, /REPAIR_REFUSED/);
  } finally {
    s.cleanup();
  }
});

test('★★★ 路径不存在 → 拒绝（126）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const s = setup();
  try {
    const r = runRepair(join(s.tmp, 'no-such-dir'));
    assert.equal(r.code, 126);
    assert.match(r.stderr, /REPAIR_REFUSED/);
  } finally {
    s.cleanup();
  }
});

test('★★ 缺参数 → 125（不是 126）', { timeout: TEST_TIMEOUT }, () => {
  if (!hasExe) return;
  const r = spawnSync(EXE, ['--repair-grant'], { encoding: 'utf8', timeout: 30_000 });
  /*
   * 〔为什么是 125 而不是 126〕
   * 缺参数是**用法错误**，不是"沙箱拒绝执行"。
   * 归到 126 会让人以为是权限问题。
   */
  assert.equal(r.status, 125);
  assert.match(r.stderr, /后面要跟/);
});

// ══════════════════════════════════════════════════
// ★★ 未实现的 remove-foreign-package 明确拒绝
// ══════════════════════════════════════════════════

test('★★★ remove-foreign-package 已实现：无外来 ACE 时返回成功', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 〔历史〕
   * 第 46 步时这条断言"返回 126 + 未实现" —— 那时它确实是"只拒绝不做"。
   * 第 48 步实现了它 → 现在应该真的清理，且退出码 0。
   *
   * 〔为什么"本来就没有"也算成功〕
   * 幂等语义：目标状态是"没有外来包 ACE"。
   * 本来就没有 = 已满足 = verified=true。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const r = spawnSync(EXE, ['--repair-remove-package', s.dir], {
      encoding: 'utf8',
      timeout: 50_000,
    });
    assert.equal(r.status, 0, `应成功，stderr=${r.stderr.slice(0, 150)}`);
    assert.match(r.stdout, /verified=true/);
  } finally {
    s.cleanup();
  }
});

// ══════════════════════════════════════════════════
// ★★★ 退出码约定：只有 verified 才 0
// ══════════════════════════════════════════════════

test('★★★ 退出码与 verified 严格一致', { timeout: TEST_TIMEOUT }, () => {
  /*
   * 设计 §9.4："信任 verification，不信 completed"。
   * 若 completed=true 但 verified=false 返回 0，
   * 调用方会以为修好了 —— 然后在别处神秘失败。
   */
  if (!hasExe) return;
  const s = setup();
  try {
    const r = runRepair(s.dir);
    const verified = r.stdout.includes('verified=true');
    assert.equal(r.code === 0, verified, '退出码 0 必须等价于 verified=true');
  } finally {
    s.cleanup();
  }
});
