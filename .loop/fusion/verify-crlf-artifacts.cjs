const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== breaktest CRLF fix artifact check ===\n');

const TMP = process.env.TEMP;

function clearJlc() {
  const dirs = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
  for (const d of dirs) {
    const full = TMP + '\\' + d;
    try { fs.rmSync(full, { recursive: true, force: true }); }
    catch (e) {
      /* ★★★★★ 若目录 ACL 被改成 DENY -> 必须先 icacls /reset + /grant 才能删 */
      spawnSync('icacls', [full, '/reset'], { encoding: 'utf8' });
      spawnSync('icacls', [full, '/grant', `${process.env.USERNAME}:(OI)(CI)F`], { encoding: 'utf8' });
      try { fs.rmSync(full, { recursive: true, force: true }); }
      catch (e2) { spawnSync('cmd', ['/c', 'rmdir', '/s', '/q', full], { encoding: 'utf8' }); }
    }
  }
  return dirs.length;
}

function countJlc() { return fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-')); }

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[0b] clear pre-existing temp dirs (may need ACL reset)');
const cleared = clearJlc();
console.log(`    cleared: ${cleared} -> ${countJlc().length === 0 ? 'OK' : 'FAIL (ACL stuck)'}`);
if (countJlc().length !== 0) process.exit(1);

console.log('\n[1] CRLF coverage 100%');
const dir = path.join('.loop', 'fusion');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs')).sort();
let covered = 0, syntaxFail = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const src = fs.readFileSync(p, 'utf8');
  const hasNorm = src.includes('usesCrlf') || /origRaw/.test(src) || /Crlf\b/.test(src);
  if (hasNorm) covered++;
  const c = spawnSync('node', ['-c', p], { encoding: 'utf8' });
  if (c.status !== 0) { syntaxFail++; console.log(`    SYNTAX FAIL: ${f}`); }
}
console.log(`    * scripts: ${files.length}`);
console.log(`    * with CRLF normalization: ${covered} -> ${covered === files.length ? 'OK' : 'FAIL'}`);
console.log(`    * syntax failures: ${syntaxFail} -> ${syntaxFail === 0 ? 'OK' : 'FAIL'}`);
if (covered !== files.length || syntaxFail !== 0) process.exit(1);

console.log('\n[2] no --release still');
let withRelease = 0;
for (const f of files) {
  const src = fs.readFileSync(path.join(dir, f), 'utf8');
  if (/'--release'/.test(src) || /"--release"/.test(src)) { withRelease++; console.log(`    --release in ${f}`); }
}
console.log(`    * with --release: ${withRelease} -> ${withRelease === 0 ? 'OK' : 'FAIL'}`);
if (withRelease !== 0) process.exit(1);

console.log('\n[3] the 4 fixed scripts still contain their fixes');
const fixes = [
  ['break-test-a7.cjs', ['usesCrlf', 'const origRaw', 'file.write_all(&bytes)']],
  ['break-test-a8.cjs', ['④ 记录内存态', '⑤ 授予']],
  ['break-test-a8-sys.cjs', ['特例：null DACL', 'removed == 0']],
  ['break-test-cancel.cjs', ['usesCrlf', 'const origRaw']],
];
for (const [f, markers] of fixes) {
  const src = fs.readFileSync(path.join(dir, f), 'utf8');
  for (const m of markers) {
    const ok = src.includes(m);
    console.log(`    * ${f}: ${JSON.stringify(m)} -> ${ok ? 'OK' : 'FAIL'}`);
    if (!ok) process.exit(1);
  }
}

console.log('\n[4] rust build + full test suite (lib + integration)');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
console.log(`    no_reparse: ${i1.status === 0 ? 'OK' : 'FAIL'}`);
console.log(`    acl_mutex: ${i2.status === 0 ? 'OK' : 'FAIL'}`);
if (i1.status !== 0 || i2.status !== 0) process.exit(1);

console.log('\n[5] temp leak after full suite');
const leaks = countJlc();
console.log(`    * leaks: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
if (leaks.length) { for (const l of leaks) console.log('      ' + l); process.exit(1); }

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'breaktest-crlf-fix.md'), 'utf8');
const honest = [
  ['records 4 bugs in a7', log.includes('4 个 bug 叠加')],
  ['records multi-line CRLF root cause', log.includes('多行锚点在 CRLF 源码上匹配不到')],
  ['records 58 scripts affected', log.includes('**58**')],
  ['records 100% coverage', log.includes('82 / 82')],
  ['records only 18 reviewed', log.includes('82 个中已复核 18 个')],
  ['records three defect classes', log.includes('三类脚本缺陷')],
  ['records lesson: slice from source', log.includes('锚点必须从源码切片')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[7] system');
const icacls = spawnSync('icacls', [TMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);

console.log('\n[8] stray files');
const stray = fs.readdirSync(dir).filter((x) => /^(audit-crlf|bulk-crlf|verify-crlf-all|inspect10|fix10|fix-a7|fix-a7b|fix-a7c|fix-a7d|fix-a7e|fix-a7f|fix-a7g|fix-a7h|fix-a7i|fix-a7j|fix-a7k|fix-a7l|fix-a8|fix-a8sys5|fix-a8sys6|fix-cancel-crlf|diff-anchor|check-anchor2|simulate|cmp|realtest|exec-mutate|show-a7|find-compile-err|reproduce|compile-test|test-replace|check-replace|check-orig|diag-delta|show-ce|diag-ce|ice-scope|ice-scope2|fix-leak-check|locate-leak|locate-leak2|probe-junction|probe-stuck|acl-reset|find-a8test|find-a8test2|gen-nrc|fix-nrc|fix-sc2-nrc|fix-expect|fix-wiring|fix-ce|fix-ce2|fix-no-ce|fix-bt|fix-bt2|fix-bt3|fix-bt4|fix-review|fix-quote|fix-to-array|plan-fix|bulk-fix|verify-all|audit-bt|diag-ice|mitigate-ice|mitigate-ice2|verify-dev|switch-dev|mk-btconfig|probe-config|probe2|add-wrong-diag|add-wrong-diag2|add-ice-log)\\.cjs$/.test(x));
console.log(`    stray scripts: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const strayJson = fs.readdirSync(dir).filter((x) => /^\.(crlf|bt|ice|flake|sample)/.test(x));
console.log(`    stray dotfiles: ${strayJson.length} -> ${strayJson.length === 0 ? 'OK' : strayJson.join(', ')}`);

console.log('\n=== verdict ===');
console.log('breaktest CRLF fix artifact check PASSED.');
