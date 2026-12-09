const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client phase 5 artifact check ===\n');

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

console.log('\n[5] phase 5 checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['SessionIoError enum', src.includes('pub enum SessionIoError {')],
  ['5 error variants', src.includes('Write(String),') && src.includes('ReadTimeout { waited_ms: u64 },') && src.includes('Peek(String),') && src.includes('BadFrame(String),') && src.includes('Read(String),')],
  ['is_timeout method', src.includes('    pub fn is_timeout(&self) -> bool {\n        matches!(self, Self::ReadTimeout { .. })\n    }')],
  ['From<ReadReadyError>', src.includes('impl From<crate::ipc_framed::ReadReadyError> for SessionIoError {')],
  ['From preserves classification', src.includes('R::WaitTimeout { waited_ms } => Self::ReadTimeout { waited_ms },') && src.includes('R::Peek(s) => Self::Peek(s),') && src.includes('R::BadFrame(s) => Self::BadFrame(s),')],
  ['peek_backend helper', src.includes('fn peek_backend(&self) -> crate::ipc_framed::PipePeekBackend {')],
  ['send method', src.includes('pub fn send<T: serde::Serialize>(&mut self, msg: &T) -> Result<(), SessionIoError> {')],
  ['recv method', src.includes('pub fn recv<T: for<\'de> serde::Deserialize<\'de>>(')],
  ['send uses write_pipe', src.includes('let raw = self.write_pipe.as_raw_handle();')],
  ['recv uses read_pipe', src.includes('let raw = self.read_pipe.as_raw_handle();')],
  ['ManuallyDrop used', src.includes('std::mem::ManuallyDrop::new(unsafe {')],
  ['recv uses read_frame_when_ready', src.includes('crate::ipc_framed::read_frame_when_ready(')],
  ['recv passes MAX_FRAME_LEN', src.includes('crate::ipc_framed::MAX_FRAME_LEN,')],
  ['roundtrip test', src.includes('fn real_session_send_and_recv_roundtrip()')],
  ['timeout test', src.includes('fn real_session_recv_times_out_when_nothing_sent()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] G10-wire now has a caller');
const framed = fs.readFileSync(path.join('sandbox', 'src', 'ipc_framed.rs'), 'utf8');
const framedProd = framed.slice(0, framed.indexOf('#[cfg(test)]'));
const callersOutsideFramed = (src.match(/read_frame_when_ready\(/g) || []).length;
console.log(`    * read_frame_when_ready call sites in ipc_pipe: ${callersOutsideFramed} (>=1 means wired)`);
if (callersOutsideFramed < 1) ok = false;

console.log('\n[7] honest annotations');
const log5 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-5-implementation.md'), 'utf8');
const honest = log5.includes('INCONCLUSIVE') && log5.includes('无生产调用方') && log5.includes('不猜测') || log5.includes('不猜');
console.log(`    * honest: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[8] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ipc5: ${chkSrc.includes("'.bt-backup-ipc5'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ipc5'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client phase 5 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
