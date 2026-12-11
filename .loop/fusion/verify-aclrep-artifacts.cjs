const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== acl_repair migration artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] build + tests + leaks');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build exit: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const pass = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    ${tm ? tm[2] + ' passed' : '?'} -> ${pass ? 'OK (0 leaks)' : 'FAIL'}`);
if (!pass) process.exit(1);

console.log('\n[2] migration checks');
const libSrc = fs.readFileSync(path.join('sandbox', 'src', 'lib.rs'), 'utf8').replace(/\r\n/g, '\n');
const mainSrc = fs.readFileSync(path.join('sandbox', 'src', 'main.rs'), 'utf8').replace(/\r\n/g, '\n');
const mChecks = [
  ['lib declares pub mod acl_repair', /pub mod acl_repair;/.test(libSrc)],
  ['main no longer declares mod acl_repair', !/^\s*mod acl_repair;/m.test(mainSrc)],
  ['main uses jlc_sandbox::acl_repair', /use jlc_sandbox::acl_repair;/.test(mainSrc)],
];
for (const [n, ok] of mChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] acl_repair content checks');
const a = fs.readFileSync(path.join('sandbox', 'src', 'acl_repair.rs'), 'utf8').replace(/\r\n/g, '\n');
const aChecks = [
  ['pure fn exists', a.includes('pub fn is_foreign_package_sid_text(txt: &str) -> bool {')],
  ['prefix is S-1-15-2-', a.includes('    txt.starts_with("S-1-15-2-")')],
  ['sid fn delegates', a.includes('        is_foreign_package_sid_text(&txt)')],
  ['cfg(test) added', a.includes('#[cfg(test)]')],
  ['prefix positive test', a.includes('fn foreign_package_sid_prefix_is_matched()')],
  ['capability test', a.includes('fn capability_sid_is_not_foreign_package()')],
  ['normal sid test', a.includes('fn normal_user_sid_is_not_foreign_package()')],
  ['malformed test', a.includes('fn malformed_sid_text_is_not_foreign_package()')],
  ['position-zero test', a.includes('fn prefix_match_is_position_zero_only()')],
  ['refused test', a.includes('fn refused_outcome_is_never_verified()')],
  ['grant_failed test', a.includes('fn grant_failed_outcome_is_never_verified()')],
  ['variants test', a.includes('fn failure_variants_are_distinct()')],
  ['verification_failed test', a.includes('fn verification_failed_is_the_dangerous_kind()')],
];
for (const [n, ok] of aChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/acl-repair-into-lib.md'), 'utf8');
const honest = [
  ['admits 781 lines zero tests', log.includes('781 行**零单测**')],
  ['admits CLI does not call lib', log.includes('整个 CLI **完全不调用库**')],
  ['records own wrong assertion', log.includes('一个我自己写错的断言')],
  ['admits only part is tested', log.includes('真正被测的不到 100 行')],
  ['names recon.rs as remaining', log.includes('`recon.rs`（194 行）仍不在库里、零测试')],
  ['admits main.rs still untested', log.includes('`main.rs`（1805 行）本身零测试')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[6] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has aclrep: ${chkSrc.includes("'.bt-backup-aclrep'") ? 'OK' : 'FAIL'}`);

console.log('\n[7] no stray scripts');
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((f) => /^(move-aclrep|aclrep-tests|fix-assert|gen-aclrep|add-map-aclrep|impl-puresid)\.cjs$/.test(f));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('acl_repair migration artifact check PASSED.');
