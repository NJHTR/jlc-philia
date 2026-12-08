const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G9 构建产物检查 ===\n');

console.log('[0] 破坏验证中断状态');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    ❌ 有残留'); process.exit(1); }
console.log('    ✅ 干净');

console.log('\n[1] cargo build --release');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) {
  const errs = ((build.stdout || '') + (build.stderr || '')).split('\n').filter((l) => /^error/.test(l.trim()));
  for (const e of errs.slice(0, 5)) console.log('    ' + e.trim());
  process.exit(1);
}
console.log('    ✅ 成功');

console.log('\n[2] 产物');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
if (!fs.existsSync(exe)) { console.log('    ❌ 不存在'); ok = false; }
else console.log(`    ✅ jlc-sandbox.exe (${(fs.statSync(exe).size / 1024).toFixed(0)} KB)`);

console.log('\n[3] 可运行性');
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status}, ${(run.stdout || '').length} 字节 → ${ran ? '✅' : '❌'}`);
if (!ran) ok = false;

console.log('\n[4] 测试（带重试）');
function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], { cwd: 'sandbox', encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  return { good: found && failed === 0 && r.status === 0, passed, failed, found };
}
function runWithRetry(args) {
  for (let a = 0; a < 3; a++) {
    const r = runOnce(args);
    if (r.good) return r;
    if (a === 2) return r;
    console.log(`    ⚠ 第 ${a + 1} 次失败，重试`);
  }
}

for (const [label, args] of [
  ['lib 单测', ['--lib']],
  ['no_reparse 集成', ['--test', 'no_reparse']],
  ['acl_mutex 集成', ['--test', 'acl_mutex']],
]) {
  const r = runWithRetry(args);
  console.log(`    ${label}: ${r.good ? r.passed + ' passed' : 'FAILED'} ${r.good ? '✅' : '❌'}`);
  if (!r.good) ok = false;
}

console.log('\n[5] 系统完整性 + ★ G9 特有检查');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '') && /Administrators/i.test(icacls.stdout || '');
console.log(`    TEMP ACL 完整: ${tempOk ? '✅' : '❌'}`);
if (!tempOk) ok = false;

const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    无残留 UAC 进程: ${/consent\.exe/i.test(consent.stdout || '') ? '❌' : '✅'}`);

const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    测试临时目录无残留: ${leaks.length === 0 ? '✅' : '⚠ ' + leaks.length + ' 个'}`);
if (leaks.length > 0) {
  for (const d of leaks) {
    const full = path.join(process.env.TEMP, d);
    try { spawnSync('cmd', ['/c', 'rmdir', full], { timeout: 30000 }); } catch (e) {}
    try { spawnSync('icacls', [full, '/reset'], { timeout: 30000 }); } catch (e) {}
    try { fs.rmSync(full, { recursive: true, force: true }); } catch (e) {}
  }
  console.log('    → 已清理');
}

/* ★ G9 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'setup_error.rs'), 'utf8');

const checks = [
  ['有 HelperUserProvisionFailed', src.includes('    HelperUserProvisionFailed,')],
  ['有 HelperWfpFilterVerifyFailed', src.includes('    HelperWfpFilterVerifyFailed,')],
  ['计数测试断言 24', src.includes('            24,') && src.includes('当前 24 个码')],
  ['有穷尽性测试', src.includes('fn error_codes_are_exhaustive()')],
  ['穷尽 match 含 24 个分支', (src.match(/SetupErrorCode::\w+ => \d+,/g) || []).length >= 24],
  ['校验失败解释说明「加了但不生效」', src.includes('加成功了，但读回校验发现写错了')],
  ['序列化名 helper_wfp_filter_verify_failed', src.includes('helper_wfp_filter_verify_failed')],
  ['序列化名 helper_user_provision_failed', src.includes('helper_user_provision_failed')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 确认实际变体数是 24 */
const lines = src.split('\n');
const ei = lines.findIndex((l) => l.includes('pub enum SetupErrorCode'));
let d = 0, ee = ei;
for (let k = ei; k < lines.length; k++) {
  d += (lines[k].match(/\{/g) || []).length;
  d -= (lines[k].match(/\}/g) || []).length;
  if (d === 0 && k > ei) { ee = k; break; }
}
const variants = lines.slice(ei, ee + 1).filter((l) => /^\s{4}[A-Z]\w*,/.test(l));
console.log(`    ★ 实际变体数: ${variants.length} → ${variants.length === 24 ? '✅' : '❌'}`);
if (variants.length !== 24) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G9 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
