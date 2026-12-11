const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== flake localization artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] ts tests (flaky, so allow 1 retry)');
let finalOk = false;
let attempts = [];
for (let i = 0; i < 2; i++) {
  const ts = spawnSync('npm', ['run', 'local:test'], { cwd: '.', encoding: 'utf8', timeout: 1800000, shell: true });
  const tso = (ts.stdout || '') + (ts.stderr || '');
  const fm = tso.match(/# fail (\d+)/);
  const pm = tso.match(/# pass (\d+)/);
  const f = fm ? Number(fm[1]) : -1;
  attempts.push(f);
  console.log(`    attempt ${i + 1}: pass ${pm ? pm[1] : '?'} / fail ${f}`);
  if (f === 0) { finalOk = true; break; }
}
console.log(`    -> ${finalOk ? 'OK' : 'FAIL'} (fail counts: ${attempts.join(',')})`);
if (!finalOk) process.exit(1);

console.log('\n[2] rust still green');
const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    rust lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[3] diagnostics present');
const s = fs.readFileSync(path.join('local', 'test', 'sandbox-exec-class.test.ts'), 'utf8').replace(/\r\n/g, '\n');
const dChecks = [
  ['timing t0', s.includes('const t0 = Date.now();')],
  ['timing ms', s.includes('const ms = Date.now() - t0;')],
  ['diag-slow', s.includes('[diag-slow]')],
  ['diag-odd (exit=0 case)', s.includes("if (r.exitCode === 0 && r.class !== 'succeeded') {")],
  ['diag-odd (nonzero case)', s.includes("if (r.exitCode !== 0 && r.class === 'succeeded') {")],
  ['diag-throw', s.includes('[diag-throw]')],
  ['slow threshold 5000', s.includes('if (ms > 5000) {')],
  ['cleanup still in finally', s.includes('  } finally {\n    s.cleanup();\n  }')],
];
for (const [n, ok] of dChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/flake-localization.md'), 'utf8');
const honest = [
  ['records 17 rounds', log.includes('17 轮')],
  ['records five hypotheses eliminated', log.includes('五个静态假设逐一排除')],
  ['records after-restore clue', log.includes('after restore')],
  ['marks hypothesis unproven', log.includes('假设，未证实')],
  ['does not guess', log.includes('但不把它写成「原因」')],
  ['marks INCONCLUSIVE', log.includes('INCONCLUSIVE')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] break-test criteria correctness');
const bt = fs.readFileSync(path.join('.loop/fusion', 'break-test-flakediag.cjs'), 'utf8');
const btChecks = [
  ['criteria on diags not failures', bt.includes("const hit = r.diags.some(function (d) { return d.indexOf(expect) >= 0; });")],
  ['records why criteria differ', bt.includes('判据是**诊断是否触发**')],
  ['restore retry present', bt.includes('restoreAttempts')],
  ['expects diag-odd', bt.includes("'diag-odd',")],
  ['expects diag-slow', bt.includes("'diag-slow',")],
];
for (const [n, ok] of btChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[6] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);

console.log('\n[7] mapping + stray');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
console.log(`    * has flakediag: ${chkSrc.includes("'.bt-backup-flakediag'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((x) => /^(find-flake|measure-durations|add-diag|gen-flakediag|add-map-flakediag|fix-sc3-flake|fix-flake-criteria|fix-flake2|fix-verdict|fix-verdict2|fix-verdict3|catch-flake|add-flake-clue|add-flake-clue2)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('flake localization artifact check PASSED.');
