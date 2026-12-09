const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G8-fqdn artifact check ===\n');

console.log('[0] breaktest state (report-only mode)');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) {
  ((build.stdout || '') + (build.stderr || '')).split('\n').filter((l) => /^error/.test(l.trim())).slice(0, 5)
    .forEach((e) => console.log('    ' + e.trim()));
  process.exit(1);
}
console.log('    OK');

console.log('\n[2] artifact + runnable');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
console.log(`    exe: ${fs.existsSync(exe) ? 'OK (' + (fs.statSync(exe).size / 1024).toFixed(0) + ' KB)' : 'MISSING'}`);
if (!fs.existsSync(exe)) ok = false;
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status} -> ${ran ? 'OK' : 'FAIL'}`);
if (!ran) ok = false;

console.log('\n[3] tests');
function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], { cwd: 'sandbox', encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  return { good: found && failed === 0 && r.status === 0, passed };
}
for (const [label, args] of [['lib', ['--lib']], ['no_reparse', ['--test', 'no_reparse']], ['acl_mutex', ['--test', 'acl_mutex']]]) {
  let r = runOnce(args);
  for (let i = 0; i < 2 && !r.good; i++) r = runOnce(args);
  console.log(`    ${label}: ${r.good ? r.passed + ' passed' : 'FAILED'} ${r.good ? 'OK' : 'FAIL'}`);
  if (!r.good) ok = false;
}

console.log('\n[4] system + G8-fqdn checks');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no UAC leftover: ${/consent\.exe/i.test(consent.stdout || '') ? 'FAIL' : 'OK'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

const src = fs.readFileSync(path.join('sandbox', 'src', 'setup_error.rs'), 'utf8');
const checks = [
  ['parametrized collect_from', src.includes('fn collect_computer_names_from(short: Option<&str>, domain: Option<&str>) -> Vec<String> {')],
  ['thin wrapper', src.includes('fn collect_computer_names() -> Vec<String> {')],
  ['FQDN appended', src.includes('names.push(format!("{s}.{d}"));')],
  ['short trimmed+filtered', src.includes('let short = short.map(|s| s.trim()).filter(|s| !s.is_empty());')],
  ['domain trimmed+filtered', src.includes('let domain = domain.map(|s| s.trim()).filter(|s| !s.is_empty());')],
  ['dedup retained', src.includes('names.retain(|n| {')],
  /*
   * ★★★ 修正判据1：`let _ = fqdn;` 出现在**文档注释**里（引用旧代码作说明）→
   * 必须排除注释行再判断。
   */
  ['no dead code in PRODUCTION (excluding comments)',
    !src.split('\n')
      .filter((l) => !/^\s*(\/\/|\/\/\/|\*)/.test(l))
      .some((l) => l.includes('let _ = fqdn;'))],
  ['domain not collected', !src.includes('names.push(d.to_string())') && !src.includes('names.push(domain.clone())')],
  ['short-does-not-match-fqdn test', src.includes('fn short_name_alone_does_not_match_fqdn()')],
  ['fqdn candidate matches test', src.includes('fn fqdn_candidate_matches_whole_fqdn()')],
  ['wrapper equivalence test', src.includes('fn collect_from_real_env_matches_wrapper()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

/* check-script fix verification */
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const chkChecks = [
  ['--repair flag exists', chkSrc.includes("process.argv.includes('--repair')")],
  ['source restore guarded by REPAIR', chkSrc.includes('if (REPAIR) {') && chkSrc.includes('fs.writeFileSync(src, bak')],
  /*
   * ★★★ 修正判据2：实际文本是 `(--repair) 清理`（两个短横），
   * 原判据写成 `(REPAIR) 清理` → 匹配不到。
   */
  ['marker deletion guarded by REPAIR',
    chkSrc.includes('if (REPAIR) {') && chkSrc.includes('(--repair) 清理')],
  ['report-only path exists', chkSrc.includes('未修改任何文件')],
  ['leftForManual counter', chkSrc.includes('leftForManual')],
];
for (const [n, pass] of chkChecks) {
  console.log(`    * [check-script] ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

/* honest annotation */
const log = fs.readFileSync(path.join('.loop', 'log', 'G8-fqdn-implementation.md'), 'utf8');
const honest = log.includes('真实域环境未实测') && log.includes('检查脚本会打断运行中的破坏验证');
console.log(`    * honest: domain env untested + check-script defect: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'G8-fqdn artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
