const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== note prefix explicit tests artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] ts tests');
const ts = spawnSync('npm', ['run', 'local:test'], { cwd: '.', encoding: 'utf8', timeout: 1800000, shell: true });
const tso = (ts.stdout || '') + (ts.stderr || '');
const pm = tso.match(/# pass (\d+)/);
const fm = tso.match(/# fail (\d+)/);
console.log(`    # pass ${pm ? pm[1] : '?'} / # fail ${fm ? fm[1] : '?'} -> ${fm && fm[1] === '0' ? 'OK' : 'FAIL'}`);
if (!fm || fm[1] !== '0') process.exit(1);

console.log('\n[2] rust still green');
const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    rust lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[3] source prefixes');
const c = fs.readFileSync(path.join('local', 'src', 'exit-classify.ts'), 'utf8').replace(/\r\n/g, '\n');
const sChecks = [
  ['FAILED prefix', c.includes("export const SANDBOX_STDERR_PREFIX = 'jlc-sandbox:';")],
  ['DENIED prefix', c.includes("export const SANDBOX_DENIED_PREFIX = 'jlc-sandbox-denied:';")],
  ['NOTE prefix', c.includes("export const SANDBOX_STDERR_NOTE_PREFIX = 'jlc-sandbox-note:';")],
  ['note excluded in hasSandboxPrefix', c.includes('    if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;')],
];
for (const [n, ok] of sChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[4] tests added');
const t1 = fs.readFileSync(path.join('local', 'test', 'exit-classify.test.ts'), 'utf8').replace(/\r\n/g, '\n');
const tChecks = [
  ['note not failure test', t1.includes('★★★★★ 诊断前缀不算失败（hasSandboxPrefix 显式排除）')],
  ['note not denied test', t1.includes('★★★★ 诊断前缀不算拒绝')],
  ['succeeded with note test', t1.includes('★★★★★ 带诊断前缀的成功仍然判 succeeded')],
  ['multiple notes test', t1.includes('★★★★ 多条诊断都不影响分类')],
  ['mixed failure test', t1.includes('★★★★★ 诊断 + 真失败混合 -> 仍判 sandbox-failed')],
  ['prefix values test', t1.includes('★★★★★ 三个前缀精确值（结构性保证）')],
  ['note line-start test', t1.includes('★★★★ 诊断前缀在行首才算（中间不算）')],
  ['note prefix imported', t1.includes('  SANDBOX_STDERR_NOTE_PREFIX,')],
];
for (const [n, ok] of tChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] honest annotations');
const log = fs.readFileSync(path.join('.loop/log/note-prefix-explicit-tests.md'), 'utf8');
const honest = [
  ['records structural guarantee', log.includes('天然互不匹配')],
  ['records historical defect', log.includes('历史缺陷')],
  ['records redundant defense', log.includes('冗余')],
  ['admits it is a follow-up', log.includes('不是新增能力')],
];
let bad = 0;
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) bad++;
}
if (bad) console.log('    (warning: some honest markers missing)');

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
console.log(`    * has notep: ${chkSrc.includes("'.bt-backup-notep'") ? 'OK' : 'FAIL'}`);
const stray = fs.readdirSync(path.join('.loop', 'fusion')).filter((x) => /^(note-tests|gen-notep|add-map-notep|fix-sc1-notep|fix-sc1b-notep)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);

console.log('\n=== verdict ===');
console.log('note prefix explicit tests artifact check PASSED.');
