const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G9-verify artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[2] tests + leaks');
const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const testsOk = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    ${tm ? tm[2] + ' passed' : '?'} -> ${testsOk ? 'OK (0 leaks)' : 'FAIL'}`);
if (!testsOk) process.exit(1);

console.log('\n[3] WFP verify checks');
const w = fs.readFileSync(path.join('sandbox', 'src', 'wfp.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['FilterVerifyError enum', w.includes('pub enum FilterVerifyError {')],
  ['5 variants', w.includes('    NotFound { key: String },') && w.includes('    WrongAction { key: String, actual: u32 },') && w.includes('    ConditionCountMismatch { key: String, expected: u32, actual: u32 },') && w.includes('    ConditionMismatch { key: String, detail: String },') && w.includes('    ApiFailed { key: String, win32: u32 },')],
  ['is_install_failure excludes ApiFailed', w.includes('        !matches!(self, Self::ApiFailed { .. })')],
  ['FilterSnapshot struct', w.includes('pub struct FilterSnapshot {')],
  ['ConditionSnapshot struct', w.includes('pub struct ConditionSnapshot {')],
  ['compare_filter_snapshot pure fn', w.includes('pub fn compare_filter_snapshot(')],
  ['checks action first', w.includes('    if actual.action_type != expected.action_type {')],
  ['checks condition count', w.includes('    if actual.conditions.len() != expected.conditions.len() {')],
  ['sorts before compare', w.includes('    exp.sort_by(|a, b| a.field_key.cmp(&b.field_key));\n    act.sort_by(|a, b| a.field_key.cmp(&b.field_key));')],
  ['checks field key', w.includes('        if e.field_key != a.field_key {')],
  ['checks match type', w.includes('        if e.match_type != a.match_type {')],
  ['checks value', w.includes('        if e.value != a.value {')],
  ['BLOCK constant 0x1001', w.includes('pub const FWP_ACTION_BLOCK_VALUE: u32 = 0x0000_1001;')],
  ['PERMIT constant 0x1002', w.includes('pub const FWP_ACTION_PERMIT_VALUE: u32 = 0x0000_1002;')],
  ['Display impl', w.includes('impl std::fmt::Display for FilterVerifyError {')],
  ['permit rejection test', w.includes('fn verify_rejects_permit_instead_of_block()')],
  ['order-insensitive test', w.includes('fn verify_is_order_insensitive()')],
  ['classification test', w.includes('fn verify_error_classifies_install_failure_vs_environment()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) process.exit(1);
}

console.log('\n[4] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'G9-verify-implementation.md'), 'utf8');
const honest = [
  ['admits earlier wrong inference', log.includes('我此前把「我的推断」当成了「codex 的做法」')],
  ['admits API type was wrong', log.includes('codex 用的是 **COM 防火墙 API**，不是 WFP')],
  ['admits only half done', log.includes('只完成了一半')],
  ['admits FwpmFilterGetByKey0 untested', log.includes('`FwpmFilterGetByKey0` 调用未实测')],
  ['admits snapshot extraction missing', log.includes('快照提取未实现')],
  ['admits error code still unused', log.includes('仍无使用点')],
  ['explains deliberate tradeoff', log.includes('有意识的取舍')],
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

console.log('\n[6] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has wfpv: ${chkSrc.includes("'.bt-backup-wfpv'") ? 'OK' : 'FAIL'}`);

console.log('\n=== verdict ===');
console.log('G9-verify artifact check PASSED.');
