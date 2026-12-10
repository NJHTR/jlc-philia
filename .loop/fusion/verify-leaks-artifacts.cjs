const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== temp-leaks artifact check ===\n');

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

console.log('\n[3] tests + leak check (the actual deliverable)');
const leak = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const leakOut = (leak.stdout || '') + (leak.stderr || '');
const leakOk = /NO TEMP LEAKS/.test(leakOut) && leak.status === 0;
console.log(`    check-temp-leaks.cjs: exit=${leak.status} -> ${leakOk ? 'OK (0 leaks)' : 'FAIL'}`);
const tm = leakOut.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const lm = leakOut.match(/leaks after run: (\d+)/);
if (tm) console.log(`    lib tests: ${tm[1]} ${tm[2]} passed`);
if (lm) console.log(`    leftovers: ${lm[1]}`);
if (!leakOk) ok = false;

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);
if (/ping\.exe/i.test(ping.stdout || '')) ok = false;

console.log('\n[5] detector checks');
const det = fs.readFileSync(path.join('.loop', 'fusion', 'check-temp-leaks.cjs'), 'utf8');
const checks = [
  ['clears before running', det.includes('const clearedBefore = clearJlc();')],
  ['runs full lib tests', det.includes("['test', '--release', '--lib']")],
  ['counts leftovers', det.includes("fs.readdirSync(tmp).filter((x) => x.startsWith('jlc-'))")],
  ['reports NO TEMP LEAKS', det.includes('NO TEMP LEAKS')],
  ['reports TEMP LEAKS DETECTED', det.includes('TEMP LEAKS DETECTED')],
  ['groups by prefix', det.includes('by prefix:')],
  ['cleans up on leak', det.includes('const cleaned = clearJlc();')],
  ['exits non-zero on leak', det.includes('process.exitCode = 1;')],
  ['handles DENY ACE fallback', det.includes("'/remove:d'")],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'temp-leaks-implementation.md'), 'utf8');
const honestA = log.includes('INCONCLUSIVE') && log.includes('不可追溯');
const honestB = log.includes('12 次运行') && log.includes('逐模块');
const honestC = log.includes('假阳性') && log.includes('注入一次真实泄漏');
console.log(`    * honest (history not attributable): ${honestA ? 'OK' : 'FAIL'}`);
console.log(`    * honest (12-run evidence): ${honestB ? 'OK' : 'FAIL'}`);
console.log(`    * honest (false-positive guarded by break test): ${honestC ? 'OK' : 'FAIL'}`);
if (!honestA || !honestB || !honestC) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has leak: ${chkSrc.includes("'.bt-backup-leak'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-leak'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'Temp-leaks artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
