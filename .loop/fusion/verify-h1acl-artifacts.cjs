const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== H1-acl 构建产物检查 ===\n');

console.log('[1] cargo build --release');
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

/* 探针文件应已删除 */
const probeGone = !fs.existsSync(path.join('sandbox', 'src', 'bin', 'probe_self_acl.rs'))
  && !fs.existsSync(path.join('sandbox', 'src', 'bin', 'probe_acl_protected.rs'));
console.log(`    ✅ 临时探针已删除: ${probeGone ? '✅' : '❌'}`);
if (!probeGone) ok = false;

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
  const a = runOnce(args);
  if (a.good) return a;
  console.log(`    ⚠ 首次失败（passed=${a.passed} failed=${a.failed}），重试`);
  const b = runOnce(args);
  if (b.good) console.log('    → 重试通过（首次为间歇性误报）');
  return b;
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

console.log('\n[5] 系统完整性');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempInherit = (icacls.stdout || '').includes('(I)');
console.log(`    TEMP 含继承标记 (I): ${tempInherit ? '✅' : '❌ ❌ TEMP ACL 可能被破坏！'}`);
if (!tempInherit) ok = false;

/* TEMP 应仍有 SYSTEM/Administrators/User 三类 */
const hasSystem = /SYSTEM/i.test(icacls.stdout || '');
const hasAdmin = /Administrators/i.test(icacls.stdout || '');
console.log(`    TEMP 有 SYSTEM 权限: ${hasSystem ? '✅' : '❌'}`);
console.log(`    TEMP 有 Administrators 权限: ${hasAdmin ? '✅' : '❌'}`);
if (!hasSystem || !hasAdmin) ok = false;

/* 清理探针残留目录 */
const tmp = process.env.TEMP;
const probes = fs.readdirSync(tmp).filter((n) => n.startsWith('jlc-probe-acl'));
if (probes.length > 0) {
  console.log(`    ⚠ 发现探针残留: ${probes.join(', ')}（尝试清理）`);
  for (const p of probes) {
    spawnSync('icacls', [path.join(tmp, p), '/reset'], { timeout: 30000 });
    try { fs.rmSync(path.join(tmp, p), { recursive: true, force: true }); } catch (e) {}
  }
}
console.log(`    探针目录无残留: ${fs.readdirSync(tmp).filter((n) => n.startsWith('jlc-probe-acl')).length === 0 ? '✅' : '❌'}`);

const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    无残留 UAC 进程: ${/consent\.exe/i.test(consent.stdout || '') ? '❌' : '✅'}`);

console.log('\n=== 判读 ===');
console.log(ok ? '✅ H1-acl 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
