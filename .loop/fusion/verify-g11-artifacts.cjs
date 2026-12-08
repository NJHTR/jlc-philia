const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G11 构建产物检查 ===\n');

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

/* 探针应已删除 */
const bins = fs.existsSync(path.join('sandbox', 'src', 'bin')) ? fs.readdirSync(path.join('sandbox', 'src', 'bin')) : [];
const probes = bins.filter((b) => b.startsWith('probe_revoke'));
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

console.log('\n[5] 系统完整性 + ★ G11 特有检查');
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

/* ★ G11 特有：安装顺序与规格透传 */
const wp = fs.readFileSync(path.join('sandbox', 'src', 'wfp_persistent.rs'), 'utf8');
const wpCode = wp.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

const checks = [
  ['install_persistent 接受 &[FilterSpec]', wpCode.includes('specs: &[crate::wfp::FilterSpec]')],
  ['install_persistent 接受 account', wpCode.includes('account: &str,')],
  ['先 Provider 再 Sublayer', wpCode.indexOf('ensure_object(ObjectKind::Provider') < wpCode.indexOf('ensure_object(ObjectKind::Sublayer')],
  /*
   * ★★★ 修正：不能用 indexOf(ensure_filter) ——
   * 它会先匹配到 **trait 定义** 里的 fn ensure_filter（文件前部），
   * 而不是**调用点** backend.ensure_filter。
   * → 用完整的调用前缀匹配，并确认它出现在 Sublayer 之后。
   */
  [
    'Sublayer 先于 filter 调用',
    (() => {
      const sub = wpCode.indexOf('backend.ensure_object(ObjectKind::Sublayer');
      const call = wpCode.indexOf('backend.ensure_filter(');
      return sub >= 0 && call >= 0 && sub < call;
    })(),
  ],
  ['用 ensure_filter（带规格）', wpCode.includes('backend.ensure_filter(spec, account, PROVIDER_KEY, SUBLAYER_KEY)')],
  ['trait 有 ensure_filter', wpCode.includes('fn ensure_filter(')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ revoke 修正：必须用 DeleteAce */
const acl = fs.readFileSync(path.join('sandbox', 'src', 'acl_win.rs'), 'utf8');
const aclCode = acl.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const revokeChecks = [
  ['write_revoke_ace 用 DeleteAce', aclCode.includes('DeleteAce(work_dacl, idx)')],
  ['倒序删除（idx 从 before_count 递减）', aclCode.includes('while idx > 0')],
  [
    'write_revoke_ace 不再用 REVOKE_ACCESS 做撤销',
    (() => {
      const start = aclCode.indexOf('fn write_revoke_ace(');
      if (start < 0) return false;
      const rest = aclCode.slice(start);
      const endIdx = rest.indexOf(String.fromCharCode(10) + "    }" + String.fromCharCode(10));
      const body = endIdx > 0 ? rest.slice(0, endIdx) : rest;
      return !body.includes('REVOKE_ACCESS');
    })(),
  ],
];
for (const [n, pass] of revokeChecks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G11 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
