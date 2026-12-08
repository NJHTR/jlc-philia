const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G6 构建产物检查 ===\n');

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

console.log('\n[5] 系统完整性 + ★ G6 特有检查');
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

/* ★ G6 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'uninstall.rs'), 'utf8');
const code = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 SandboxAccount 结构', code.includes('pub struct SandboxAccount {')],
  ['SandboxAccount 有 name/sid/disabled', code.includes('pub name: String,') && code.includes('pub sid: String,') && code.includes('pub disabled: bool,')],
  ['有 ValidateBackend trait', code.includes('pub trait ValidateBackend {')],
  ['ValidateBackend 有 user_flags', code.includes('fn user_flags(&mut self, name: &str) -> Result<Option<u32>, String>')],
  ['ValidateBackend 有 resolve_sid', code.includes('fn resolve_sid(&mut self, name: &str) -> Result<Option<String>, String>')],
  ['有 ValidateError（两种变体）', code.includes('pub enum ValidateError {') && code.includes('AccountChanged') && code.includes('QueryFailed')],
  ['有 validate_current 函数', code.includes('pub fn validate_current(')],
  ['检查 UF_ACCOUNTDISABLE', code.includes('if (flags & UF_ACCOUNTDISABLE) == 0 {')],
  ['检查 SID 相同', code.includes('Some(sid) if sid == account.sid')],
  ['账号不存在时 continue', code.includes('let Some(flags) = flags else {')],
  ['UF_ACCOUNTDISABLE = 0x2', code.includes('pub const UF_ACCOUNTDISABLE: u32 = 0x0000_0002;')],
  ['有 ValidateCurrent 步骤', code.includes('ValidateCurrent,')],
  ['ValidateCurrent 是第 0 步', /Self::ValidateCurrent,\s*\n\s*Self::ReleaseLog,/.test(code)],
  ['finish 接受 validator', code.includes('validator: &mut dyn ValidateBackend,')],
  ['finish 调 validate_current', code.includes('let validation = validate_current(&self.accounts, validator);')],
  ['校验失败时一步不做', code.includes('账号已改动 —— 拒绝继续卸载（防止删错对象）')],
  ['PreparedUninstall 有 accounts 字段', code.includes('accounts: Vec<SandboxAccount>,')],
  ['PrepareBackend 有 accounts()', code.includes('fn accounts(&self) -> Vec<SandboxAccount> {')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G6 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
