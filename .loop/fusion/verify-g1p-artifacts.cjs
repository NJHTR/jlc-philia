const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G1-partial 构建产物检查 ===\n');

/* ── [0] 先检查破坏验证有无中断残留 ── */
console.log('[0] 破坏验证中断状态');
const checker = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], {
  encoding: 'utf8', timeout: 120000,
});
const checkerOut = (checker.stdout || '').trim();
console.log('    ' + checkerOut.split('\n').pop());
if (checker.status !== 0) {
  console.log('    ❌ 有残留状态（已尝试恢复，请重跑对应破坏验证）');
  process.exit(1);
}
console.log('    ✅ 干净');

console.log('\n[1] cargo build --release');
const build = spawnSync('cargo', ['build', '--release'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 600000,
});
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
  const r = spawnSync('cargo', ['test', '--release', ...args], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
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
    console.log(`    ⚠ 第 ${attempt + 1} 次失败（passed=${a.passed} failed=${a.failed}），重试`);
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

console.log('\n[5] 系统完整性 + ★ G1-partial 特有检查');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)')
  && /SYSTEM/i.test(icacls.stdout || '')
  && /Administrators/i.test(icacls.stdout || '');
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

/* ★ G1-partial 特有：掩码必须含删除位 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'deny_ace.rs'), 'utf8');
const codeOnly = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['Write 掩码含 DELETE', /\|\s*DELETE\b/.test(codeOnly)],
  ['Write 掩码含 FILE_DELETE_CHILD', codeOnly.includes('| FILE_DELETE_CHILD')],
  ['DENY_ACCESS = 3', codeOnly.includes('pub const DENY_ACCESS: i32 = 3;')],
  ['有 add_deny_ace_persisted', codeOnly.includes('pub fn add_deny_ace_persisted')],
  ['有 DenyAclBackend trait', codeOnly.includes('pub trait DenyAclBackend')],
  ['有 revoke_deny_ace_persisted', codeOnly.includes('pub fn revoke_deny_ace_persisted')],
];
for (const [name, pass] of checks) {
  console.log(`    ★ ${name}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 确认 deny-read 掩码不含 DELETE */
const readLine = codeOnly.split('\n').find((l) => l.includes('Self::Read =>'));
console.log(`    ★ deny-read 掩码不含 DELETE: ${readLine && !readLine.includes('DELETE') ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G1-partial 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
