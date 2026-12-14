const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== breaktest review batch5 artifact check ===\n');

const TMP = process.env.TEMP;
const dir = path.join('.loop', 'fusion');

function clearJlc() {
  const dirs = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
  for (const d of dirs) {
    const full = TMP + '\\' + d;
    try { fs.rmSync(full, { recursive: true, force: true }); continue; } catch (e) {}
    spawnSync('icacls', [full, '/reset'], { encoding: 'utf8' });
    spawnSync('icacls', [full, '/grant', `${process.env.USERNAME}:(OI)(CI)F`], { encoding: 'utf8' });
    try { fs.rmSync(full, { recursive: true, force: true }); continue; } catch (e) {}
    spawnSync('cmd', ['/c', 'rmdir', '/s', '/q', full], { encoding: 'utf8' });
  }
  return dirs.length;
}

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);

console.log('\n[1] clear temp');
clearJlc();
console.log('    remaining: ' + fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-')).length);

console.log('\n[2] all scripts: timeout cap 120s / syntax / CRLF / --release / origLen');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs')).sort();
const GOOD = "const origLen = Buffer.byteLength(origRaw, 'utf8');";
const BAD = "const origLen = Buffer.byteLength(orig, 'utf8');";
let bigT = 0, syntaxBad = 0, noCrlf = 0, rel = 0, badLen = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const s = fs.readFileSync(p, 'utf8');
  let times = [...s.matchAll(/timeout:\s*(\d+)/g)].map((m) => Number(m[1]));
  /* break-test-leak's 600000 is the nested-script spawn timeout, not a scenario timeout */
  if (f === 'break-test-leak.cjs') times = times.filter((x) => x !== 600000);
  if (times.some((x) => x > 120000)) { bigT++; console.log('    big timeout: ' + f + ' -> ' + times.join(',')); }
  if (!(s.includes('usesCrlf') || /origRaw/.test(s) || /Crlf\b/.test(s))) { noCrlf++; console.log('    no CRLF: ' + f); }
  if (/'--release'/.test(s) || /"--release"/.test(s)) { rel++; console.log('    --release: ' + f); }
  if (s.includes('origRaw') && s.includes(BAD) && !s.includes(GOOD)) { badLen++; console.log('    origLen: ' + f); }
  if (spawnSync('node', ['-c', p], { encoding: 'utf8' }).status !== 0) { syntaxBad++; console.log('    SYNTAX: ' + f); }
}
console.log('    * total: ' + files.length);
console.log('    * big timeout: ' + bigT + ' -> ' + (bigT === 0 ? 'OK' : 'FAIL'));
console.log('    * syntax fails: ' + syntaxBad + ' -> ' + (syntaxBad === 0 ? 'OK' : 'FAIL'));
console.log('    * no CRLF: ' + noCrlf + ' -> ' + (noCrlf === 0 ? 'OK' : 'FAIL'));
console.log('    * --release: ' + rel + ' -> ' + (rel === 0 ? 'OK' : 'FAIL'));
console.log('    * origLen bug: ' + badLen + ' -> ' + (badLen === 0 ? 'OK' : 'FAIL'));
if (bigT || syntaxBad || noCrlf || rel || badLen) process.exit(1);

console.log('\n[3] new tests present + no break markers');
const pipe = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8').replace(/\r\n/g, '\n');
const tChecks = [
  ['session_io_error... test', pipe.includes('fn session_io_error_peek_and_read_explanations_are_distinct()')],
  ['error_broken_pipe... test', pipe.includes('fn error_broken_pipe_constant_is_109()')],
  ['exclusive peek assert', pipe.includes('!peek.explain().contains("读帧")')],
  ['exclusive read assert', pipe.includes('!read.explain().contains("窥视")')],
  ['CancelSynchronousIo present', pipe.includes('windows::Win32::System::IO::CancelSynchronousIo(HANDLE(')],
  ['no break marker', !pipe.includes('                Ok::<(), windows::core::Error>(())')],
];
for (const [n, ok] of tChecks) {
  console.log('    * ' + n + ': ' + (ok ? 'OK' : 'FAIL'));
  if (!ok) process.exit(1);
}

