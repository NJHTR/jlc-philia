const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G12/G13 构建产物检查 ===\n');

console.log('[0] 破坏验证中断状态');
const checker = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (checker.stdout || '').trim().split('\n').pop());
if (checker.status !== 0) { console.log('    ❌ 有残留状态'); process.exit(1); }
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
if (!fs.existsSync(exe)) { console.log('    ❌ jlc-sandbox.exe 不存在'); ok = false; }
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
  for (let attempt = 0; attempt < 3; attempt++) {
    const a = runOnce(args);
    if (a.good) return a;
    if (attempt === 2) return a;
    console.log(`    ⚠ 第 ${attempt + 1} 次失败，重试`);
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

console.log('\n[5] 系统完整性 + ★ G12/G13 特有检查');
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
    try {
      spawnSync('icacls', [path.join(process.env.TEMP, d), '/reset'], { timeout: 30000 });
      fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true });
    } catch (e) {}
  }
  console.log('    → 已清理');
}

/* ★ G12/G13 特有：真实后端是否就位 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'acl_win.rs'), 'utf8');
const codeOnly = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 dacl_has_write_deny_for_sid', codeOnly.includes('pub unsafe fn dacl_has_write_deny_for_sid')],
  ['有 WinDenyBackend', codeOnly.includes('pub struct WinDenyBackend')],
  ['有 WinRevokeBackend', codeOnly.includes('pub struct WinRevokeBackend')],
  ['实现 DenyAclBackend', codeOnly.includes('impl crate::deny_ace::DenyAclBackend for WinDenyBackend')],
  ['实现 RevokeBackend', codeOnly.includes('impl crate::uninstall::RevokeBackend for WinRevokeBackend')],
  ['有 write_ace_with 共用内核', codeOnly.includes('fn write_ace_with(')],
  ['RevokeBackend 映射 REVOKE_PATH_MISSING', codeOnly.includes('REVOKE_PATH_MISSING')],
  ['deny 检测用完整 D1 掩码', codeOnly.includes('DenyAceKind::Write.mask()')],
];
for (const [name, pass] of checks) {
  console.log(`    ★ ${name}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 确认 Read kind 明确报错（不是静默） */
const readErrors = (codeOnly.match(/DenyAceKind::Read 的(检测|写入)未实现/g) || []).length;
console.log(`    ★ Read kind 明确报错（${readErrors} 处）: ${readErrors >= 2 ? '✅' : '❌'}`);
if (readErrors < 2) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G12/G13 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
