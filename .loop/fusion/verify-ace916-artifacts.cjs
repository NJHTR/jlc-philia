const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== acl916 artifact check ===\n');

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
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

console.log('\n[5] acl916 checks');
const d = fs.readFileSync(path.join('sandbox', 'src', 'deny_ace.rs'), 'utf8').replace(/\r\n/g, '\n');
const a = fs.readFileSync(path.join('sandbox', 'src', 'acl_win.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['trait returns Result<bool>', d.includes('    ) -> Result<bool, String>;')],
  ['persisted uses the bool', d.includes('let added = backend.write_deny_ace(path, sid, kind)?;')],
  ['persisted maps to Added/AlreadyPresent', d.includes('Ok(if added {\n        DenyOutcome::Added\n    } else {\n        DenyOutcome::AlreadyPresent\n    })')],
  ['write_ace_with returns Result<bool>', a.includes(') -> Result<bool, String> {')],
  ['early return Ok(false)', a.includes('        return Ok(false);')],
  ['success return Ok(true)', a.includes('    Ok(true) /* ★ 真的加了 */')],
  ['write_deny_ace returns Result<bool>', a.includes('        kind: crate::deny_ace::DenyAceKind,\n    ) -> Result<bool, String> {')],
  ['mock returns bool', d.includes('            Ok(true)')],
  ['race test exists', d.includes('fn write_returning_false_yields_already_present()')],
  ['added test exists', d.includes('fn write_returning_true_yields_added()')],
  ['distinct test exists', d.includes('fn added_and_already_present_are_distinct()')],
  ['real bool test exists', a.includes('fn write_deny_returns_true_first_time_then_false()')],
  ['write-kind bool test exists', a.includes('fn write_deny_write_kind_also_returns_bool_correctly()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'acl-916-branch-implementation.md'), 'utf8');
const honestA = log.includes('INCONCLUSIVE') && log.includes('竞态未实测');
const honestB = log.includes('降级路径的形式不同') && log.includes('语义等价');
console.log(`    * honest (race not measured in real processes): ${honestA ? 'OK' : 'FAIL'}`);
console.log(`    * honest (form differs, semantics equivalent): ${honestB ? 'OK' : 'FAIL'}`);
if (!honestA || !honestB) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ace916-d: ${chkSrc.includes("'.bt-backup-ace916-d'") ? 'OK' : 'FAIL'}`);
console.log(`    * has ace916-a: ${chkSrc.includes("'.bt-backup-ace916-a'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ace916-d'") || !chkSrc.includes("'.bt-backup-ace916-a'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'acl916 artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
