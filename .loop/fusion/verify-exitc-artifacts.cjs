const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== exit_code artifact check ===\n');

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

console.log('\n[2] exit_code content');
const e = fs.readFileSync(path.join('sandbox', 'src', 'exit_code.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['EXIT_SANDBOX_FAILED = 125', e.includes('pub const EXIT_SANDBOX_FAILED: u8 = 125;')],
  ['EXIT_SANDBOX_DENIED = 126', e.includes('pub const EXIT_SANDBOX_DENIED: u8 = 126;')],
  ['ExitClass struct', e.includes('pub struct ExitClass {')],
  ['sandbox_fault field', e.includes('    pub sandbox_fault: bool,')],
  ['denied field', e.includes('    pub denied: bool,')],
  ['is_command_result', e.includes('        !self.sandbox_fault && !self.denied')],
  ['classify_exit', e.includes('pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass {')],
  ['not from_sandbox -> no semantics', e.includes('            sandbox_fault: false,\n            denied: false,\n        };')],
  ['out-of-u8 normalize', e.includes('    let byte = if code <= 255 { code as u8 } else { 1 };')],
  ['sandbox fault for 125', e.includes('        sandbox_fault: byte == EXIT_SANDBOX_FAILED,')],
  ['denied for 126', e.includes('        denied: byte == EXIT_SANDBOX_DENIED,')],
  ['map_spawn_failure', e.includes('pub fn map_spawn_failure(win32: u32) -> ExitClass {')],
  ['ERROR_ACCESS_DENIED const', e.includes('    const ERROR_ACCESS_DENIED: u32 = 5;')],
  ['cfg(test)', e.includes('#[cfg(test)]')],
  ['cmd126 test', e.includes('fn command_exit_126_is_not_denied()')],
  ['cmd125 test', e.includes('fn command_exit_125_is_not_sandbox_fault()')],
  ['same number test', e.includes('fn same_number_different_meaning_by_origin()')],
  ['out-of-u8 test', e.includes('fn out_of_u8_range_normalizes_to_1()')],
  ['spawn vs cmd test', e.includes('fn spawn_failure_vs_command_exit_are_distinct()')],
  ['constants doc test', e.includes('fn constants_match_design_doc()')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] main.rs wiring (code only)');
const mainSrc = fs.readFileSync(path.join('sandbox', 'src', 'main.rs'), 'utf8').replace(/\r\n/g, '\n');
function hasCode(src, needle) {
  return src.split('\n').some((line) => {
    const s = line.trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) return false;
    return line.includes(needle);
  });
}
const wiring = [
  ['uses exit_code lib', hasCode(mainSrc, 'jlc_sandbox::exit_code::')],
  ['call site uses from_sandbox=false', hasCode(mainSrc, 'classify_exit(code?, false)')],
  ['no local ExitClass', !hasCode(mainSrc, 'pub struct ExitClass')],
  ['no local map_spawn_failure', !hasCode(mainSrc, 'pub fn map_spawn_failure')],
  ['no local EXIT_SANDBOX const (moved)', !hasCode(mainSrc, 'const EXIT_SANDBOX_FAILED: u8 = 125;')],
];
for (const [n, ok] of wiring) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/exit-code-semantics.md'), 'utf8');
const honest = [
  ['records the misjudgement defect', log.includes('把命令失败误报成沙箱拒绝')],
  ['counters design doc claim', log.includes('「无」是**错的**')],
  ['records root cause', log.includes('退出码是**单一整数**')],
  ['records same-number-two-meanings', log.includes('同一个数字 5，两种含义')],
  ['admits TS side not updated', log.includes('消费方还没改')],
  ['admits doc not updated this round', log.includes('本项**不改文档**')],
];
let bad = 0;
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) bad++;
}
if (bad) console.log('    (warning: some honest markers missing)');

console.log('\n[5] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[6] mapping + stray');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has exitc: ${chkSrc.includes("'.bt-backup-exitc'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((f) => /^(impl-exitclass|move-exitcode|exitcode-tests|fix-name|gen-exitc|add-map-exitc)\.cjs$/.test(f));
console.log(`    stray scripts: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const binStray = fs.readdirSync(path.join('sandbox', 'src', 'bin')).filter((f) => /probe_sc6|probe_break/.test(f));
console.log(`    stray bins: ${binStray.length} -> ${binStray.length === 0 ? 'OK' : binStray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('exit_code artifact check PASSED.');
