const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== A9 构建产物检查 ===\n');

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
for (const t of ['jlc-sandbox.exe', 'probe_mutex_semantics.exe', 'probe_mutex_release.exe']) {
  const p = path.join('sandbox', 'target', 'release', t);
  if (!fs.existsSync(p)) { console.log(`    ❌ ${t} 不存在`); ok = false; continue; }
  console.log(`    ✅ ${t} (${(fs.statSync(p).size / 1024).toFixed(0)} KB)`);
}

console.log('\n[3] 可运行性');
const run = spawnSync(path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe'), ['--recon'], {
  encoding: 'utf8', timeout: 30000,
});
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status}, ${(run.stdout || '').length} 字节 → ${ran ? '✅' : '❌'}`);
if (!ran) ok = false;

console.log('\n[4] 测试');
function runT(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  return (r.stdout || '') + (r.stderr || '');
}
const libOut = runT(['--lib']);
const integOut1 = runT(['--test', 'no_reparse']);
const integOut2 = runT(['--test', 'acl_mutex']);

// ★ 累加所有 test result 行 —— 子进程会打印自己的 test result，
// 只取第一个会严重少报（实测：acl_mutex 显示 1 passed，实际 4）。
function sumResults(out) {
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true;
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  return found && failed === 0 ? passed : null;
}

const libN = sumResults(libOut);
const i1 = sumResults(integOut1);
const i2 = sumResults(integOut2);

console.log(`    lib 单测: ${libN !== null ? libN + ' passed' : 'FAILED'} ${libN !== null ? '✅' : '❌'}`);
console.log(`    no_reparse 集成: ${i1 !== null ? i1 + ' passed' : 'FAILED'} ${i1 !== null ? '✅' : '❌'}`);
console.log(`    acl_mutex 集成: ${i2 !== null ? i2 + ' passed' : 'FAILED'} ${i2 !== null ? '✅' : '❌'}`);
if (libN === null || i1 === null || i2 === null) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ A9 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
