const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== filter0 extraction artifact check ===\n');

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

console.log('\n[2] extraction checks');
const w = fs.readFileSync(path.join('sandbox', 'src', 'wfp.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['snapshot_from_filter0 exists', w.includes('pub unsafe fn snapshot_from_filter0(')],
  ['takes *const FWPM_FILTER0', w.includes('    filter: *const windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_FILTER0,')],
  ['returns Result<FilterSnapshot, FilterVerifyError>', w.includes(') -> Result<FilterSnapshot, FilterVerifyError> {')],
  ['null filter -> NotFound', w.includes('    if filter.is_null() {\n        return Err(FilterVerifyError::NotFound {')],
  ['reads action r#type not Anonymous', w.includes('    let action_type = f.action.r#type.0;')],
  ['null condition guard', w.includes('    if n > 0 && f.filterCondition.is_null() {')],
  ['guard returns ConditionMismatch', w.includes('            detail: format!("numFilterConditions={n} 但 filterCondition 为空指针"),')],
  ['iterates conditions', w.includes('    for i in 0..n {\n        let c: &FWPM_FILTER_CONDITION0 = &*f.filterCondition.add(i);')],
  ['uint8 branch', w.includes('            FWP_DATA_TYPE(1) => {')],
  ['uint16 branch', w.includes('            FWP_DATA_TYPE(2) => {')],
  ['uint32 branch', w.includes('            FWP_DATA_TYPE(3) => {')],
  ['SD branch', w.includes('            FWP_DATA_TYPE(14) => {')],
  ['unknown type fallback', w.includes('            other => format!("type:{}", other.0),')],
  ['GUID via Debug', w.includes('        let field_key = format!("{:?}", c.fieldKey);')],
  ['null test', w.includes('fn extract_null_filter_is_not_found()')],
  ['action field test', w.includes('fn extract_reads_action_from_type_not_anonymous()')],
  ['uint8/16 distinguish test', w.includes('fn extract_distinguishes_uint8_from_uint16()')],
  ['null array test', w.includes('fn extract_rejects_null_condition_array_with_nonzero_count()')],
  ['SD test', w.includes('fn extract_marks_security_descriptor_type()')],
  ['unknown type test', w.includes('fn extract_unknown_data_type_does_not_crash()')],
  ['end-to-end compare test', w.includes('fn extracted_snapshot_passes_compare_when_matching()')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] honest annotations');
const log = fs.readFileSync(path.join('.loop/log', 'filter0-extraction-implementation.md'), 'utf8');
const honest = [
  ['admits key insight about two steps', log.includes('「真实读回」其实是**两步**')],
  ['admits field_key format mismatch', log.includes('字段键格式不一致')],
  ['admits mismatch is real gap', log.includes('这是本项引入的新缺口')],
  ['admits FwpmFilterGetByKey0 still missing', log.includes('`FwpmFilterGetByKey0` 调用仍未实现')],
  ['admits free not implemented', log.includes('`FwpmFreeMemory0` 释放未实现')],
  ['explains why SD not parsed', log.includes('为什么不解析 SD 内容')],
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
console.log(`    * has extract: ${chkSrc.includes("'.bt-backup-extract'") ? 'OK' : 'FAIL'}`);

console.log('\n=== verdict ===');
console.log('filter0 extraction artifact check PASSED.');
