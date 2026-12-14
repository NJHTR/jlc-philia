const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== item105: source contamination artifact check ===\n');

const ROOT = '.';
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
}

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);

console.log('\n[1] clear temp');
clearJlc();
console.log('    remaining: ' + fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-')).length);

console.log('\n[2] contamination detector reports clean');
const det = spawnSync('node', ['.loop/fusion/check-source-contamination.cjs'], { encoding: 'utf8', timeout: 120000 });
const detOut = (det.stdout || '') + (det.stderr || '');
const detClean = /NO CONTAMINATION \(0 markers\)/.test(detOut);
console.log('    status=' + det.status + ' clean=' + detClean + ' -> ' + (det.status === 0 && detClean ? 'OK' : 'FAIL'));
if (det.status !== 0 || !detClean) process.exit(1);

console.log('\n[3] win_quote.rs has no harmless marker');
const wq = fs.readFileSync(path.join('sandbox', 'src', 'win_quote.rs'), 'utf8');
const markOk = !wq.includes('/* harmless */');
console.log('    no marker -> ' + (markOk ? 'OK' : 'FAIL'));
if (!markOk) process.exit(1);

console.log('\n[4] break-test-contam BREAK TEST OK');
const bt = spawnSync('node', ['.loop/fusion/break-test-contam.cjs'], { encoding: 'utf8', timeout: 300000 });
const btOut = (bt.stdout || '') + (bt.stderr || '');
const btOk = /BREAK TEST OK/.test(btOut);
console.log('    ' + (btOk ? 'OK' : 'FAIL'));
if (!btOk) { console.log(btOut.split('\n').slice(-12).join('\n')); process.exit(1); }

console.log('\n[5] mapping count');
const mapSrc = fs.readFileSync(path.join(dir, 'check-breaktest-state.cjs'), 'utf8');
const names = (mapSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log('    * ' + names.length + ' mappings, ' + uniq.size + ' unique -> ' + (names.length === uniq.size ? 'OK' : 'DUP'));
console.log('    * has contam -> ' + (mapSrc.includes("'.bt-backup-contam'") ? 'OK' : 'FAIL'));
if (names.length !== uniq.size || !mapSrc.includes("'.bt-backup-contam'")) process.exit(1);

console.log('\n[6] rust build + tests');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    build: ' + b.status + ' -> ' + (b.status === 0 ? 'OK' : 'FAIL'));
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log('    lib: ' + (rm ? rm[1] + ' passed' : 'FAIL') + ' -> ' + (rm ? 'OK' : 'FAIL'));
if (!rm) process.exit(1);

console.log('\n[7] temp leak after full suite');
clearJlc();
/* run sequentially and parse results (two cargo runs on the same target dir can race) */
const i1 = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i1o = (i1.stdout || '') + (i1.stderr || '');
const i1m = i1o.match(/test result: ok\. (\d+) passed; 0 failed/);
const i2 = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const i2o = (i2.stdout || '') + (i2.stderr || '');
const i2m = i2o.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log('    * no_reparse: ' + (i1m ? i1m[1] + ' passed' : 'FAIL'));
console.log('    * acl_mutex: ' + (i2m ? i2m[1] + ' passed' : 'FAIL'));
if (!i1m || !i2m) process.exit(1);
const leaks = fs.readdirSync(TMP).filter((n) => n.startsWith('jlc-'));
console.log('    * leaks: ' + leaks.length + ' -> ' + (leaks.length === 0 ? 'OK' : 'FAIL'));
if (leaks.length) process.exit(1);

console.log('\n[8] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'source-contamination-fix.md'), 'utf8');
const honest = [
  ['records the contamination found', log.includes('win_quote.rs:30')],
  ['records how it got committed', log.includes('写回的就是**带标记的版本**') || log.includes('污染固化')],
  ['records why tests did not catch it', log.includes('无人发现')],
  ['records cli-not-using-lib resolved', log.includes('cli-not-using-lib')],
  ['records git history', log.includes('991ae53')],
];
for (const [n, ok] of honest) {
  console.log('    * ' + n + ': ' + (ok ? 'OK' : 'FAIL'));
  if (!ok) process.exit(1);
}

console.log('\n[9] stray');
const stray = fs.readdirSync(dir).filter((x) => /^(audit_main|check_dup|check_dup2|clean_harmless|scan_contamination|scan2|add_map_contam)\.cjs$/.test(x));
console.log('    stray: ' + stray.length + ' -> ' + (stray.length === 0 ? 'OK' : stray.join(', ')));

console.log('\n=== verdict ===');
console.log('item105 source contamination artifact check PASSED.');
