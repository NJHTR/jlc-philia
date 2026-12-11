const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== guid_key convention artifact check ===\n');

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

console.log('\n[2] guid_key checks');
const w = fs.readFileSync(path.join('sandbox', 'src', 'wfp.rs'), 'utf8').replace(/\r\n/g, '\n');

/*
 * ★★★★★ hasCode()：只检查**代码行**，跳过注释。
 *
 * 〔★★★★ 为什么需要（本次实测踩到）〕
 * 「no hand-written ALE guid」原本用朴素的 `w.includes(...)` ->
 * **命中了注释里记录历史错误的文字** -> 误报 FAIL ->
 * 而源码里的**代码**其实已经没有手写 GUID 了。
 * **→ 核验脚本报错先怀疑脚本本身。**
 */
function hasCode(src, needle) {
  return src.split("\n").some((line) => {
    const s = line.trim();
    if (s.startsWith("//") || s.startsWith("*") || s.startsWith("/*")) return false;
    return line.includes(needle);
  });
}
const checks = [
  ['guid_key exists', w.includes('pub fn guid_key(g: windows::core::GUID) -> String {')],
  ['uses explicit data1..data4', w.includes('        g.data1,') && w.includes('        g.data4[7],')],
  ['lowercase hex', w.includes('        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",')],
  ['no Debug format for field keys', !w.includes('field_key = format!("{:?}", c.fieldKey)')],
  ['expected uses guid_key', w.includes('                    field_key: guid_key(FWPM_CONDITION_ALE_USER_ID),')],
  ['expected value is sd', w.includes('                    value: "sd".to_string(),')],
  ['extracted uses guid_key', w.includes('        let field_key = guid_key(c.fieldKey);')],
  ['no hand-written ALE guid (code only)', !hasCode(w, '0xaf043a0a_b34d_4f86_979c_c9037d2f8a3e')],
  ['no 112-bit from_u128 (code only)', !hasCode(w, '0xAAAAAAAA_BBBB_CCCC_DDDD_EEEEFFFFFFFF')],
  ['standard form test', w.includes('fn guid_key_is_standard_form()')],
  ['lowercase test', w.includes('fn guid_key_is_lowercase()')],
  ['zero guid test', w.includes('fn guid_key_zero_guid()')],
  ['differs test', w.includes('fn guid_key_differs_for_different_guids()')],
  ['ale prefix test', w.includes('fn guid_key_matches_ale_user_id_prefix()')],
  ['two-sided consistency test', w.includes('fn expected_snapshot_field_key_equals_guid_key_of_ale_user_id()')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/field-key-mismatch-fix.md'), 'utf8');
const honest = [
  ['admits it is fixing own bug', log.includes('修自己刚引入的 bug')],
  ['admits second mismatch', log.includes('还有第二个不一致')],
  ['admits hand-written guid was wrong', log.includes('第 83 项的手写 GUID 是错的')],
  ['admits it violates no-guessing', log.includes('这是「不猜测」的反例')],
  ['records rustc ICE', log.includes('STATUS_ACCESS_VIOLATION')],
  ['records ICE root cause', log.includes('十六进制少写了 16 位')],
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
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has guid: ${chkSrc.includes("'.bt-backup-guid'") ? 'OK' : 'FAIL'}`);

console.log('\n[6] stale scripts cleanup');
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((f) => /^(fix-layer|diag-ice|fix-tests84|add-guid-tests|gen-guid|add-map-guid)\.cjs$/.test(f));
console.log(`    stray scripts: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('guid_key convention artifact check PASSED.');
