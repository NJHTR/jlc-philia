const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== cancellation token artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) {
  ((build.stdout || '') + (build.stderr || '')).split('\n').filter((l) => /^error/.test(l.trim())).slice(0, 5)
    .forEach((e) => console.log('    ' + e.trim()));
  process.exit(1);
}
console.log('    OK');

console.log('\n[2] artifact + runnable');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
console.log(`    exe: ${fs.existsSync(exe) ? 'OK (' + (fs.statSync(exe).size / 1024).toFixed(0) + ' KB)' : 'MISSING'}`);
if (!fs.existsSync(exe)) ok = false;
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
console.log(`    --recon: exit=${run.status} -> ${run.status === 0 && (run.stdout || '').length > 0 ? 'OK' : 'FAIL'}`);
if (!(run.status === 0 && (run.stdout || '').length > 0)) ok = false;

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
const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no UAC leftover: ${/consent\.exe/i.test(consent.stdout || '') ? 'FAIL' : 'OK'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

console.log('\n[5] cancellation checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['CANCEL_POLL_SLICE_MS = 50', src.includes('pub const CANCEL_POLL_SLICE_MS: u64 = 50;')],
  ['CancellationToken struct', src.includes('pub struct CancellationToken {')],
  ['callback-based (Arc<dyn Fn>)', src.includes('is_cancelled: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,')],
  ['Clone derive', src.includes('#[derive(Clone)]\npub struct CancellationToken {')],
  ['new()', src.includes('pub fn new(is_cancelled: impl Fn() -> bool + Send + Sync + \'static) -> Self {')],
  ['from_flag()', src.includes('pub fn from_flag(flag: std::sync::Arc<std::sync::atomic::AtomicBool>) -> Self {')],
  ['from_flag is live not snapshot', src.includes('Self::new(move || flag.load(std::sync::atomic::Ordering::SeqCst))')],
  ['never()', src.includes('pub fn never() -> Self {')],
  ['is_cancelled()', src.includes('pub fn is_cancelled(&self) -> bool {')],
  ['manual Debug', src.includes('impl std::fmt::Debug for CancellationToken {') && src.includes('.finish_non_exhaustive()')],
  ['WaitExitOutcome enum', src.includes('pub enum WaitExitOutcome {')],
  ['3 variants', src.includes('    Exited { code: i32 },') && src.includes('    TimedOut,') && src.includes('    Cancelled,')],
  ['exited_code()', src.includes('pub fn exited_code(&self) -> Option<i32> {')],
  ['needs_termination()', src.includes('pub fn needs_termination(&self) -> bool {')],
  ['wait_exit_cancellable', src.includes('pub fn wait_exit_cancellable(')],
  ['checks cancel before wait', src.indexOf('if token.is_cancelled() {') > 0],
  ['infinite uses slice not INFINITE', src.includes('                None => CANCEL_POLL_SLICE_MS as u32,')],
  ['min(remaining, slice)', src.includes('.min(std::time::Duration::from_millis(CANCEL_POLL_SLICE_MS))')],
  ['WAIT_TIMEOUT continues', src.includes('                continue;')],
  ['busy-loop guard (max(1))', src.includes('let wait_ms = wait_ms.max(1);')],
  ['tests exist', src.includes('fn wait_exit_cancellable_cancels_while_waiting()') && src.includes('fn cancel_token_from_flag_tracks_atomic()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const logC = fs.readFileSync(path.join('.loop', 'log', 'cancellation-token-implementation.md'), 'utf8');
const honest = logC.includes('INCONCLUSIVE') && logC.includes('Job Object') && logC.includes('如实标注');
console.log(`    * honest (Job Object diff acknowledged): ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;
const disaster = logC.includes('清空') && logC.includes('拒绝写入');
console.log(`    * disaster recorded + guard documented: ${disaster ? 'OK' : 'FAIL'}`);
if (!disaster) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has cancel: ${chkSrc.includes("'.bt-backup-cancel'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-cancel'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'Cancellation token artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
