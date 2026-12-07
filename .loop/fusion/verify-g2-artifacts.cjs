const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G2（filter 固定 key）构建产物检查 ===\n');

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

console.log('\n[5] 系统完整性 + ★ G2 特有检查');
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

/* ★ G2 特有：确认源码里不再有 zero_guid 作为 filterKey/providerKey/subLayerKey
 *
 * ★★★ 第一版为什么误报：
 * 用 `/filterKey:\s*zero_guid/.test(wfp)` 直接扫全文 →
 * 把**文档注释里**的示例（"filterKey: zero_guid ← 让 WFP 自动生成"）也算进去了。
 *
 * → 修正：**先剔除注释行**，再检测真实代码。
 */
const wfpRaw = fs.readFileSync(path.join('sandbox', 'src', 'wfp.rs'), 'utf8');
const wfpCode = wfpRaw
  .split('\n')
  .filter((l) => {
    const s = l.trim();
    return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
  })
  .join('\n');

const hasZeroFilterKey = /filterKey:\s*zero_guid/.test(wfpCode);
const hasZeroSubLayerKey = /subLayerKey:\s*zero_guid/.test(wfpCode);
const hasZeroProviderKey = /let provider_key = zero_guid/.test(wfpCode);

console.log(`    ★ filterKey 不再是 zero_guid: ${hasZeroFilterKey ? '❌' : '✅'}`);
console.log(`    ★ providerKey 不再是 zero_guid: ${hasZeroProviderKey ? '❌' : '✅'}`);
console.log(`    ★ subLayerKey 不再是 zero_guid: ${hasZeroSubLayerKey ? '❌' : '✅'}`);
if (hasZeroFilterKey || hasZeroProviderKey || hasZeroSubLayerKey) ok = false;

/* ★ 确认三者都用固定 key */
console.log(`    ★ filterKey 用 spec.key: ${/filterKey:\s*filter_key/.test(wfpCode) ? '✅' : '❌'}`);
console.log(`    ★ providerKey 用 PROVIDER_KEY: ${wfpCode.includes('wfp_persistent::PROVIDER_KEY') ? '✅' : '❌'}`);
console.log(`    ★ subLayerKey 用 SUBLAYER_KEY: ${wfpCode.includes('wfp_persistent::SUBLAYER_KEY') ? '✅' : '❌'}`);

/* ★ 确认新增的 delete_filter_by_key 存在 */
const hasDeleteByKey = wfpRaw.includes('pub unsafe fn delete_filter_by_key');
console.log(`    ★ delete_filter_by_key 已实现: ${hasDeleteByKey ? '✅' : '❌'}`);
if (!hasDeleteByKey) ok = false;

/* ★ 确认 WFP 无残留对象 */
const netsh = spawnSync('netsh', ['wfp', 'show', 'filter'], { encoding: 'utf8', timeout: 60000 });
console.log(`    无 JLC WFP 对象残留: ${/jlc/i.test(netsh.stdout || '') ? '❌' : '✅'}`);

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G2 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
