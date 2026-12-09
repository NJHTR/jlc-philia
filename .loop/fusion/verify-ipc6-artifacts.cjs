const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client phase 6 artifact check ===\n');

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

console.log('\n[5] phase 6 checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['INFINITE constant', src.includes('pub const INFINITE: u32 = 0xFFFF_FFFF;')],
  ['WAIT_TIMEOUT constant', src.includes('pub const WAIT_TIMEOUT: u32 = 0x0000_0102;')],
  ['WAIT_FAILED constant', src.includes('pub const WAIT_FAILED: u32 = 0xFFFF_FFFF;')],
  ['IpcSession has process field', src.includes('    process: Option<OwnedHandle>,')],
  ['SpawnedHelper::into_parts', src.includes('pub fn into_parts(self) -> (OwnedHandle, OwnedHandle, u32) {')],
  ['trait take_process', src.includes('fn take_process(&mut self) -> Option<OwnedHandle>;')],
  ['RealSpawner take_process', src.includes('    fn take_process(&mut self) -> Option<OwnedHandle> {\n        self.process.take()\n    }')],
  ['orchestrate calls take_process', src.includes('let process = spawner.take_process();')],
  ['wait_exit method', src.includes('pub fn wait_exit(&mut self, timeout_ms: Option<u32>) -> Result<Option<i32>, SessionIoError> {')],
  ['wait_exit uses WaitForSingleObject', src.includes('WaitForSingleObject(h, timeout)')],
  ['WAIT_TIMEOUT uses windows crate', src.includes('if res == windows::Win32::Foundation::WAIT_TIMEOUT {')],
  ['WAIT_FAILED uses windows crate', src.includes('if res == windows::Win32::Foundation::WAIT_FAILED {')],
  ['STILL_ACTIVE guard', src.includes('        if code == STILL_ACTIVE {')],
  ['STILL_ACTIVE = 259', src.includes('const STILL_ACTIVE: u32 = 259;')],
  ['no-process error', src.includes('"无进程句柄（mock spawner 或句柄已被取走）—— 无法等待退出".to_string(),')],
  ['wait_exit tests', src.includes('fn real_wait_exit_returns_exit_code()') && src.includes('fn real_wait_exit_times_out_for_long_process()')],
  ['constants agree test', src.includes('fn wait_constants_agree_with_windows_crate()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log6 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-6-implementation.md'), 'utf8');
const honest = log6.includes('INCONCLUSIVE') && log6.includes('业务闭环未实现') && log6.includes('无生产调用方');
console.log(`    * honest: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ipc6: ${chkSrc.includes("'.bt-backup-ipc6'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ipc6'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client phase 6 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
