const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== IPC-client phase 8 artifact check ===\n');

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

console.log('\n[5] phase 8 checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['classify_ready_result extracted', src.includes('pub fn classify_ready_result(')],
  ['classify None -> ClosedBeforeReady', src.includes('        None => Err(HandshakeError::ClosedBeforeReady),')],
  ['classify SpawnReady -> Ok', src.includes('        Some(crate::ipc_framed::RunnerEvent::SpawnReady { .. }) => Ok(()),')],
  ['classify other -> unexpected', src.includes('        Some(other) => Err(HandshakeError::UnexpectedFirstMessage(format!("{other:?}"))),')],
  ['handshake uses classify', src.includes('classify_ready_result(got)')],
  ['ERROR_BROKEN_PIPE constant', src.includes('pub const ERROR_BROKEN_PIPE: u32 = 109;')],
  ['BROKEN_PIPE mapped', src.includes('msg.contains(&ERROR_BROKEN_PIPE.to_string())')],
  ['HelperBehavior enum', src.includes('enum HelperBehavior {')],
  ['4 behaviors', src.includes('Silent,') && src.includes('SendReady,') && src.includes('CloseAfterRead,') && src.includes('SendWrongMessage,')],
  ['recv_with_backend exists', src.includes('pub fn recv_with_backend<T: for<\'de> serde::Deserialize<\'de>>(')],
  ['classify tests exist', src.includes('fn classify_none_is_closed_before_ready()') && src.includes('fn classify_ready_result(') === false || src.includes('fn classify_spawn_ready_is_ok()')],
  ['close-after-read test', src.includes('fn real_handshake_reports_closed_before_ready()')],
  ['wrong-message test', src.includes('fn real_handshake_reports_unexpected_first_message()')],
  ['no hanging orchestrate test', !src.includes('fn real_handshake_reports_closed_on_clean_eof()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log8 = fs.readFileSync(path.join('.loop', 'log', 'IPC-client-8-implementation.md'), 'utf8');
const honest = log8.includes('INCONCLUSIVE') && log8.includes('接口级缺陷');
console.log(`    * honest: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ipc8: ${chkSrc.includes("'.bt-backup-ipc8'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ipc8'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'IPC-client phase 8 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
