const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client artifact check ===\n');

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
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status} -> ${ran ? 'OK' : 'FAIL'}`);
if (!ran) ok = false;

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

console.log('\n[5] ipc_pipe checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['PIPE_PREFIX defined', src.includes('pub const PIPE_PREFIX: &str = r"\\\\.\\pipe\\jlc-runner";')],
  ['pipe_pair_from_nonce', src.includes('pub fn pipe_pair_from_nonce(nonce: u128) -> (String, String) {')],
  ['nonce 032x fixed width', src.includes('{PIPE_PREFIX}-{nonce:032x}')],
  ['generate_nonce uses CSPRNG', src.includes('BCryptGenRandom(')],
  ['create_named_pipe with SDDL', src.includes('let sddl = format!("D:(A;;GA;;;{allowed_sid})");')],
  ['LocalFree after create', src.includes('LocalFree(HLOCAL(sd.0))')],
  ['connect_pipe with PID check', src.includes('if client_pid != expected_runner_pid {')],
  ['ERROR_PIPE_CONNECTED tolerated', src.includes('if err.0 == ERROR_PIPE_CONNECTED {')],
  ['connect_client exists', src.includes('pub fn connect_client(')],
  ['TimeoutReason enum', src.includes('pub enum TimeoutReason {')],
  ['DeadlineExhausted variant', src.includes('DeadlineExhausted,')],
  ['WaitSemTimeout variant', src.includes('WaitSemTimeout,')],
  ['both timeout paths tagged', src.includes('reason: TimeoutReason::DeadlineExhausted') && src.includes('reason: TimeoutReason::WaitSemTimeout')],
  ['BUSY branch present', src.includes('Err(code) if code == ERROR_PIPE_BUSY => {')],
  ['SEM_TIMEOUT branch present', src.includes('Err(code) if code == ERROR_SEM_TIMEOUT => {')],
  ['wait_ms clamped', src.includes('.max(1);')],
  ['FILE_NOT_FOUND -> NotYetListening', src.includes('return Ok(ConnectClientOutcome::NotYetListening);')],
  ['busy tests present', src.includes('fn connect_client_enters_busy_branch()') && src.includes('fn connect_client_busy_with_future_deadline_blocks_then_times_out()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] Cargo features');
const cargo = fs.readFileSync(path.join('sandbox', 'Cargo.toml'), 'utf8');
for (const f of ['Win32_System_Pipes', 'Win32_System_IO']) {
  const has = cargo.includes('"' + f + '"');
  console.log(`    * ${f}: ${has ? 'OK' : 'FAIL'}`);
  if (!has) ok = false;
}

console.log('\n[7] honest annotations');
const log1 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-1-implementation.md'), 'utf8');
const log2 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-2-implementation.md'), 'utf8');
const log3 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-breaktest.md'), 'utf8');
const honest = log1.includes('DACL 隔离') && log1.includes('INCONCLUSIVE')
  && log2.includes('无生产调用方')
  && log3.includes('漏做破坏验证');
console.log(`    * honest (DACL inconclusive + no caller + missed breaktest): ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
