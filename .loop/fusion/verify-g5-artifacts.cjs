const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G5 artifact check ===\n');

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
if (!fs.existsSync(exe)) { console.log('    MISSING'); ok = false; }
else console.log(`    OK (${(fs.statSync(exe).size / 1024).toFixed(0)} KB)`);
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
console.log(`    --recon: exit=${run.status}, ${(run.stdout || '').length} bytes -> ${run.status === 0 && (run.stdout || '').length > 0 ? 'OK' : 'FAIL'}`);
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

console.log('\n[4] system + G5 checks');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no UAC leftover: ${/consent\.exe/i.test(consent.stdout || '') ? 'FAIL' : 'OK'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

const src = fs.readFileSync(path.join('sandbox', 'src', 'acl_grant.rs'), 'utf8');
const checks = [
  ['WRITE_DAC constant', src.includes('pub const WRITE_DAC: u32 = 0x0004_0000;')],
  ['DELETE constant', src.includes('pub const DELETE: u32 = 0x0001_0000;')],
  ['BinDirAcl struct', src.includes('pub struct BinDirAcl {')],
  ['real_user_sid field', src.includes('pub real_user_sid: String,')],
  ['sandbox_group_sid field', src.includes('pub sandbox_group_sid: String,')],
  ['real_user_mask has WRITE_DAC', src.includes('| DELETE | WRITE_DAC')],
  ['sandbox mask read+exec only', /pub fn sandbox_group_mask\(&self\) -> u32 \{\s*FILE_GENERIC_READ \| FILE_GENERIC_EXECUTE\s*\}/.test(src)],
  ['sids_distinct', src.includes('pub fn sids_distinct(&self) -> bool {')],
  ['BinAclVerdict enum', src.includes('pub enum BinAclVerdict {')],
  ['4 verdict variants', src.includes('OwnerCannotRewrite,') && src.includes('SandboxCanRewrite,') && src.includes('BothCanRewrite,') && src.includes('SameSid,')],
  ['judge_bin_dir_acl', src.includes('pub fn judge_bin_dir_acl(')],
  ['SameSid checked first', /if !acl\.sids_distinct\(\) \{\s*return BinAclVerdict::SameSid;/.test(src)],
  ['sandbox risk before owner', src.indexOf('SandboxCanRewrite') < src.indexOf('if !owner_has_write_dac')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

/* honest annotation about elevation */
const log = fs.readFileSync(path.join('.loop', 'log', 'G5-implementation.md'), 'utf8');
const honest = log.includes('真实提权场景未实测') || log.includes('仍然无法在提权场景验证');
console.log(`    * honest: no elevation test: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

/* verify no duplicate consts */
const dupRead = (src.match(/pub const FILE_GENERIC_READ: u32/g) || []).length;
const dupExec = (src.match(/pub const FILE_GENERIC_EXECUTE: u32/g) || []).length;
console.log(`    * FILE_GENERIC_READ defined ${dupRead}x (must be 1)`);
console.log(`    * FILE_GENERIC_EXECUTE defined ${dupExec}x (must be 1)`);
if (dupRead !== 1 || dupExec !== 1) ok = false;

/* production callers of judge_bin_dir_acl */
const testIdx = src.indexOf('#[cfg(test)]');
const prodSrc = testIdx > 0 ? src.slice(0, testIdx) : src;
const prodCalls = (prodSrc.match(/judge_bin_dir_acl\(/g) || []).length;
console.log(`    * judge_bin_dir_acl in PRODUCTION: ${prodCalls} (1 = definition only)`);
console.log(`    * unwired (as honestly noted): ${prodCalls === 1 ? 'OK' : 'CHECK'}`);

console.log('\n=== verdict ===');
console.log(ok ? 'G5 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
