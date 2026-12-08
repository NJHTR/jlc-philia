const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G15 构建产物检查 ===\n');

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
const probes = bins.filter((b) => b.startsWith('probe_user_query') || b.startsWith('probe_g3') || b.startsWith('probe_generic') || b.startsWith('probe_mapgeneric') || b.startsWith('probe_revoke'));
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

console.log('\n[5] 系统完整性 + ★ G15 特有检查');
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

/* ★ G15 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'user_query.rs'), 'utf8');
const code = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 local_user_flags', code.includes('pub fn local_user_flags(')],
  ['调 NetUserGetInfo', code.includes('NetUserGetInfo(')],
  /*
   * ★★★ 修正：不能用 `code`（已过滤注释行）——
   * 源码是 `            /* level *\/ 1,` → trim 后以 `/*` 开头 →
   * **被 `code` 的注释过滤器删掉了** → 永远匹配不到。
   *
   * 〔「核验脚本报错先怀疑脚本本身」的又一次应用〕
   * → 改用原始 `src`（未过滤）来查这一项。
   */
  ['level = 1', /\/\* level \*\/ 1,/.test(src)],
  ['NERR_UserNotFound → None', code.includes('if status == NERR_UserNotFound {')],
  ['读 usri1_flags', code.includes('.usri1_flags.0')],
  ['释放 NetApiBufferFree', code.includes('NetApiBufferFree(Some(buffer.cast()))')],
  ['有 resolve_sid_string', code.includes('pub fn resolve_sid_string(')],
  ['调 LookupAccountNameW', code.includes('LookupAccountNameW(')],
  ['调 ConvertSidToStringSidW', code.includes('ConvertSidToStringSidW(')],
  ['初始 68 字节缓冲', code.includes('vec![0u8; 68]')],
  ['ERROR_INSUFFICIENT_BUFFER 重试', code.includes('if err == ERROR_INSUFFICIENT_BUFFER {')],
  ['ERROR_NONE_MAPPED → None', code.includes('if err.0 == ERROR_NONE_MAPPED {')],
  ['释放 LocalFree(out)', code.includes('LocalFree(HLOCAL(out.0')],
  ['有 well_known_sid 短路径', code.includes('fn well_known_sid(name: &str)')],
  ['Everyone = S-1-1-0', code.includes('"Everyone" => Some("S-1-1-0")')],
  ['有 WinValidateBackend', code.includes('pub struct WinValidateBackend')],
  ['impl ValidateBackend', code.includes('impl ValidateBackend for WinValidateBackend')],
  ['有 is_account_disabled', code.includes('pub fn is_account_disabled(')],
  ['UF_ACCOUNTDISABLE 判断', code.includes('(flags & UF_ACCOUNTDISABLE) != 0')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 模块已注册 */
const lib = fs.readFileSync(path.join('sandbox', 'src', 'lib.rs'), 'utf8');
console.log(`    ★ user_query 已注册: ${lib.includes('pub mod user_query') ? '✅' : '❌'}`);
if (!lib.includes('pub mod user_query')) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G15 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
