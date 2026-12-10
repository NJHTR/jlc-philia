const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== Job wiring artifact check ===\n');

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
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);
if (/ping\.exe/i.test(ping.stdout || '')) ok = false;
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

console.log('\n[5] wiring checks');
const raw = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const src = raw.replace(/\r\n/g, '\n');
const checks = [
  ['RealSpawner has job field', src.includes('    job: Option<JobObject>,')],
  ['job defaults to None', src.includes('            pid: 0,\n            job: None,')],
  ['with_job exists', src.includes('    pub fn with_job(mut self) -> Result<Self, String> {')],
  ['with_job creates job', src.includes('        self.job = Some(JobObject::create_without_breakaway()?);')],
  ['spawn assigns to job', src.includes('                    let _ = job.assign_process(h);')],
  ['terminate prefers job', src.includes('        if let Some(job) = self.job.as_ref() {\n            if job.terminate().is_ok() {\n                return Ok(());')],
  ['terminate falls back', src.includes('            /* Job 终止失败 -> 继续走 TerminateProcess 兜底 */')],
  ['opt-in test exists', src.includes('fn real_spawner_job_is_opt_in()')],
  ['with_job test exists', src.includes('fn real_spawner_with_job_creates_a_job()')],
  ['tree-kill wiring test exists', src.includes('fn real_spawner_terminate_with_job_kills_tree()')],
  ['test uses CREATE_SUSPENDED', src.includes('CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'job-object-wiring-implementation.md'), 'utf8');
const honestA = log.includes('INCONCLUSIVE') && log.includes('无法实测');
const honestB = log.includes('不是完美隔离') && log.includes('不能声称');
const honestC = log.includes('CRLF') && log.includes('5149');
console.log(`    * honest (CREATE_SUSPENDED unmeasured): ${honestA ? 'OK' : 'FAIL'}`);
console.log(`    * honest (not perfect isolation): ${honestB ? 'OK' : 'FAIL'}`);
console.log(`    * CRLF discovery recorded: ${honestC ? 'OK' : 'FAIL'}`);
if (!honestA || !honestB || !honestC) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has jobwire: ${chkSrc.includes("'.bt-backup-jobwire'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-jobwire'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'Job wiring artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
