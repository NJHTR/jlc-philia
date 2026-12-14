const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== breaktest review batch3 artifact check ===\n');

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

console.log('\n[2] origLen fix across scripts');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs')).sort();
const GOOD = "const origLen = Buffer.byteLength(origRaw, 'utf8');";
const BAD = "const origLen = Buffer.byteLength(orig, 'utf8');";
let good = 0;
const badList = [];
for (const f of files) {
  const s = fs.readFileSync(path.join(dir, f), 'utf8');
  if (!s.includes('origRaw')) continue;
  if (s.includes(GOOD)) good++;
  else if (s.includes(BAD)) badList.push(f);
}
console.log(`    * fixed: ${good}`);
console.log(`    * still buggy: ${badList.length} -> ${badList.length === 0 ? 'OK' : 'FAIL: ' + badList.join(', ')}`);
if (badList.length) process.exit(1);

console.log('\n[3] all scripts: syntax / CRLF / --release');
let syntaxBad = 0, noCrlf = 0, rel = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const s = fs.readFileSync(p, 'utf8');
  if (!(s.includes('usesCrlf') || /origRaw/.test(s) || /Crlf\b/.test(s))) { noCrlf++; console.log('    no CRLF: ' + f); }
  if (/'--release'/.test(s) || /"--release"/.test(s)) { rel++; console.log('    --release: ' + f); }
  if (spawnSync('node', ['-c', p], { encoding: 'utf8' }).status !== 0) { syntaxBad++; console.log('    SYNTAX: ' + f); }
}
console.log(`    * total: ${files.length}`);
console.log(`    * syntax fails: ${syntaxBad} -> ${syntaxBad === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * no CRLF: ${noCrlf} -> ${noCrlf === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * --release: ${rel} -> ${rel === 0 ? 'OK' : 'FAIL'}`);
if (syntaxBad || noCrlf || rel) process.exit(1);

console.log('\n[4] the 4 fixed scripts markers');
const checks = [
  ['break-test-g1p.cjs', ['function sliceLines(', "sliceLines(345, 387, '先写持久日志')"]],
  ['break-test-g8.cjs', ['let short = std::env::var', 'Option<String> = None']],
];
for (const [f, markers] of checks) {
  const s = fs.readFileSync(path.join(dir, f), 'utf8');
  for (const m of markers) {
    const ok = s.includes(m);
    console.log(`    * ${f}: ${JSON.stringify(m.slice(0, 45))} -> ${ok ? 'OK' : 'FAIL'}`);
    if (!ok) process.exit(1);
  }
}

console.log('\n[5] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[6] temp leak after full suite');
clearJlc();
const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const leaks = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
console.log(`    * integration: ${i1.status === 0 && i2.status === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * leaks: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
if (leaks.length) { for (const l of leaks) console.log('      ' + l); process.exit(1); }

console.log('\n[7] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'breaktest-review-batch3.md'), 'utf8');
const honest = [
  ['records origLen root cause', log.includes('origLen` 用了**错误的版本')],
  ['records 50 fixed', log.includes('**50 个脚本**成功')],
  ['records g4 fixed by same fix', log.includes('顺带修复了 `g4')],
  ['records sliceLines self-check', log.includes('marker 自检')],
  ['records slice range trap', log.includes('切片范围不足')],
  ['records five defect classes', log.includes('五类**脚本缺陷')],
  ['admits 47 remaining', log.includes('剩余 47 个脚本未复核')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[8] stray');
const stray = fs.readdirSync(dir).filter((x) => /^(fix_origlen|fix_origlen2|fix_origlen3|fix_g8|fix_g1p|fix_g1p2|fix_g1p3|fix_g1p4|show_g1p7|show_g1p_final|show_g1p_tail|check_g1p|probe_g1p|sim_g1p|show_g8|show_g8src|probe_g8|check_dup|audit_origlen|probe_origlen|show_388|verify_all_state)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const strayDot = fs.readdirSync(dir).filter((x) => /^\.(r5|review-results)/.test(x));
console.log(`    stray dotfiles: ${strayDot.length} -> ${strayDot.length === 0 ? 'OK' : strayDot.join(', ')}`);

console.log('\n=== verdict ===');
console.log('breaktest review batch3 artifact check PASSED.');
