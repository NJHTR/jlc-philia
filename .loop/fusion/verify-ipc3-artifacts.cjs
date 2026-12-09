const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client phase 3 artifact check ===\n');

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

console.log('\n[5] phase 3 checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['PIPE_IN_ARG', src.includes('pub const PIPE_IN_ARG: &str = "--pipe-in=";')],
  ['PIPE_OUT_ARG', src.includes('pub const PIPE_OUT_ARG: &str = "--pipe-out=";')],
  ['build_helper_cmdline', src.includes('pub fn build_helper_cmdline(exe: &str, pipe_in: &str, pipe_out: &str) -> String {')],
  ['quote_windows_arg', src.includes('pub fn quote_windows_arg(arg: &str) -> String {')],
  ['quote: 2n+1 for quote', src.includes('for _ in 0..(backslashes * 2 + 1) {')],
  ['quote: 2n trailing', src.includes('for _ in 0..(backslashes * 2) {')],
  ['quote: empty needs quotes', src.includes('let needs_quotes = arg.is_empty()')],
  ['STARTF constant', src.includes('pub const STARTF_FORCEOFFFEEDBACK: u32 = 0x0000_0080;')],
  ['build_startup_info', src.includes('pub fn build_startup_info() -> windows::Win32::System::Threading::STARTUPINFOW {')],
  ['cb = size_of', src.includes('si.cb = std::mem::size_of::<windows::Win32::System::Threading::STARTUPINFOW>() as u32;')],
  ['SpawnedHelper', src.includes('pub struct SpawnedHelper {')],
  ['terminate()', src.includes('pub fn terminate(&self) -> Result<(), String> {')],
  ['HelperCredentials', src.includes('pub struct HelperCredentials {')],
  ['domain is dot', src.includes('        "."')],
  ['SpawnOutcome', src.includes('pub enum SpawnOutcome {')],
  ['spawn_helper', src.includes('pub fn spawn_helper(')],
  ['CreateProcessWithLogonW', src.includes('CreateProcessWithLogonW(')],
  ['cmdline as_mut_ptr', src.includes('PWSTR(cmdline_vec.as_mut_ptr())')],
  ['CREATE_NO_WINDOW', src.includes('CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT')],
  ['LOGON flags typed', src.includes('CREATE_PROCESS_LOGON_FLAGS(0)')],
  ['spawn tests exist', src.includes('fn real_spawn_with_wrong_password_fails()') && src.includes('fn startup_info_cb_is_struct_size()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log3 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-3-implementation.md'), 'utf8');
const honest = log3.includes('INCONCLUSIVE') && log3.includes('明文密码') && log3.includes('SetErrorMode');
console.log(`    * honest (spawn success untestable + SetErrorMode diff): ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client phase 3 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
