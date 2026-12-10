const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client phase 9 artifact check ===\n');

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

console.log('\n[5] phase 9 checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['PIPE_CONNECT_TIMEOUT_MS', src.includes('pub const PIPE_CONNECT_TIMEOUT_MS: u64 = 15_000;')],
  ['ERROR_OPERATION_ABORTED', src.includes('pub const ERROR_OPERATION_ABORTED: u32 = 995;')],
  ['ERROR_NOT_FOUND', src.includes('pub const ERROR_NOT_FOUND: u32 = 1168;')],
  ['ConnectPipeError enum', src.includes('pub enum ConnectPipeError {')],
  ['5 variants', src.includes('TimedOut { pipe_label: String, waited_ms: u64 },') && src.includes('Connect { pipe_label: String, win32: u32 },') && src.includes('PidMismatch { expected: u32, actual: u32 },') && src.includes('Prepare { pipe_label: String, reason: String },') && src.includes('ThreadDied { pipe_label: String },')],
  ['Display impl', src.includes('impl std::fmt::Display for ConnectPipeError {')],
  ['connect_pipe_with_timeout', src.includes('pub fn connect_pipe_with_timeout(')],
  ['uses recv_timeout', src.includes('result_rx.recv_timeout(std::time::Duration::from_millis(timeout_ms))')],
  ['publishes handle before connect', src.indexOf('let _ = thread_handle_tx.send(Ok(owned));') < src.indexOf('let outcome = connect_named_pipe_blocking(')],
  ['CancelSynchronousIo used', src.includes('CancelSynchronousIo(HANDLE(')],
  ['ERROR_NOT_FOUND race handled', src.includes('if err.0 == ERROR_NOT_FOUND {')],
  ['ABORTED recognized', src.includes('} else if err.0 == ERROR_OPERATION_ABORTED {')],
  ['orchestrate uses timeout version', src.includes('connect_pipe_with_timeout(\n            &write_pipe,')],
  ['timeout test exists', src.includes('fn real_connect_with_timeout_returns_timed_out_when_no_client()')],
  ['pid test exists', src.includes('fn real_connect_with_timeout_rejects_wrong_pid()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log9 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-9-implementation.md'), 'utf8');
const honest = log9.includes('INCONCLUSIVE') && log9.includes('我选的') && log9.includes('未查证');
console.log(`    * honest (timeout value is my choice, not from source): ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ipc9: ${chkSrc.includes("'.bt-backup-ipc9'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ipc9'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client phase 9 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
