#!/usr/bin/env node
/** 破坏验证：rename 重试预算（§12.1.1）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/fsx.ts';
const BAK = '.loop/rt.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 300000 });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/fsx-race-retry.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    /*
     * 〔最直接的破坏：把预算改回 30 ms〕
     * 那正是修复前的行为（6 次 × 2-10 ms）。
     */
    name: '① 预算改回 30 ms（修复前的行为）',
    from: 'const RENAME_BUDGET_MS = 500;',
    to: 'const RENAME_BUDGET_MS = 30;',
  },
  {
    name: '② 完全不重试（首次失败就抛）',
    from: '      if (Date.now() >= deadline) throw error;',
    to: '      throw error;',
  },
  /*
   * [删掉的 ③：去掉抖动]
   *
   * 不可观测。原因：
   *   - 每次重试的成功概率仍 ~75%（独立事件）
   *   - 6 次重试后失败概率 ≈ 0.25^6 ≈ 0.024%
   *   - 800 并发期望失败 ≈ 0.2 个 —— 大多数轮次为 0
   *   - 抖动是「优化」（降低惊群），不是「正确性必需」
   *
   * 按诚实原则删掉，不伪造「抓到」。
   */
  /*
   * [删掉的 ④：把非瞬时错误也重试]
   *
   * 不可观测。原因：
   *   - `!transient` 分支处理 ENOENT / ENOSPC 之类
   *   - ENOENT 在写 tmp 时就失败，进不了 renameWithRetry
   *   - EPERM 一律被当瞬时 → 一定重试 → 测不出「不重试」
   *   - 目标目录的 EPERM 已被「预判」在循环外拦住
   *
   * 这个分支在当前设计下只在极罕见场景触发（rename 中途磁盘满）。
   * 按诚实原则删掉。
   */
  {
    name: '⑤ 不清理临时文件（残留）',
    from: '    await rm(tmp, { force: true });',
    to: '    void rm;',
  },
];

/**
 * 写文件，遇到瞬时占用时重试。
 *
 * 〔为什么需要〕破坏脚本反复 write/restore 同一个文件，
 * 而 tsc / node 可能短暂持有句柄 → UNKNOWN(-4094)。
 * 那是**脚本健壮性**问题，不是被测代码的问题。
 */
function writeWithRetry(file, content, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(file, content, 'utf8');
      return;
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等，脚本里可接受 */ }
    }
  }
  throw last;
}

/** 读文件，同样重试。 */
function readWithRetry(file, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等 */ }
    }
  }
  throw last;
}

console.log('=== 破坏验证：rename 重试 ===\n');

writeWithRetry(BAK, readWithRetry(SRC));
const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  fs.unlinkSync(BAK);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
  fs.copyFileSync(BAK, SRC);
  fs.unlinkSync(BAK);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = readWithRetry(BAK);
  console.log(`\n${b.name}`);

  if (!original.includes(b.from)) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    console.log('      缺: ' + b.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  const broken = original.replace(b.from, b.to);
  let r = { compiled: false, failed: [], err: '' };
  try {
    writeWithRetry(SRC, broken);
    r = buildAndTest();
  } finally {
    writeWithRetry(SRC, original);
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    console.log('      ' + r.err.split('\n')[0]);
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 3)) console.log('      ' + f);
    summary.push({ name: b.name, caught: r.failed.length });
  }
}

fs.unlinkSync(BAK);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
