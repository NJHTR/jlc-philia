const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== breaktest review batch4 artifact check ===\n');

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
console.log('    OK');

console.log('\n[1] clear temp');
clearJlc();
console.log('    remaining: ' + fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-')).length);

console.log('\n[2] ipc3/ipc4/ipc5 fixes present');
const c3 = fs.readFileSync(path.join(dir, 'break-test-ipc3.cjs'), 'utf8');
const c4 = fs.readFileSync(path.join(dir, 'break-test-ipc4.cjs'), 'utf8');
const c5 = fs.readFileSync(path.join(dir, 'break-test-ipc5.cjs'), 'utf8');
const checks = [
  ['ipc3 uses spawn_error block', c3.includes('if let Some(code) = spawn_error {')],
  ['ipc3 break text', c3.includes('不检查 spawn_error')],
  ['ipc4 uses full ctor block', c4.includes('Ok(IpcSession {')],
  ['ipc4 break wrapping_add', c4.includes('helper_pid.wrapping_add(1)')],
  ['ipc5 uses e.explain()', c5.includes('Self::Peek(e) => e.explain(),')],
  ['ipc5 break shares text', c5.includes('与 Read 共享解释')],
  ['ipc5 type-valid swap', c5.includes('R::Peek(s) => Self::Read(s.to_string())')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] new test in ipc_pipe.rs');
const pipe = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8').replace(/\r\n/g, '\n');
const tChecks = [
  ['test fn exists', pipe.includes('fn session_io_error_peek_and_read_explanations_are_distinct()')],
  ['exclusive: peek not contain 读帧', pipe.includes('!peek.explain().contains("读帧")')],
  ['exclusive: read not contain 窥视', pipe.includes('!read.explain().contains("窥视")')],
  ['documents the gap', pipe.includes('这是真实的测试缺口')],
];
for (const [n, ok] of tChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] all scripts: syntax / CRLF / --release / origLen');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs')).sort();
const GOOD = "const origLen = Buffer.byteLength(origRaw, 'utf8');";
const BAD = "const origLen = Buffer.byteLength(orig, 'utf8');";
let syntaxBad = 0, noCrlf = 0, rel = 0, badLen = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const s = fs.readFileSync(p, 'utf8');
  if (!(s.includes('usesCrlf') || /origRaw/.test(s) || /Crlf\b/.test(s))) { noCrlf++; console.log('    no CRLF: ' + f); }
  if (/'--release'/.test(s) || /"--release"/.test(s)) { rel++; console.log('    --release: ' + f); }
  if (s.includes('origRaw') && s.includes(BAD) && !s.includes(GOOD)) { badLen++; console.log('    origLen: ' + f); }
  if (spawnSync('node', ['-c', p], { encoding: 'utf8' }).status !== 0) { syntaxBad++; console.log('    SYNTAX: ' + f); }
}
console.log(`    * total: ${files.length}`);
console.log(`    * syntax fails: ${syntaxBad} -> ${syntaxBad === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * no CRLF: ${noCrlf} -> ${noCrlf === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * --release: ${rel} -> ${rel === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * origLen bug: ${badLen} -> ${badLen === 0 ? 'OK' : 'FAIL'}`);
if (syntaxBad || noCrlf || rel || badLen) process.exit(1);

console.log('\n[5] rust build + tests (expect 1269)');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm && rm[1] === '1269' ? 'OK' : 'FAIL (expect 1269)'}`);
if (!rm || rm[1] !== '1269') process.exit(1);

console.log('\n[6] temp leak after full suite');
clearJlc();
const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const leaks = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
console.log(`    * integration: ${i1.status === 0 && i2.status === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * leaks: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
if (leaks.length) { for (const l of leaks) console.log('      ' + l); process.exit(1); }

console.log('\n[7] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'breaktest-review-batch4.md'), 'utf8');
const honest = [
  ['records ipc3 two attempts', log.includes('第一次：只替换')],
  ['records ipc4 prod vs test', log.includes('生产代码 vs 测试代码')],
  ['records ipc5 type mismatch', log.includes('E0308')],
  ['records real test gap', log.includes('真实的测试缺口')],
  ['records first test imprecise', log.includes('第一版测试**不够精确**')],
  ['records exclusivity lesson', log.includes('断言互斥')],
    ['records seven defect classes', log.includes('累计发现的**七类**脚本缺陷')],
  ['admits 32 remaining', log.includes('剩余 32 个脚本未复核')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[8] stray');
const stray = fs.readdirSync(dir).filter((x) => /^(show_ipc3|show_ipc3src|probe_ipc3|probe_ipc3b|fix_ipc3|fix_ipc3b|show_ipc4|show_ipc4src|probe_ipc4|find_session|show_ctor|find_pidassert|find_prod_pid|show_prod_ctor|fix_ipc4|show_ipc5|probe_ipc5|show_sessio|find_explain|show_5217|show_sio|show_peekerr|add_sio_test|strengthen_test)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const strayDot = fs.readdirSync(dir).filter((x) => /^\.(r6|r7|r8|r9|review-results)/.test(x));
console.log(`    stray dotfiles: ${strayDot.length} -> ${strayDot.length === 0 ? 'OK' : strayDot.join(', ')}`);

console.log('\n=== verdict ===');
console.log('breaktest review batch4 artifact check PASSED.');
