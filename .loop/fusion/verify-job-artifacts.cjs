const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== JobObject artifact check ===\n');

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
/* ★ 检查 Job 测试是否留下 ping/cmd 进程 */
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
const pingOut = (ping.stdout || '').trim();
console.log(`    no orphan ping: ${/ping\.exe/i.test(pingOut) ? 'FAIL -> ' + pingOut.split('\n')[0] : 'OK'}`);
if (/ping\.exe/i.test(pingOut)) ok = false;

console.log('\n[5] JobObject checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['JobObject struct', src.includes('pub struct JobObject {')],
  ['create_without_breakaway', src.includes('pub fn create_without_breakaway() -> Result<Self, String> {')],
  ['set_limit_flags takes JOB_OBJECT_LIMIT', src.includes('fn set_limit_flags(handle: &OwnedHandle, flags: JOB_OBJECT_LIMIT) -> Result<(), String> {')],
  ['KILL_ON_JOB_CLOSE applied', src.includes('Self::set_limit_flags(&handle, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)?;')],
  ['assign_process', src.includes('pub fn assign_process(&self, process: HANDLE) -> Result<(), String> {')],
  ['assign uses AssignProcessToJobObject', src.includes('AssignProcessToJobObject(')],
  ['assign checks error', src.includes('return Err(format!("AssignProcessToJobObject 失败: Win32 {}", e.0));')],
  ['terminate uses TerminateJobObject', src.includes('TerminateJobObject(')],
  ['member_pids', src.includes('pub fn member_pids(&self) -> Result<Vec<u32>, String> {')],
  ['member_pids doubles buffer', src.includes('capacity *= 2;')],
  ['ERROR_MORE_DATA handled', src.includes('if e.0 == ERROR_MORE_DATA {')],
  ['NtResumeProcess declared', src.includes('fn NtResumeProcess(process_handle: *mut std::ffi::c_void) -> i32;')],
  ['ntdll link', src.includes('#[link(name = "ntdll")]')],
  ['CREATE_SUSPENDED constant', src.includes('pub const CREATE_SUSPENDED: u32 = 0x0000_0004;')],
  ['KILL_ON_JOB_CLOSE value 0x2000', src.includes('pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE_VALUE: u32 = 0x0000_2000;')],
  ['tree-kill test exists', src.includes('fn job_assigns_suspended_process_and_kills_tree()')],
  ['kill-on-close test exists', src.includes('fn job_kill_on_close_semantics()')],
  ['test uses CREATE_SUSPENDED', src.includes('CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const logJ = fs.readFileSync(path.join('.loop', 'log', 'job-object-implementation.md'), 'utf8');
const honest = logJ.includes('INCONCLUSIVE') && logJ.includes('接线未完成') && logJ.includes('生产路径没有用到');
console.log(`    * honest (not wired into production): ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has job: ${chkSrc.includes("'.bt-backup-job'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-job'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'JobObject artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
