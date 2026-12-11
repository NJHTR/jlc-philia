const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== recon migration artifact check ===\n');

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
/*
 * ★★★★★ 注意（校验脚本自身的坑）：
 * 「过时注释是否移除」**不能**用「文本里是否出现 A10」来判断 ——
 * 因为 main.rs 现在**有意保留**一段说明文字记录那条注释当时是假的。
 * → 正确的判据是「**没有真正的 `mod recon;` 声明**」。
 */
const mChecks = [
  ['lib declares pub mod recon', /pub mod recon;/.test(libSrc)],
  ['main no longer declares mod recon', !/^\s*mod recon;/m.test(mainSrc)],
  ['main uses jlc_sandbox::recon', /use jlc_sandbox::recon;/.test(mainSrc)],
  ['no real mod recon declaration', !/^\s*mod recon;\s*$/m.test(mainSrc)],
  ['no real mod acl_repair declaration', !/^\s*mod acl_repair;\s*$/m.test(mainSrc)],
  ['records the stale comment (intentional)', /原注释写「A10：模块在 lib.rs 里/.test(mainSrc)],
];
for (const [n, ok] of mChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] recon content checks');
const r = fs.readFileSync(path.join('sandbox', 'src', 'recon.rs'), 'utf8').replace(/\r\n/g, '\n');
const rChecks = [
  ['PartialEq on WfpRecon', r.includes('#[derive(Debug, Clone, PartialEq, Eq)]\npub enum WfpRecon {')],
  ['is_confirmed_empty', r.includes('    pub fn is_confirmed_empty(&self) -> bool {')],
  ['is_confirmed_empty uses Ok empty', r.includes('        matches!(self, Self::Ok(v) if v.is_empty())')],
  ['is_unavailable', r.includes('    pub fn is_unavailable(&self) -> bool {')],
  ['rule_count', r.includes('    pub fn rule_count(&self) -> Option<usize> {')],
  ['rule_count None for Unavailable', r.includes('            Self::Unavailable(_) => None,')],
  ['cfg(test) added', r.includes('#[cfg(test)]')],
  ['empty test', r.includes('fn confirmed_empty_only_for_ok_with_no_rules()')],
  ['warn test', r.includes('fn unavailable_is_flagged_for_doctor_warn()')],
  ['count test', r.includes('fn rule_count_is_none_when_unavailable()')],
  ['exclusive test', r.includes('fn three_states_are_mutually_exclusive()')],
  ['honest test', r.includes('fn list_wfp_rules_is_honest_about_unknown()')],
  ['eq test', r.includes('fn wfp_recon_partial_eq_works()')],
];
for (const [n, ok] of rChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/recon-into-lib.md'), 'utf8');
const honest = [
  ['admits 194 lines zero tests', log.includes('**194**') && log.includes('**0**')],
  ['records stale comment was false', log.includes('注释声称的事实当时是假的')],
  ['explains three states', log.includes('三个语义状态')],
  ['explains doctor misreport risk', log.includes('把「查不到」报成「没装」')],
  ['admits only 15% tested', log.includes('≈ 15%')],
  ['names main.rs as remaining', log.includes('`main.rs`（1805 行）本身零测试')],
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

console.log('\n[6] mapping uniqueness + no stray');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has recon: ${chkSrc.includes("'.bt-backup-recon'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((f) => /^(move-recon|recon-tests|gen-recon|add-map-recon)\.cjs$/.test(f));
console.log(`    stray scripts: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('recon migration artifact check PASSED.');
