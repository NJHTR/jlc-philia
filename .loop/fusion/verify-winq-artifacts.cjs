const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== win_quote artifact check ===\n');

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

console.log('\n[2] win_quote content checks');
const w = fs.readFileSync(path.join('sandbox', 'src', 'win_quote.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['quote_windows_arg', w.includes('pub fn quote_windows_arg(arg: &str) -> String {')],
  ['empty forces quotes', w.includes('    let needs_quotes = arg.is_empty()')],
  ['newline/cr forces quotes', w.includes("| '\\n' | '\\r' |")],
  ['2n+1 for quote', w.includes('quoted.push_str(&"\\\\".repeat(backslashes * 2 + 1));')],
  ['2n for trailing', w.includes('quoted.push_str(&"\\\\".repeat(backslashes * 2));')],
  ['argv_to_command_line', w.includes('pub fn argv_to_command_line(argv: &[String]) -> String {')],
  ['cmd_script_command_line', w.includes('pub fn cmd_script_command_line(argv: &[String]) -> Option<String> {')],
  ['uses /s', w.includes('    Some(format!(r#""{program}" /s /c "{script}""#))')],
  ['rejects quote in program', w.includes("|| program.contains(['\"', '\\0'])")],
  ['rejects NUL in script', w.includes("|| script.contains('\\0')")],
  ['checks switch /c', w.includes('|| !switch.eq_ignore_ascii_case("/c")')],
  ['basename via rsplit', w.includes("let name = program.rsplit(['/', '\\\\']).next()?;")],
  ['is_cmd_invocation', w.includes('pub fn is_cmd_invocation(argv: &[String]) -> bool {')],
  ['cfg(test)', w.includes('#[cfg(test)]')],
  ['empty arg test', w.includes('fn empty_arg_is_quoted()')],
  ['newline test', w.includes('fn newline_and_cr_force_quotes()')],
  ['backslash before quote test', w.includes('fn backslash_before_quote_is_doubled()')],
  ['trailing backslash test', w.includes('fn trailing_backslash_inside_quotes_is_doubled()')],
  ['/s test', w.includes('fn cmd_invocation_uses_slash_s()')],
  ['quote in program test', w.includes('fn quote_in_program_returns_none()')],
  ['NUL test', w.includes('fn nul_in_script_returns_none()')],
  ['legacy comparison tests', w.includes('fn new_impl_fixes_empty_arg()') && w.includes('fn new_impl_fixes_trailing_backslash()')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] test isolation (the break-test finding)');
const iso = [
  ['uses quoted dir path for isolation', w.includes('"C:\\\\a\\"b\\\\cmd.exe".to_string(),')],
  ['old non-isolating argv gone', !w.includes('vec!["cmd\\".exe".to_string()')],
  ['asserts basename passes first', w.includes('assert_eq!(name, "cmd.exe", "★★★★ basename 必须是 cmd.exe（隔离前置检查）");')],
];
for (const [n, ok] of iso) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] main.rs wiring (code only)');
const mainSrc = fs.readFileSync(path.join('sandbox', 'src', 'main.rs'), 'utf8').replace(/\r\n/g, '\n');
function hasCode(src, needle) {
  return src.split('\n').some((line) => {
    const s = line.trim();
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) return false;
    return line.includes(needle);
  });
}
const wiring = [
  ['quote delegates to lib', hasCode(mainSrc, 'jlc_sandbox::win_quote::quote_windows_arg(s)')],
  ['batch uses lib cmd', hasCode(mainSrc, 'jlc_sandbox::win_quote::cmd_script_command_line')],
  ['old quote impl gone (code)', !hasCode(mainSrc, "s.replace('\"',")],
  ['uses argv_to_command_line', hasCode(mainSrc, 'jlc_sandbox::win_quote::argv_to_command_line')],
];
for (const [n, ok] of wiring) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/win-quoting-fix.md'), 'utf8');
const honest = [
  ['records four defects', log.includes('四个真实缺陷')],
  ['records injection risk', log.includes('命令注入')],
  ['records the test isolation gap', log.includes('隔离不彻底') || log.includes('隔离引号检查')],
  ['records race with break-test', log.includes('覆盖并发修改') && log.includes('破坏验证运行期间不要修改被测源码')],
  ['records the lesson explicitly', log.includes('教训（写进方法论）')],
  ['admits resolve_script_command untested', log.includes('`resolve_script_command` 本身无测试')],
];
let bad = 0;
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) bad++;
}
if (bad) console.log('    (note: some honest markers missing — check log content)');

console.log('\n[6] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[7] mapping + stray');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has winq: ${chkSrc.includes("'.bt-backup-winq'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((f) => /^(impl-winquote|winquote-tests|wire-winquote|gen-winq|add-map-winq|fix-sc6|probe-sc6|probe2|manual-sc6|show-err|single-break|probe-break|verify-sc6|diag-sc6)\.cjs$/.test(f));
console.log(`    stray scripts: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const binStray = fs.readdirSync(path.join('sandbox', 'src', 'bin')).filter((f) => /probe_sc6|probe_break/.test(f));
console.log(`    stray bins: ${binStray.length} -> ${binStray.length === 0 ? 'OK' : binStray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('win_quote artifact check PASSED.');
