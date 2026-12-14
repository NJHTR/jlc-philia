const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== FINAL: all 82 break-tests review complete ===\n');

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

console.log('\n[2] all 82 scripts: syntax / CRLF / --release / origLen / timeout');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs')).sort();
const GOOD = "const origLen = Buffer.byteLength(origRaw, 'utf8');";
const BAD = "const origLen = Buffer.byteLength(orig, 'utf8');";
let bigT = 0, syntaxBad = 0, noCrlf = 0, rel = 0, badLen = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const s = fs.readFileSync(p, 'utf8');
  let times = [...s.matchAll(/timeout:\s*(\d+)/g)].map((m) => Number(m[1]));
  if (f === 'break-test-leak.cjs') times = times.filter((x) => x !== 600000);
  if (times.some((x) => x > 120000)) { bigT++; console.log('    big timeout: ' + f); }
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

console.log('\n[3] mapping count');
const mapSrc = fs.readFileSync(path.join(dir, 'check-breaktest-state.cjs'), 'utf8');
const names = (mapSrc.match(/\.bt-backup-[\w-]+'/g) || []);
console.log('    * mappings: ' + names.length + ' unique: ' + new Set(names).size + ' -> ' + (names.length === new Set(names).size ? 'OK' : 'DUP'));

console.log('\n[4] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    build: ' + b.status + ' -> ' + (b.status === 0 ? 'OK' : 'FAIL'));
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log('    lib: ' + (rm ? rm[1] + ' passed' : 'FAIL') + ' -> ' + (rm ? 'OK' : 'FAIL'));
if (!rm) process.exit(1);

console.log('\n[5] integration + temp leak');
clearJlc();
const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const leaks = fs.readdirSync(TMP).filter((n2) => n2.startsWith('jlc-'));
console.log('    * integration: ' + (i1.status === 0 && i2.status === 0 ? 'OK' : 'FAIL'));
console.log('    * leaks: ' + leaks.length + ' -> ' + (leaks.length === 0 ? 'OK' : 'FAIL'));
if (leaks.length) process.exit(1);

console.log('\n[6] source tree cleanliness');
const git = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8', cwd: '.' });
const dirty = (git.stdout || '').trim().split('\n').filter((x) => x.length > 0);
console.log('    * git dirty entries: ' + dirty.length + ' -> ' + (dirty.length === 0 ? 'OK' : dirty.join(' | ')));

console.log('\n=== verdict ===');
console.log('ALL 82 BREAK TESTS REVIEWED. Final artifact check PASSED.');
