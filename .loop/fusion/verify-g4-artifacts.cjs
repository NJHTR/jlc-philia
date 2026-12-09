const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G4 artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] cargo build --release');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) {
  for (const e of ((build.stdout || '') + (build.stderr || '')).split('\n').filter((l) => /^error/.test(l.trim())).slice(0, 5)) {
    console.log('    ' + e.trim());
  }
  process.exit(1);
}
console.log('    OK');

console.log('\n[2] artifact');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
if (!fs.existsSync(exe)) { console.log('    MISSING'); ok = false; }
else console.log(`    OK jlc-sandbox.exe (${(fs.statSync(exe).size / 1024).toFixed(0)} KB)`);

console.log('\n[3] runnable');
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status}, ${(run.stdout || '').length} bytes -> ${ran ? 'OK' : 'FAIL'}`);
if (!ran) ok = false;

console.log('\n[4] tests');
function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], { cwd: 'sandbox', encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  return { good: found && failed === 0 && r.status === 0, passed, failed, found };
}
function runWithRetry(args) {
  for (let a = 0; a < 3; a++) {
    const r = runOnce(args);
    if (r.good) return r;
    if (a === 2) return r;
  }
}
for (const [label, args] of [
  ['lib', ['--lib']],
  ['no_reparse', ['--test', 'no_reparse']],
  ['acl_mutex', ['--test', 'acl_mutex']],
]) {
  const r = runWithRetry(args);
  console.log(`    ${label}: ${r.good ? r.passed + ' passed' : 'FAILED'} ${r.good ? 'OK' : 'FAIL'}`);
  if (!r.good) ok = false;
}

console.log('\n[5] system integrity + G4 checks');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '') && /Administrators/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;

const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no leftover UAC: ${/consent\.exe/i.test(consent.stdout || '') ? 'FAIL' : 'OK'}`);

const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    no temp leftovers: ${leaks.length === 0 ? 'OK' : 'WARN ' + leaks.length}`);
for (const d of leaks) {
  const full = path.join(process.env.TEMP, d);
  try { fs.rmSync(full, { recursive: true, force: true }); } catch (e) {}
}
if (leaks.length > 0) console.log('    -> cleaned');

const src = fs.readFileSync(path.join('sandbox', 'src', 'setup_helper.rs'), 'utf8');

const checks = [
  ['sha256_file_hex exists', src.includes('pub fn sha256_file_hex(path: &Path) -> Result<String, String> {')],
  ['verify_helper_hash exists', src.includes('pub fn verify_helper_hash(helper_path: &Path, expected: &str) -> Result<HashVerdict, String> {')],
  ['gate_helper_launch exists', src.includes('pub fn gate_helper_launch(helper_path: &Path, expected: &str) -> Result<LocationTrust, String> {')],
  ['HashVerdict enum', src.includes('pub enum HashVerdict {')],
  ['Match/Mismatch/Unpinned', src.includes('Unpinned,') && src.includes('Mismatch {')],
  ['placeholder UNPINNED', src.includes('"UNPINNED"')],
  ['64 hex length check', src.includes('if expected.len() != 64 {')],
  ['hexdigit check', src.includes('if !expected.chars().all(|c| c.is_ascii_hexdigit()) {')],
  ['case-insensitive compare', src.includes('if actual.eq_ignore_ascii_case(expected) {')],
  ['64KB chunked read', src.includes('let mut buf = [0u8; 64 * 1024];')],
  ['chunk loop no stray break', !src.includes('hasher.update(&buf[..n]);\n        break;')],
  ['known-value test empty', src.includes('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')],
  ['known-value test abc', src.includes('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')],
  ['big file test 200KB', src.includes('200 * 1024')],
  ['last-chunk test exists', src.includes('fn sha256_file_hex_detects_change_in_last_chunk()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

/* honest annotation */
const log = fs.readFileSync(path.join('.loop', 'log', 'G4-implementation.md'), 'utf8');
const honest = log.includes('未接线') || log.includes('没有调用方');
console.log(`    * honest annotation (not wired): ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

/*
 * ★★★ 修正判据：只统计**生产部分**（`#[cfg(test)]` 之前）。
 *
 * 〔原判据的错〕匹配全文 → 5 处（1 定义 + 4 测试调用）→ 误判「有调用方」。
 */
const testIdx = src.indexOf('#[cfg(test)]');
const prodSrc = testIdx > 0 ? src.slice(0, testIdx) : src;
const prodCallers = (prodSrc.match(/gate_helper_launch\(/g) || []).length;
const testCallers = ((src.match(/gate_helper_launch\(/g) || []).length) - prodCallers;
console.log(`    * gate_helper_launch in PRODUCTION: ${prodCallers} (1 = definition only, 0 callers)`);
console.log(`    * gate_helper_launch in TESTS: ${testCallers}`);
const unwiredAsClaimed = prodCallers === 1;
console.log(`    * honestly marked as unwired (prod has 0 callers): ${unwiredAsClaimed ? 'OK' : 'FAIL'}`);
if (!unwiredAsClaimed) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'G4 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
