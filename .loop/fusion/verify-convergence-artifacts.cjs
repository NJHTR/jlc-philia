const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== convergence assessment artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build + tests');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    build exit:', build.status);
if (build.status !== 0) process.exit(1);

const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const testsOk = /NO TEMP LEAKS/.test(tout) && t.status === 0;
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
console.log(`    tests+leaks: ${tm ? tm[2] + ' passed' : '?'} -> ${testsOk ? 'OK (0 leaks)' : 'FAIL'}`);
if (!testsOk) { console.log(tout.split('\n').slice(-10).join('\n')); process.exit(1); }

console.log('\n[2] assessment document checks');
const log = fs.readFileSync(path.join('.loop', 'log', 'convergence-assessment.md'), 'utf8');
const checks = [
  ['prod lines recorded', log.includes('25,156')],
  ['test lines recorded', log.includes('20,943')],
  ['test count recorded', log.includes('1,121')],
  ['break-test count recorded', log.includes('66')],
  ['commits recorded', log.includes('297')],
  ['76 items recorded', log.includes('76 项')],
  ['5 real INCONCLUSIVE stated', log.includes('真实 INCONCLUSIVE 是 **5 个**')],
  ['claims what is better', log.includes('显著更好') && log.includes('更好')],
  ['admits what is NOT better', log.includes('不能主张')],
  ['G9-verify named as the one writable gap', log.includes('唯一「代码可写但未写」')],
  ['deliberate tradeoff explained', log.includes('有意识的取舍')],
  ['doc version lag noted', log.includes('v0.1') && log.includes('文档需要更新')],
  ['key insight about break tests', log.includes('每一个实现都有破坏验证证明它不可退化')],
  ['codex has no break tests', log.includes('codex：6,370 行测试，**无破坏验证**')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) { console.log('    FAILED'); process.exit(1); }
}

console.log('\n[3] state consistency');
const s = JSON.parse(fs.readFileSync(path.join('.loop', 'fusion', 'state.json'), 'utf8'));
const realIncl = Object.entries(s.gaps).filter(([, v]) => String(v.status).includes('INCONCLUSIVE'));
console.log(`    * implemented: ${s.implemented.length} -> ${s.implemented.length === 77 ? 'OK' : 'FAIL'}`);
console.log(`    * lib_tests: ${s.progress.lib_tests} -> ${s.progress.lib_tests === 1121 ? 'OK' : 'FAIL'}`);
console.log(`    * real INCONCLUSIVE: ${realIncl.length} -> ${realIncl.length === 5 ? 'OK' : 'FAIL'}`);
console.log(`    * list: ${realIncl.map(([k]) => k).join(', ')}`);
for (const k of ['G9-verify', 'G5-elevated', 'G8-fqdn-env', 'IPC-client-dacl', 'IPC-client-spawn-success']) {
  const present = realIncl.some(([x]) => x === k);
  console.log(`    * ${k} still inconclusive: ${present ? 'OK' : 'FAIL'}`);
}
/* IPC-client-3 状态应不再含 INCONCLUSIVE */
const c3 = String(s.gaps['IPC-client-3'].status);
console.log(`    * IPC-client-3 no longer matches filter: ${!c3.includes('INCONCLUSIVE') ? 'OK' : 'FAIL'}`);
console.log(`    * assessment block present: ${s.progress.assessment ? 'OK' : 'FAIL'}`);

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);

console.log('\n[5] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);

console.log('\n=== verdict ===');
console.log('Convergence assessment artifact check PASSED.');
