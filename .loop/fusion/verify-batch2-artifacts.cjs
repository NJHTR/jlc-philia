const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== breaktest review batch2 artifact check ===\n');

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

console.log('\n[1] clear temp leftovers');
clearJlc();
console.log('    remaining: ' + fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-')).length);

console.log('\n[2] g10 / g10w timeout reduced');
for (const f of ['break-test-g10.cjs', 'break-test-g10w.cjs']) {
  const src = fs.readFileSync(path.join(dir, f), 'utf8');
  const oldT = (src.match(/timeout: 240000/g) || []).length;
  const newT = (src.match(/timeout: 60000/g) || []).length;
  console.log(`    * ${f}: 240000=${oldT}, 60000=${newT} -> ${oldT === 0 && newT === 1 ? 'OK' : 'FAIL'}`);
  if (oldT !== 0 || newT !== 1) process.exit(1);
}

console.log('\n[3] g12 fixes');
const g12 = fs.readFileSync(path.join(dir, 'break-test-g12.cjs'), 'utf8');
const g12Checks = [
  ['1 uses new mask anchor', g12.includes('if ((mask | denied_mask) & deny_mask) != 0 {')],
  ['1 uses FILE_GENERIC_WRITE break', g12.includes('if ((mask | denied_mask) & FILE_GENERIC_WRITE) != 0 {')],
  ['4 uses EqualSid new anchor', g12.includes('if EqualSid(PSID(sid_ptr), PSID(psid)).is_err() {')],
  ['6 sliceLines 774', g12.includes('sliceLines(774, 789)')],
  ['7 sliceLines 1018', g12.includes('sliceLines(1018, 1021)')],
  ['5 expectFail true', g12.includes('实测可观测，已改为 expectFail=true')],
  ['6 expectFail true', g12.includes('幂等失效（实测可观测，已改为 expectFail=true）')],
  ['8 honest rewrite', g12.includes('Read 分支必须调用真实检测（G13-read 后前提已变）')],
];
for (const [n, ok] of g12Checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] g13read fixes');
const g13 = fs.readFileSync(path.join(dir, 'break-test-g13read.cjs'), 'utf8');
const g13Checks = [
  ['6 honest rewrite', g13.includes('Read 的 root 保护被去掉（D2 写入已实现，前提已变）')],
  ['6 single-line anchor', g13.includes("'            crate::root_guard::ensure_file_is_not_root(&file, path)?;'")],
  ['no (t) => t.replace wrapper in scenario 6', !g13.includes('(t) => t.replace(') || g13.indexOf('(t) => t.replace(') < g13.indexOf("'⑥")],
];
for (const [n, ok] of g13Checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] all scripts syntax + CRLF + no --release');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs')).sort();
let syntaxFail = 0, noCrlf = 0, withRelease = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const src = fs.readFileSync(p, 'utf8');
  if (!(src.includes('usesCrlf') || /origRaw/.test(src) || /Crlf\b/.test(src))) { noCrlf++; console.log('    no CRLF: ' + f); }
  if (/'--release'/.test(src) || /"--release"/.test(src)) { withRelease++; console.log('    --release: ' + f); }
  const c = spawnSync('node', ['-c', p], { encoding: 'utf8' });
  if (c.status !== 0) { syntaxFail++; console.log('    SYNTAX FAIL: ' + f); }
}
console.log(`    * total: ${files.length}`);
console.log(`    * with CRLF: ${files.length - noCrlf} -> ${noCrlf === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * with --release: ${withRelease} -> ${withRelease === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * syntax fails: ${syntaxFail} -> ${syntaxFail === 0 ? 'OK' : 'FAIL'}`);
if (noCrlf !== 0 || withRelease !== 0 || syntaxFail !== 0) process.exit(1);

console.log('\n[6] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[7] temp leak after full suite');
clearJlc();
const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const leaks = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
console.log(`    * integration tests: ${i1.status === 0 && i2.status === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * leaks: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
if (leaks.length) { for (const l of leaks) console.log('      ' + l); process.exit(1); }

console.log('\n[8] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'breaktest-review-batch2.md'), 'utf8');
const honest = [
  ['records 4 problems', log.includes('4 个问题')],
  ['records hang timeout root cause', log.includes('1920 秒')],
  ['records anchor refactor', log.includes('抽成通用函数 `dacl_has_deny_mask')],
  ['records expectation strengthening', log.includes('覆盖增强')],
  ['records premise gone', log.includes('前提消失')],
  ['records signature mismatch', log.includes('场景签名不匹配')],
  ['records anchor missing lines again', log.includes('第二次')],
  ['admits 57 remaining', log.includes('剩余 57 个脚本未复核')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[9] stray files');
const stray = fs.readdirSync(dir).filter((x) => /^(fix-g10|fix6|fix6b|fix58|fix58b|verify-sc7|verify_sc7|measure-ipc|find-hang|fix_g12|fix_g12b|fix_g13_6|fix_g13_6b|fix_g13_6c|show6|show6b|show6c|show_g13_6|show_scen|read_g12|read_g12b|read_g12c|read_g12d|read_wdeny|get_lines|find_idem|check_g12new|check_g12anchors|check_newanchors|check_g13read|diff_g13|test_replace_g13|verify_anchor_g13|clean2)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const strayDot = fs.readdirSync(dir).filter((x) => /^\.(r3|r4|review-results)/.test(x));
console.log(`    stray dotfiles: ${strayDot.length} -> ${strayDot.length === 0 ? 'OK' : strayDot.join(', ')}`);

console.log('\n=== verdict ===');
console.log('breaktest review batch2 artifact check PASSED.');
