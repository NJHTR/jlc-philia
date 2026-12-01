const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== A6 构建产物检查 ===\n');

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
for (const t of ['jlc-sandbox.exe', 'probe_standard_filters.exe', 'probe_overrides_vs_filters.exe']) {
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
const lib = spawnSync('cargo', ['test', '--release', '--lib'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
});
const integ = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
});
const libM = /test result: ok\. (\d+) passed; 0 failed/.exec(lib.stdout || '');
const integM = /test result: ok\. (\d+) passed; 0 failed/.exec(integ.stdout || '');
console.log(`    lib 单测: ${libM ? libM[1] + ' passed' : 'FAILED'} ${libM ? '✅' : '❌'}`);
console.log(`    集成测试: ${integM ? integM[1] + ' passed' : 'FAILED'} ${integM ? '✅' : '❌'}`);
if (!libM || !integM) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ A6 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
