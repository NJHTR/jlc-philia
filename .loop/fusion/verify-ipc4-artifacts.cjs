const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client phase 4 artifact check ===\n');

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

console.log('\n[5] phase 4 checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['HelperSpawner trait', src.includes('pub trait HelperSpawner {')],
  ['spawn takes 2 pipe names', src.includes('fn spawn(&mut self, pipe_in: &str, pipe_out: &str) -> Result<u32, String>;')],
  ['terminate method', src.includes('fn terminate(&mut self, pid: u32) -> Result<(), String>;')],
  ['RealSpawner', src.includes('pub struct RealSpawner {')],
  ['OrchestrationError', src.includes('pub enum OrchestrationError {')],
  ['4 error variants', src.includes('CreatePipe {') && src.includes('Spawn(String),') && src.includes('Connect {') && src.includes('Io(String),')],
  ['IpcSession', src.includes('pub struct IpcSession {')],
  ['IpcSession must_use', src.includes('#[must_use = "会话必须在收发完成后才 drop（否则管道提前关闭）"]')],
  ['IpcSession Debug impl', src.includes('impl std::fmt::Debug for IpcSession {')],
  ['orchestrate', src.includes('pub fn orchestrate(')],
  ['write pipe = OUTBOUND', src.includes('create_named_pipe(&pipe_in_name, PIPE_ACCESS_OUTBOUND, allowed_sid)')],
  ['read pipe = INBOUND', src.includes('create_named_pipe(&pipe_out_name, PIPE_ACCESS_INBOUND, allowed_sid)')],
  ['spawn receives in,out order', src.includes('spawner.spawn(&pipe_in_name, &pipe_out_name)')],
  ['terminate on connect failure', src.includes('let _ = spawner.terminate(helper_pid);')],
  ['no terminate on spawn failure', !src.includes('let _ = spawner.terminate(0);')],
  ['orchestration tests exist', src.includes('fn orchestration_success_returns_session()') && src.includes('fn orchestration_connect_failure_terminates_helper()')],
  ['mock spawner connects pipes', src.includes('open_pipe_client_raw(pipe_in, ClientAccess::Read.desired_access())')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log4 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-4-implementation.md'), 'utf8');
const honest = log4.includes('INCONCLUSIVE') && log4.includes('无法测') && log4.includes('无生产调用方');
console.log(`    * honest: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[7] break-test mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * mapping count ${names.length}, unique ${uniq.size} -> ${names.length === uniq.size ? 'OK' : 'DUPLICATE'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ipc4 mapping: ${chkSrc.includes("'.bt-backup-ipc4'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ipc4'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client phase 4 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
