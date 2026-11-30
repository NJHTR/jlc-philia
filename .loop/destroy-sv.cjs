#!/usr/bin/env node
/**
 * 破坏验证：强验证是否真的更强（§17 第 47 步）。
 *
 * ══════════════════════════════════════════════════
 * 这个脚本证明的不是"破坏被抓到"，而是**强验证 > 中强度**
 * ══════════════════════════════════════════════════
 *
 * 构造一个"中强度会说 OK、强验证说 NO"的场景：
 *   · 破坏：把 grant 里的 SID 换成一个**别人**的
 *   · SetNamedSecurityInfoW 仍成功（completed=true）
 *   · 重新读取也成功（中强度 verified=true）
 *   · 但 ACE 授给了别人 → 强验证 verified=false
 *
 * **若用中强度实现，这条破坏抓不到；用强验证能抓到。**
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = 'sandbox/src/acl_repair.rs';
const BAK = '.loop/sv.bak';

function sh(cmd, args, cwd) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 600000, cwd });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function writeWithRetry(file, content, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(file, content, 'utf8');
      return;
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等 */ }
    }
  }
  throw last;
}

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

function build() {
  const b = sh('cargo', ['build', '--release', '--bin', 'jlc-sandbox'], 'sandbox');
  if (b.code !== 0) return { ok: false, err: b.out.slice(0, 300) };
  return { ok: true, err: '' };
}

/** 跑一次 repair，返回 verified。 */
function tryRepair() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sva-'));
  const target = path.join(tmp, 'dir');
  fs.mkdirSync(target);
  const exe = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
  const r = spawnSync(exe, ['--repair-grant', target], { encoding: 'utf8', timeout: 60000 });
  fs.rmSync(tmp, { recursive: true, force: true });
  return {
    verified: (r.stdout || '').includes('verified=true'),
    completed: (r.stdout || '').includes('completed=true'),
    code: r.status,
  };
}

console.log('=== 强验证是否真的更强 ===\n');

const original = readWithRetry(SRC);
writeWithRetry(BAK, original);

/* ── 基线 ── */
{
  const b = build();
  if (!b.ok) { console.log('基线编译失败:', b.err); process.exit(1); }
  const r = tryRepair();
  console.log('[基线] completed=%s verified=%s code=%s', r.completed, r.verified, r.code);
  if (!r.verified) { console.log('基线就失败了，无法继续'); process.exit(1); }
}

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) { console.log('  ✓ ' + name); pass += 1; }
  else { console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); fail += 1; }
};

/* ── 破坏：用错 SID ── */
const breakFrom = 'let sid = match current_user_sid() {';
const breakTo = [
  '/* 破坏：用一个"别人"的 SID（Everyone S-1-1-0 的固定字节） */',
  '    let sid = vec![0x01u8, 0x01, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];',
  '    let _unused_sid = match current_user_sid() {',
].join('\n');

if (!original.includes(breakFrom)) {
  console.log('\n✗ 破坏锚点不匹配');
  console.log('  缺: ' + breakFrom);
  writeWithRetry(SRC, original);
  fs.unlinkSync(BAK);
  process.exit(1);
}

console.log('\n[破坏] 把 grant 用的 SID 换成 Everyone（S-1-1-0）');
let broken = original.replace(breakFrom, breakTo);
/* 补上原来的 match 的收尾（让它类型正确） */
broken = broken.replace(
  '    let _unused_sid = match current_user_sid() {\n        Some(s) => s,\n        None => {',
  '    let _unused_sid = match current_user_sid() {\n        Some(s) => s,\n        None => {',
);

writeWithRetry(SRC, broken);
let result = { verified: false, completed: false, code: null };
try {
  const b = build();
  if (!b.ok) {
    console.log('  ✗ 破坏后编译失败——破坏无效');
    console.log('    ' + b.err.split('\n').slice(0, 3).join(' | '));
    fail += 1;
    writeWithRetry(SRC, original);
    fs.unlinkSync(BAK);
    process.exit(1);
  }
  result = tryRepair();
  console.log('  破坏后: completed=%s verified=%s code=%s', result.completed, result.verified, result.code);
} finally {
  writeWithRetry(SRC, original);
}

/*
 * 〔关键断言〕
 * completed 仍应是 true（API 成功了）——
 * 但 verified 必须是 false（ACE 授给了别人）。
 */
check('破坏后 completed 仍为 true（API 成功但授错人）', result.completed === true);
check(
  '★ 破坏后 verified 为 false（强验证抓到了授错人）',
  result.verified === false,
  `verified=${String(result.verified)}`,
);
check('破坏后退出码非 0', result.code !== 0, `code=${String(result.code)}`);

/* ── 还原 ── */
{
  const b = build();
  if (!b.ok) { console.log('还原编译失败:', b.err); fail += 1; }
  const r = tryRepair();
  console.log('\n[还原] completed=%s verified=%s code=%s', r.completed, r.verified, r.code);
  check('还原后 verified 恢复 true', r.verified === true);
  check('还原后退出码 0', r.code === 0);
}

fs.unlinkSync(BAK);

console.log('\n================ 汇总 ================');
console.log(`  通过 ${pass} / 失败 ${fail}`);
console.log('\n〔这个破坏证明什么〕');
console.log('  · 若 verified 是中等强度（after.is_some()），破坏后仍会 true → 抓不到');
console.log('  · 强验证遍历 ACE 比对 trustee，破坏后是 false → 抓到了');
console.log('  **这正是"强验证 > 中强度"的直接证据。**');

process.exit(fail === 0 ? 0 : 1);
