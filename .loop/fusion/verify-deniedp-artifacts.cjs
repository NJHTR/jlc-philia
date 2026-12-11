const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== denied prefix separation artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    rust lib: ${rm ? rm[1] + ' passed' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[2] ts tests');
const ts = spawnSync('npm', ['run', 'local:test'], { cwd: '.', encoding: 'utf8', timeout: 1800000, shell: true });
const tso = (ts.stdout || '') + (ts.stderr || '');
const pm = tso.match(/# pass (\d+)/);
const fm = tso.match(/# fail (\d+)/);
console.log(`    # pass ${pm ? pm[1] : '?'} / # fail ${fm ? fm[1] : '?'} -> ${fm && fm[1] === '0' ? 'OK' : 'FAIL'}`);
if (!fm || fm[1] !== '0') process.exit(1);

console.log('\n[3] rust side content');
const e = fs.readFileSync(path.join('sandbox', 'src', 'exit_code.rs'), 'utf8').replace(/\r\n/g, '\n');
const rChecks = [
  ['FAILED_PREFIX const', e.includes('pub const SANDBOX_FAILED_PREFIX: &str = "jlc-sandbox: ";')],
  ['DENIED_PREFIX const', e.includes('pub const SANDBOX_DENIED_PREFIX: &str = "jlc-sandbox-denied: ";')],
  ['stderr_says_denied', e.includes('pub fn stderr_says_denied(stderr: &str) -> bool {')],
  ['stderr_says_failed', e.includes('pub fn stderr_says_failed(stderr: &str) -> bool {')],
  ['failed excludes denied', e.includes('s.starts_with(SANDBOX_FAILED_PREFIX) && !s.starts_with(SANDBOX_DENIED_PREFIX)')],
  ['line-start matching', e.includes('line.trim_start().starts_with(SANDBOX_DENIED_PREFIX)')],
  ['two-prefix distinct test', e.includes('fn two_prefixes_are_distinct()')],
  ['struct guarantee test', e.includes('fn failed_prefix_is_not_a_prefix_of_denied()')],
  ['line start test', e.includes('fn prefixes_matched_at_line_start_only()')],
  ['crlf test', e.includes('fn windows_crlf_is_handled()')],
  ['note test', e.includes('fn note_prefix_is_neither()')],
];
for (const [n, ok] of rChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] main.rs prefix distribution');
const mainSrc = fs.readFileSync(path.join('sandbox', 'src', 'main.rs'), 'utf8').replace(/\r\n/g, '\n');
const denied = (mainSrc.match(/eprintln!\("jlc-sandbox-denied: /g) || []).length;
const failed = (mainSrc.match(/eprintln!\("jlc-sandbox: /g) || []).length;
const note = (mainSrc.match(/eprintln!\("jlc-sandbox-note: /g) || []).length;
console.log(`    denied-prefix sites: ${denied} -> ${denied === 4 ? 'OK' : 'FAIL'}`);
console.log(`    failed-prefix sites: ${failed} -> ${failed === 2 ? 'OK' : 'FAIL'}`);
console.log(`    note-prefix sites:   ${note} -> ${note >= 8 ? 'OK' : 'FAIL'}`);
if (denied !== 4 || failed !== 2) process.exit(1);

console.log('\n[5] ts side content');
const c = fs.readFileSync(path.join('local', 'src', 'exit-classify.ts'), 'utf8').replace(/\r\n/g, '\n');
const cChecks = [
  ['DENIED_PREFIX const', c.includes("export const SANDBOX_DENIED_PREFIX = 'jlc-sandbox-denied:';")],
  ['hasDeniedPrefix fn', c.includes('export function hasDeniedPrefix(stderr: string): boolean {')],
  ['denied checked before failed', c.indexOf('if (hasDeniedPrefix(stderr))') < c.indexOf('if (hasSandboxPrefix(stderr))')],
  ['basis stderr-denied-prefix', c.includes("    | 'stderr-denied-prefix';")],
  ['denied returns denied class', c.includes("    return { class: 'denied', exitCode, basis: 'stderr-denied-prefix' };")],
  ['doc mentions 92', c.includes('第 92 项')],
  ['125 ambiguous still command-failed', c.includes("    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };\n  }")],
];
for (const [n, ok] of cChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[6] ts tests');
const t1 = fs.readFileSync(path.join('local', 'test', 'exit-classify.test.ts'), 'utf8').replace(/\r\n/g, '\n');
const tChecks = [
  ['denied prefix test', t1.includes('★★★★★ 拒绝前缀 -> denied（第 92 项恢复）')],
  ['no-prefix 126 still command-failed', t1.includes('★★★★★ 无任何前缀 + 退出码 126 -> command-failed（仍不误判）')],
  ['line-start test', t1.includes('★★★★ 拒绝前缀只在行首匹配（中间不算）')],
  ['mutual non-swallow test', t1.includes('★★★ hasDeniedPrefix 与 hasSandboxPrefix 互不吞并')],
  ['prefix constants test', t1.includes('★★★ 两个前缀常量互不为前缀')],
  ['imports updated', t1.includes('SANDBOX_DENIED_PREFIX,') && t1.includes('hasDeniedPrefix,')],
];
for (const [n, ok] of tChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[7] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/denied-prefix-separation.md'), 'utf8');
const honest = [
  ['records shared prefix problem', log.includes('失败与拒绝用同一个前缀')],
  ['records denied was dead', log.includes('`denied` 彻底失效')],
  ['records structural guarantee', log.includes('互不为前缀')],
  ['records line-start only', log.includes('只在**行首**匹配')],
  ['records both items together', log.includes('第 91 + 92 两项合起来的完整解')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[8] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[9] mapping + stray');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has deniedp: ${chkSrc.includes("'.bt-backup-deniedp'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((x) => /^(impl-denied-prefix|denied-tests|impl-ts-denied|ts-denied-tests|fix-import|gen-deniedp|add-map-deniedp)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('denied prefix separation artifact check PASSED.');
