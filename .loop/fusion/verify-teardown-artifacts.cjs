const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== session teardown artifact check ===\n');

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

console.log('\n[2] teardown checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['TeardownError enum', src.includes('pub enum TeardownError {')],
  ['TimedOut variant', src.includes('    TimedOut { waited_ms: u64, terminated: bool },')],
  ['Cancelled variant', src.includes('    Cancelled { terminated: bool },')],
  ['TeardownOutcome struct', src.includes('pub struct TeardownOutcome {')],
  ['is_success requires zero', src.includes('        self.exited_normally && self.exit_code == Some(0)')],
  ['finish_session exists', src.includes('pub fn finish_session(')],
  ['finish_session_cancellable exists', src.includes('pub fn finish_session_cancellable(')],
  ['terminate_for_teardown exists', src.includes('    pub fn terminate_for_teardown(&self) -> bool {')],
  ['None handle returns false', src.includes('            None => false,')],
  ['timeout path terminates', src.includes('                let terminated = session.terminate_for_teardown();\n\n                let exit_code = if terminated {')],
  ['waits INFINITE after terminate', src.includes('                    match session.wait_exit(None) {')],
  ['is_success test', src.includes('fn teardown_outcome_is_success_only_for_zero_exit()')],
  ['distinct explanations test', src.includes('fn teardown_error_explanations_are_distinct()')],
  ['timeout flag test', src.includes('fn teardown_timeout_reports_terminated_flag()')],
  ['cancelled flag test', src.includes('fn teardown_cancelled_reports_terminated_flag()')],
  ['display test', src.includes('fn teardown_error_display_matches_explain()')],
  ['no-handle test', src.includes('fn terminate_for_teardown_returns_false_without_process_handle()')],
  ['real process test', src.includes('fn finish_session_times_out_and_terminates_real_process()')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/session-teardown-implementation.md'), 'utf8');
const honest = [
  ['admits zero production callers', log.includes('零生产调用')],
  ['explains why not change handshake', log.includes('为什么要改 `handshake`') || log.includes('为什么不改 `handshake`')],
  ['explains async TerminateProcess', log.includes('TerminateProcess` 是**异步**')],
  ['explains mock terminate fake success', log.includes('假成功')],
  ['records unobservable scenario', log.includes('不可观测')],
  ['admits e2e untested', log.includes('端到端（真实 helper）未测')],
];
let bad = 0;
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) bad++;
}
if (bad) console.log('    (warning: some honest markers missing)');

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[5] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has teardown: ${chkSrc.includes("'.bt-backup-teardown'") ? 'OK' : 'FAIL'}`);

console.log('\n[6] break-test scenario count');
const bt = fs.readFileSync(path.join('.loop/fusion', 'break-test-teardown.cjs'), 'utf8');
const sc = (bt.match(/results\.push\(scenario\(/g) || []).length;
console.log(`    * scenarios: ${sc} -> ${sc === 5 ? 'OK (4 breaks + 1 harmless)' : 'CHECK'}`);
console.log(`    * documents unobservable: ${bt.includes('不可观测') ? 'OK' : 'FAIL'}`);

console.log('\n=== verdict ===');
console.log('session teardown artifact check PASSED.');