console.log('\n[4] ipc_pipe.rs line endings = CRLF');
/* ★★★★★ fix: `pipe` above is LF-normalized; re-read raw for the CRLF check. */
const pipeRaw = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const crlf = (pipeRaw.match(/\r\n/g) || []).length;
const lf = (pipeRaw.match(/(?<!\r)\n/g) || []).length;
console.log('    * CRLF=' + crlf + ' LF=' + lf + ' -> ' + (crlf > 0 && lf === 0 ? 'OK' : 'FAIL'));
if (!(crlf > 0 && lf === 0)) process.exit(1);

console.log('\n[5] check-temp-leaks uses dev profile');
const ctl = fs.readFileSync(path.join(dir, 'check-temp-leaks.cjs'), 'utf8');
console.log('    * no --release: ' + (!ctl.includes("'--release'") ? 'OK' : 'FAIL'));
console.log('    * CARGO_INCREMENTAL: ' + (ctl.includes('CARGO_INCREMENTAL') ? 'OK' : 'FAIL'));
if (ctl.includes("'--release'") || !ctl.includes('CARGO_INCREMENTAL')) process.exit(1);

console.log('\n[6] rust build + tests (expect 1270)');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    build: ' + b.status + ' -> ' + (b.status === 0 ? 'OK' : 'FAIL'));
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
const n = rm ? Number(rm[1]) : 0;
console.log('    lib: ' + n + ' passed -> ' + (n === 1270 ? 'OK' : 'FAIL (expect 1270)'));
if (n !== 1270) process.exit(1);

console.log('\n[7] temp leak after full suite');
clearJlc();
const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const leaks = fs.readdirSync(TMP).filter((n2) => n2.startsWith('jlc-'));
console.log('    * integration: ' + (i1.status === 0 && i2.status === 0 ? 'OK' : 'FAIL'));
console.log('    * leaks: ' + leaks.length + ' -> ' + (leaks.length === 0 ? 'OK' : 'FAIL'));
if (leaks.length) { for (const l of leaks) console.log('      ' + l); process.exit(1); }

console.log('\n[8] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'breaktest-review-batch5.md'), 'utf8');
const honest = [
  ['records timeout root cause', log.includes('timeout 过大导致「假超时」')],
  ['records 75 scripts', log.includes('**75 个**')],
  ['records first test imprecise', log.includes('第一版测试**不够精确**')],
  ['records exclusivity lesson', log.includes('断言互斥')],
  ['records both test gaps', log.includes('两个**真实测试缺口**')],
  ['records concurrency accident', log.includes('并发事故')],
  ['records git checkout recovery', log.includes('用 `git checkout` 从 HEAD 恢复')],
  ['records eight defect classes', log.includes('**八类**脚本缺陷')],
  ['admits 14 remaining', log.includes('剩余 14 个脚本未复核')],
];
for (const [nn, ok] of honest) {
  console.log('    * ' + nn + ': ' + (ok ? 'OK' : 'FAIL'));
  if (!ok) process.exit(1);
}

console.log('\n[9] stray');
const stray = fs.readdirSync(dir).filter((x) => /^(fix_leak|fix_leak2|fix_s4|fix_w1|fix_w1b|fix_w3|fix_w3b|fix_w3c|show_w1|show_w1src|show_w3|show_w3src|show_w3b|probe_w1|probe_w3|probe_s4|show_leak|show_check|clean3|cap_timeouts|fix_ipc9_timeout|fix_ipc7_timeout|fix_ipc7|fix_ipc7b|fix_ipc7c|fix_ipc8|add_bp_test|fix_crlf_pipe|restore_ipc9|check_ipc9|diff_ipc9|check_stale|audit_timeout|show_ipc7|show_ipc7b|show_ipc7c|show_ipc8|probe_ipc8|probe_ipc8b|verify_all2)\.cjs$/.test(x));
console.log('    stray: ' + stray.length + ' -> ' + (stray.length === 0 ? 'OK' : stray.join(', ')));
const strayDot = fs.readdirSync(dir).filter((x) => /^\.(r10|r11|r12|r13|review-results)/.test(x));
console.log('    stray dotfiles: ' + strayDot.length + ' -> ' + (strayDot.length === 0 ? 'OK' : strayDot.join(', ')));

console.log('\n=== verdict ===');
console.log('breaktest review batch5 artifact check PASSED.');
