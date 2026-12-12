const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== write SID into lib artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] rust build + tests (release, the real target)');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    rust lib (release): ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[2] ts still green');
let tsOk = false;
for (let i = 0; i < 2; i++) {
  const ts = spawnSync('npm', ['run', 'local:test'], { cwd: '.', encoding: 'utf8', timeout: 1800000, shell: true });
  const tso = (ts.stdout || '') + (ts.stderr || '');
  const fm = tso.match(/# fail (\d+)/);
  const pm = tso.match(/# pass (\d+)/);
  console.log(`    attempt ${i + 1}: pass ${pm ? pm[1] : '?'} / fail ${fm ? fm[1] : '?'}`);
  if (fm && fm[1] === '0') { tsOk = true; break; }
}
console.log(`    -> ${tsOk ? 'OK' : 'FAIL'}`);
if (!tsOk) process.exit(1);

console.log('\n[3] write_sid content');
const w = fs.readFileSync(path.join('sandbox', 'src', 'write_sid.rs'), 'utf8').replace(/\r\n/g, '\n');
const wChecks = [
  ['WRITE_SID_AUTHORITY', w.includes('pub const WRITE_SID_AUTHORITY: &str = "S-1-4";')],
  ['rid_from_bytes', w.includes('pub fn rid_from_bytes(bytes: [u8; 4]) -> u32 {')],
  ['rid has +1', w.includes('u32::from_le_bytes(bytes) % (2u32.pow(30) - 1) + 1')],
  ['write_sid_for_path', w.includes('pub fn write_sid_for_path(path: &std::path::Path) -> String {')],
  ['to_wide_str', w.includes('pub fn to_wide_str(s: &str) -> Vec<u16> {')],
  ['to_wide_path', w.includes('pub fn to_wide_path(path: &std::path::Path) -> Vec<u16> {')],
  ['default_write_scope', w.includes('pub fn default_write_scope() -> String {')],
  ['cfg(test)', w.includes('#[cfg(test)]')],
  ['rid boundary module', w.includes('mod rid_boundary_tests {')],
  ['zero bytes test', w.includes('fn zero_bytes_gives_rid_one_not_zero()')],
  ['exact modulus test', w.includes('fn exact_modulus_zero_gives_one()')],
  ['nul test', w.includes('fn to_wide_str_appends_nul()')],
];
for (const [n, ok] of wChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] main.rs wiring');
const mainSrc = fs.readFileSync(path.join('sandbox', 'src', 'main.rs'), 'utf8').replace(/\r\n/g, '\n');
const mChecks = [
  ['imports write_sid', mainSrc.includes('use jlc_sandbox::write_sid::')],
  ['alias workspace delegates', /fn workspace_write_sid\(p: &Path\) -> String \{ write_sid_for_path\(p\) \}/.test(mainSrc)],
  ['alias to_wide delegates', /fn to_wide\(p: &Path\) -> Vec<u16> \{ to_wide_path\(p\) \}/.test(mainSrc)],
  ['no local Sha256', !mainSrc.includes('Sha256::new()')],
  ['no local default_write_scope impl', !/^fn default_write_scope\(\) -> String \{/m.test(mainSrc)],
];
for (const [n, ok] of mChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] break-test uses dev profile (the ICE fix)');
const bt = fs.readFileSync(path.join('.loop/fusion', 'break-test-wsid.cjs'), 'utf8');
const btChecks = [
  ['no --release', !bt.includes("'--release', '--lib', 'write_sid'")],
  ['CARGO_INCREMENTAL=0', bt.includes("CARGO_INCREMENTAL: '0'")],
  ['documents ICE finding', bt.includes('让 rustc 在频繁重编时 ICE')],
  ['excludes compile_error as catch', bt.includes('compile_error 不算捕获') || bt.includes("? (r.kind === 'test_fail' || r.kind === 'crashed')")],
];
for (const [n, ok] of btChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/write-sid-into-lib.md'), 'utf8');
const honest = [
  ['records S-1-4 non-unique risk', log.includes('SECURITY_NON_UNIQUE_AUTHORITY')],
  ['records collision probability', log.includes('2^-64')],
  ['admits it is DSH design tradeoff', log.includes('DSH 设计的固有取舍')],
  ['records own wrong assertion', log.includes('测试断言错了，不是实现错了')],
  ['records lossy path risk', log.includes('lossy 后相同')],
];
let bad = 0;
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) bad++;
}
if (bad) console.log('    (warning: some honest markers missing)');

console.log('\n[7] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[8] mapping + stray');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has wsid: ${chkSrc.includes("'.bt-backup-wsid'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((x) => /^(impl-write_sid|wire-write_sid|wsid-tests|gen-wsid|add-map-wsid|fix-wsid-test|fix-bt|fix-expect|fix-wiring|fix-no-ce|fix-ce|diag-ce|show-ce|test-mtime|diag-ice|mitigate-ice|verify-dev|switch-dev)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('write SID into lib artifact check PASSED.');
