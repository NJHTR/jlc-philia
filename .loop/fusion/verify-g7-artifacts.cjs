const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G7 构建产物检查 ===\n');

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

const bins = fs.existsSync(path.join('sandbox', 'src', 'bin')) ? fs.readdirSync(path.join('sandbox', 'src', 'bin')) : [];
  /*
   * ★★★ 只检查**本轮**创建的探针 ——
   * `bin/` 里有 37 个**已提交的历史探针**（之前阶段的证据留档），
   * 不该被当成本轮遗留。
   */
  const thisRoundPrefixes = ['probe_user_query', 'probe_g3', 'probe_generic', 'probe_mapgeneric', 'probe_revoke'];
  const probes = bins.filter((b) => thisRoundPrefixes.some((pre) => b.startsWith(pre)));
console.log(`    ✅ 临时探针已删除: ${probes.length === 0 ? '✅' : '❌ ' + probes.join(', ')}`);
if (probes.length > 0) ok = false;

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

console.log('\n[5] 系统完整性 + ★ G7 特有检查');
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

/* ★ G7 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'sandbox_gate.rs'), 'utf8');
const code = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 is_elevated', code.includes('pub fn is_elevated(')],
  ['调 AllocateAndInitializeSid', code.includes('AllocateAndInitializeSid(')],
  ['调 CheckTokenMembership', code.includes('CheckTokenMembership(')],
  ['调 FreeSid', code.includes('FreeSid(admins_sid)')],
  ['有 ElevationStatus 三态', code.includes('pub enum ElevationStatus {') && code.includes('Elevated') && code.includes('NotElevated') && code.includes('Unknown')],
  ['有 elevation_status', code.includes('pub fn elevation_status(')],
  ['SDDL 是 D:P', code.includes('pub const SETUP_MUTEX_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";')],
  ['锁名是 Global 且非 codex', code.includes('pub const SETUP_MUTEX_NAME: &str = r"Global\\JlcSandboxSetup";')],
  ['有 SandboxSetupLock', code.includes('pub struct SandboxSetupLock {')],
  ['PhantomData 绑线程', code.includes('_thread_bound: PhantomData<*mut ()>')],
  ['must_use 锁', code.includes('#[must_use = "持有的锁必须在改完账号/网络之后才释放"]')],
  ['调 CreateMutexW', code.includes('CreateMutexW(')],
  ['调 WaitForSingleObject', code.includes('WaitForSingleObject(')],
  ['WAIT_ABANDONED 算成功', code.includes('if wait == WAIT_OBJECT_0 {') && code.includes('} else if wait == WAIT_ABANDONED {')],
  ['WAIT_TIMEOUT 报错', code.includes('} else if wait == WAIT_TIMEOUT {')],
  ['调 ReleaseMutex', code.includes('ReleaseMutex(')],
  ['有 LockStatus 三态', code.includes('pub enum LockStatus {') && code.includes('AcquiredAfterAbandon') && code.includes('TimedOut')],
  ['有 ComGuard', code.includes('pub struct ComGuard {')],
  ['调 CoInitializeEx', code.includes('CoInitializeEx(None, flags)')],
  ['RPC_E_CHANGED_MODE 不算失败', code.includes('if hr.is_err() && hr != RPC_E_CHANGED_MODE {')],
  [' owns_reference 只在 S_OK', code.includes('let owns_reference = hr.is_ok() && hr.0 == 0;')],
  ['调 CoUninitialize', code.includes('CoUninitialize()')],
  ['有 Preconditions', code.includes('pub struct Preconditions {')],
  ['Preconditions 检提权', code.includes('if !elevation.is_elevated() {')],
  ['有独立探针（自举悖论修复）', code.includes('fn probe_elevated_independently()')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 确认测试不再用被测函数当跳过条件 */
const oldBootstrap = code.includes('if is_elevated().unwrap_or(false) {\n            return; /* 已提权 → 无法测未提权分支 */');
console.log(`    ★ 测试不再用被测函数当跳过条件: ${oldBootstrap ? '❌' : '✅'}`);
if (oldBootstrap) ok = false;
const hasIndependent = code.includes('if probe_elevated_independently() {');
console.log(`    ★ 用独立探针作跳过条件: ${hasIndependent ? '✅' : '❌'}`);
if (!hasIndependent) ok = false;

/* ★ Cargo.toml 两个 feature */
const cargo = fs.readFileSync(path.join('sandbox', 'Cargo.toml'), 'utf8');
console.log(`    ★ Win32_System_Com 已启用: ${cargo.includes('"Win32_System_Com"') ? '✅' : '❌'}`);
if (!cargo.includes('"Win32_System_Com"')) ok = false;
console.log(`    ★ Win32_System_SystemServices 已启用: ${cargo.includes('"Win32_System_SystemServices"') ? '✅' : '❌'}`);
if (!cargo.includes('"Win32_System_SystemServices"')) ok = false;

/* ★ 模块已注册 */
const lib = fs.readFileSync(path.join('sandbox', 'src', 'lib.rs'), 'utf8');
console.log(`    ★ sandbox_gate 已注册: ${lib.includes('pub mod sandbox_gate') ? '✅' : '❌'}`);
if (!lib.includes('pub mod sandbox_gate')) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G7 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
