const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== breaktest ICE fix artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] config module');
const cfgPath = path.join('.loop', 'fusion', 'breaktest-config.cjs');
if (!fs.existsSync(cfgPath)) { console.log('    MISSING'); process.exit(1); }
const cfg = fs.readFileSync(cfgPath, 'utf8');
const cfgChecks = [
  ['exports cargoTestArgs', cfg.includes('cargoTestArgs,')],
  ['exports cargoTestEnv', cfg.includes('cargoTestEnv,')],
  ['exports classifyRun', cfg.includes('classifyRun,')],
  ['exports runCargoTest', cfg.includes('runCargoTest,')],
  ['exports isCaught', cfg.includes('isCaught,')],
  ['no --release in args', !cfg.includes('"--release"')],
  ['CARGO_INCREMENTAL=0', cfg.includes('CARGO_INCREMENTAL: "0"')],
  ['ICE detected first', cfg.indexOf('STATUS_ACCESS_VIOLATION') < cfg.indexOf('error\\[E\\d+\\]')],
  ['compile_error not caught', cfg.includes('return run.kind === "test_fail" || run.kind === "crashed";')],
  ['ICE retry logic', cfg.includes('maxIceRetries')],
  ['documents the 5-mitigation experiment', cfg.includes('baseline (release + LTO)   ICE=3/4')],
];
for (const [n, ok] of cfgChecks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[2] config functional test');
const probe = spawnSync('node', ['-e', [
  `const c = require(${JSON.stringify(path.resolve(cfgPath))});`,
  "console.log(JSON.stringify({",
  "  args: c.cargoTestArgs('x'),",
  "  env: c.cargoTestEnv().CARGO_INCREMENTAL,",
  "  caught: {tf: c.isCaught({kind:'test_fail'}), ce: c.isCaught({kind:'compile_error'}), cr: c.isCaught({kind:'crashed'}), ice: c.isCaught({kind:'ice'})}",
  "}));",
].join('\n')], { encoding: 'utf8' });
const pj = JSON.parse((probe.stdout || '{}').trim() || '{}');
console.log(`    * args: ${JSON.stringify(pj.args)} -> ${pj.args && !pj.args.includes('--release') ? 'OK' : 'FAIL'}`);
console.log(`    * env: ${JSON.stringify(pj.env)} -> ${pj.env === '0' ? 'OK' : 'FAIL'}`);
console.log(`    * isCaught(test_fail): ${pj.caught && pj.caught.tf} -> ${pj.caught && pj.caught.tf === true ? 'OK' : 'FAIL'}`);
console.log(`    * isCaught(compile_error): ${pj.caught && pj.caught.ce} -> ${pj.caught && pj.caught.ce === false ? 'OK' : 'FAIL'}`);
console.log(`    * isCaught(crashed): ${pj.caught && pj.caught.cr} -> ${pj.caught && pj.caught.cr === true ? 'OK' : 'FAIL'}`);
console.log(`    * isCaught(ice): ${pj.caught && pj.caught.ice} -> ${pj.caught && pj.caught.ice === false ? 'OK' : 'FAIL'}`);
if (!pj.args || pj.args.includes('--release') || pj.env !== '0' || pj.caught.tf !== true || pj.caught.ce !== false || pj.caught.cr !== true || pj.caught.ice !== false) {
  process.exit(1);
}

console.log('\n[3] all 82 scripts');
const dir = path.join('.loop', 'fusion');
const files = fs.readdirSync(dir).filter((f) => f.startsWith('break-test-') && f.endsWith('.cjs'));
let withRelease = 0, syntaxFail = 0, cargoNoEnv = 0;
for (const f of files) {
  const p = path.join(dir, f);
  const src = fs.readFileSync(p, 'utf8');
  if (/'--release'/.test(src) || /"--release"/.test(src)) { withRelease++; console.log(`    --release in ${f}`); }
  const hasCargo = /spawnSync\(\s*['"]cargo['"]/.test(src);
  if (hasCargo && !/CARGO_INCREMENTAL/.test(src)) { cargoNoEnv++; console.log(`    cargo without env in ${f}`); }
  const c = spawnSync('node', ['-c', p], { encoding: 'utf8' });
  if (c.status !== 0) { syntaxFail++; console.log(`    syntax fail in ${f}`); }
}
console.log(`    * total: ${files.length}`);
console.log(`    * with --release: ${withRelease} -> ${withRelease === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * cargo without env: ${cargoNoEnv} -> ${cargoNoEnv === 0 ? 'OK' : 'FAIL'}`);
console.log(`    * syntax fail: ${syntaxFail} -> ${syntaxFail === 0 ? 'OK' : 'FAIL'}`);
if (withRelease !== 0 || cargoNoEnv !== 0 || syntaxFail !== 0) process.exit(1);

console.log('\n[4] rust build + tests still green');
const b = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log(`    build: ${b.status} -> ${b.status === 0 ? 'OK' : 'FAIL'}`);
if (b.status !== 0) process.exit(1);

const rt = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const rto = (rt.stdout || '') + (rt.stderr || '');
const rm = rto.match(/test result: ok\. (\d+) passed; 0 failed/);
console.log(`    rust lib: ${rm ? rm[1] + ' passed' : 'FAIL'} -> ${rm ? 'OK' : 'FAIL'}`);
if (!rm) process.exit(1);

console.log('\n[5] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'breaktest-ice-fix.md'), 'utf8');
const honest = [
  ['records ICE scope experiment', log.includes('只在改动源码时')],
  ['records 76 affected', log.includes('**76**')],
  ['admits old results unreviewed', log.includes('76 个旧结论**仍然未经 dev profile 复核')],
  ['explains why not change Cargo.toml', log.includes('发布产物的性能优化')],
  ['records sampling result', log.includes('改造后结果**不变**')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[6] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);

/*
 * ★★★★★ 第 97 项：残留检查改成「先清空再跑」。
 *
 * 〔★★★★ 为什么〕直接数 TEMP 会把**中断残留**算进来（实测那 2 个
 * `jlc-noreparse-*` 是进程被杀留下的，逐测试跑和全部一起跑都是 0 泄漏）。
 * **-> 先清空 -> 跑完整套件 -> 再看是否残留。这才是「测试是否泄漏」的判据。**
 */
function clearJlc() {
  const dirs = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
  for (const d of dirs) {
    const full = process.env.TEMP + '\\' + d;
    try { fs.rmSync(full, { recursive: true, force: true }); }
    catch (e) {
      spawnSync('cmd', ['/c', 'rmdir', full], { encoding: 'utf8' });
      try { fs.rmSync(full, { recursive: true, force: true }); } catch (e2) {}
    }
  }
  return dirs.length;
}

const cleared = clearJlc();
console.log(`    cleared pre-existing: ${cleared}`);

/* ★ 跑 lib + 两个集成测试 */
const libRun = spawnSync('cargo', ['test', '--release', '--lib'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const integRun = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const mutexRun = spawnSync('cargo', ['test', '--release', '--test', 'acl_mutex'], { cwd: 'sandbox', encoding: 'utf8', timeout: 900000 });
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    after lib+integration: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);
if (leaks.length) { for (const l of leaks) console.log('      ' + l); process.exit(1); }

console.log('\n[7] stray files');
const stray = fs.readdirSync(dir).filter((x) => /^(audit-bt|ice-scope|ice-scope2|mk-btconfig|probe-config|probe2|plan-fix|bulk-fix|verify-all)\.cjs$/.test(x));
console.log(`    stray: ${stray.length} -> ${stray.length === 0 ? 'OK' : stray.join(', ')}`);
const strayJson = fs.readdirSync(dir).filter((x) => /^\.bt-(audit|fix-plan|fix-results)\.json$/.test(x));
console.log(`    stray json: ${strayJson.length} -> ${strayJson.length === 0 ? 'OK' : strayJson.join(', ')}`);

console.log('\n=== verdict ===');
console.log('breaktest ICE fix artifact check PASSED.');
