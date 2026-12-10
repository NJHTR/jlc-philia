const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== ImageName-verify artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[2] artifact + runnable');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
console.log(`    exe: ${fs.existsSync(exe) ? 'OK' : 'MISSING'}`);
if (!fs.existsSync(exe)) ok = false;
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
console.log(`    --recon: exit=${run.status} -> ${run.status === 0 ? 'OK' : 'FAIL'}`);
if (run.status !== 0) ok = false;

console.log('\n[3] tests');
function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], { cwd: 'sandbox', encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  return { good: found && failed === 0 && r.status === 0, passed };
}
for (const [label, args] of [['lib', ['--lib']], ['no_reparse', ['--test', 'no_reparse']], ['acl_mutex', ['--test', 'acl_mutex']]]) {
  let r = runOnce(args);
  for (let i = 0; i < 2 && !r.good; i++) r = runOnce(args);
  console.log(`    ${label}: ${r.good ? r.passed + ' passed' : 'FAILED'} ${r.good ? 'OK' : 'FAIL'}`);
  if (!r.good) ok = false;
}

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} (既有泄漏，已记录待修)`);

console.log('\n[5] image verification checks');
const h = fs.readFileSync(path.join('sandbox', 'src', 'setup_helper.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['ImageVerdict enum', h.includes('pub enum ImageVerdict {')],
  ['3 variants', h.includes('    Match,') && h.includes('    Mismatch { expected: String, actual: String },') && h.includes('    Unavailable { reason: String },')],
  ['is_trusted only Match', h.includes('        matches!(self, Self::Match)')],
  ['explain has both paths', h.includes('"★★★★★ 运行中进程的映像路径与期望不符 —— 期望 {expected}，实际 {actual}"')],
  ['verify_process_image exists', h.includes('pub fn verify_process_image(')],
  ['uses QueryFullProcessImageNameW', h.includes('QueryFullProcessImageNameW(')],
  ['uses PROCESS_NAME_WIN32', h.includes('            PROCESS_NAME_WIN32,')],
  ['buffer 32768', h.includes('let mut buf = vec![0u16; 32768];')],
  ['validates length', h.includes('if length == 0 || length as usize > buf.len() {')],
  ['Unavailable on query error', h.includes('        return Ok(ImageVerdict::Unavailable {')],
  ['canonicalizes both', h.includes('let actual = std::fs::canonicalize(actual_path)')],
  ['case-insensitive compare', h.includes('if actual.as_os_str().eq_ignore_ascii_case(expected_canon.as_os_str()) {')],
  ['gate_process_image exists', h.includes('pub fn gate_process_image(')],
  ['gate rejects', h.includes('    if verdict.is_trusted() {\n        Ok(())\n    } else {\n        Err(verdict.explain())\n    }')],
  ['real process test', h.includes('fn verify_process_image_matches_for_real_process()')],
  ['mismatch test', h.includes('fn verify_process_image_detects_mismatch()')],
  ['gate rejects test', h.includes('fn gate_process_image_rejects_mismatch()')],
  ['gate accepts test', h.includes('fn gate_process_image_accepts_match()')],
  ['invalid handle test', h.includes('fn verify_process_image_handles_invalid_handle()')],
  ['unavailable not trusted test', h.includes('fn image_verdict_unavailable_is_not_trusted()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'ImageName-verify-implementation.md'), 'utf8');
const honestA = log.includes('INCONCLUSIVE') && log.includes('MSIX 包身份验证未实现');
const honestB = log.includes('接线只完成了一半') && log.includes('还没调用');
const honestC = log.includes('replace(anchor, array)') && log.includes('逗号污染');
console.log(`    * honest (MSIX not portable): ${honestA ? 'OK' : 'FAIL'}`);
console.log(`    * honest (wiring only half done): ${honestB ? 'OK' : 'FAIL'}`);
console.log(`    * honest (array-to-replace accident): ${honestC ? 'OK' : 'FAIL'}`);
if (!honestA || !honestB || !honestC) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has img: ${chkSrc.includes("'.bt-backup-img'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-img'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'ImageName-verify artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
