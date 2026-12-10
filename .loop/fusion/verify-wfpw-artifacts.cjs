const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== wfp verify wiring artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] build + tests + leaks');
const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const pass = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    ${tm ? tm[2] + ' passed' : '?'} -> ${pass ? 'OK (0 leaks)' : 'FAIL'}`);
if (!pass) process.exit(1);

console.log('\n[2] wiring checks');
const w = fs.readFileSync(path.join('sandbox', 'src', 'wfp.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['trait read_back', w.includes('    fn read_back(')],
  ['read_back default returns ApiFailed', w.includes('        Err(FilterVerifyError::ApiFailed {')],
  ['expected_snapshot exists', w.includes('pub fn expected_snapshot(spec: &FilterSpec, account: &str) -> FilterSnapshot {')],
  ['expected uses conditions iter', w.includes('    for c in spec.conditions.iter() {')],
  ['expected action is BLOCK', w.includes('        action_type: FWP_ACTION_BLOCK_VALUE,')],
  ['install_all verifies after commit', w.includes('     * 〔★★★★★ 为什么必须在 commit 之后〕')],
  ['install_all loops specs for verify', w.includes('    for spec in &specs {\n        let expected = expected_snapshot(spec, account);')],
  ['aborts on verify failure', w.includes('            let _ = backend.abort();\n            return InstallOutcome {\n                installed: 0,')],
  ['ApiFailed skips', w.includes('                /* ApiFailed -> 跳过这一个 */\n                continue;')],
  ['is_install_failure gate used', w.includes('                if e.is_install_failure() {')],
  ['mock backend exists', w.includes('    struct MockWfp {')],
  ['permit test', w.includes('fn install_all_fails_and_aborts_when_read_back_is_permit()')],
  ['api failed skip test', w.includes('fn install_all_skips_verify_when_api_failed()')],
  ['installed count asserted', w.includes('"★★★★★ 失败时 installed 必须为 0（不能报 99 这种假数字）"')],
  ['names empty asserted', w.includes('assert!(out.names.is_empty(), "★★★★ 失败时 names 必须为空");')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'wfp-verify-wiring-implementation.md'), 'utf8');
const honest = [
  ['admits real backend read_back missing', log.includes('真实后端的 `read_back` 未实现')],
  ['admits wiring != effective', log.includes('接线完成 ≠ 生效')],
  ['admits actual effect is no verification', log.includes('实际效果 = 没有校验')],
  ['records ConditionSpec capability gap', log.includes('我方**只能按用户**封禁')],
  ['admits FwpmFilterGetByKey0 untested', log.includes('`FwpmFilterGetByKey0` 调用未实测')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);

console.log('\n[5] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has wfpw: ${chkSrc.includes("'.bt-backup-wfpw'") ? 'OK' : 'FAIL'}`);

console.log('\n=== verdict ===');
console.log('wfp verify wiring artifact check PASSED.');
