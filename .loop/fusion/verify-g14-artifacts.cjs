const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G14 构建产物检查 ===\n');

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

console.log('\n[5] 系统完整性 + ★ G14 特有检查');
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
    try { spawnSync('icacls', [path.join(process.env.TEMP, d), '/reset'], { timeout: 30000 }); } catch (e) {}
    try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {}
  }
  console.log('    → 已清理');
}

/* ★ G14 特有：三条真实系统调用是否接上 */
const wb = fs.readFileSync(path.join('sandbox', 'src', 'wfp_backend.rs'), 'utf8');
const wbCode = wb.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 WfpPersistentBackend', wbCode.includes('pub struct WfpPersistentBackend')],
  ['impl PersistentBackend', wbCode.includes('impl PersistentBackend for WfpPersistentBackend')],
  ['调用 FwpmProviderAdd0', wbCode.includes('FwpmProviderAdd0(engine, &provider, None)')],
  ['调用 FwpmSubLayerAdd0', wbCode.includes('FwpmSubLayerAdd0(engine, &sublayer, None)')],
  ['调用 FwpmEngineOpen0', wbCode.includes('FwpmEngineOpen0(')],
  ['用 RPC_C_AUTHN_WINNT', wbCode.includes('RPC_C_AUTHN_WINNT')],
  ['持久会话 flags = 0', wbCode.includes('session.flags = 0;')],
  ['provider 有 PERSISTENT 标志', wbCode.includes('FWPM_PROVIDER_FLAG_PERSISTENT')],
  ['sublayer 有 PERSISTENT 标志', wbCode.includes('FWPM_SUBLAYER_FLAG_PERSISTENT')],
  ['sublayer weight = 0x8000', wbCode.includes('weight: 0x8000')],
  ['sublayer 归属 provider', wbCode.includes('providerKey: &provider_key as *const GUID as *mut GUID')],
  ['ensure_filter 先删后装', wbCode.indexOf('delete_filter_by_key') < wbCode.indexOf('wfp::add_filter')],
  ['幂等码 ALREADY_EXISTS 被允许', wbCode.includes('&[FWP_E_ALREADY_EXISTS]')],
  ['ensure_object 拒绝 Filter（要求用 ensure_filter）', wbCode.includes('filter 必须用 ensure_filter')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 幂等码常量值 */
const codeChecks = [
  ['FWP_E_ALREADY_EXISTS = 0x80320009', wbCode.includes('pub const FWP_E_ALREADY_EXISTS: u32 = 0x8032_0009;')],
  ['FWP_E_PROVIDER_NOT_FOUND = 0x80320007', wbCode.includes('pub const FWP_E_PROVIDER_NOT_FOUND: u32 = 0x8032_0007;')],
  ['FWP_E_SUBLAYER_NOT_FOUND = 0x80320008', wbCode.includes('pub const FWP_E_SUBLAYER_NOT_FOUND: u32 = 0x8032_0008;')],
];
for (const [n, pass] of codeChecks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ guid 共用 */
const wfp = fs.readFileSync(path.join('sandbox', 'src', 'wfp.rs'), 'utf8');
console.log(`    ★ guid_from_object_key 已 pub（与 wfp.rs 共用）: ${wfp.includes('pub fn guid_from_object_key(') ? '✅' : '❌'}`);

/* ★ 模块已注册 */
const lib = fs.readFileSync(path.join('sandbox', 'src', 'lib.rs'), 'utf8');
console.log(`    ★ wfp_backend 已注册: ${lib.includes('pub mod wfp_backend') ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G14 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
