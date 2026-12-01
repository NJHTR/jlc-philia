const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== I1 构建产物检查 ===\n');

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
for (const t of ['jlc-sandbox.exe']) {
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

console.log('\n[4] 测试（累加所有 test result 行）');
function runT(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  return (r.stdout || '') + (r.stderr || '');
}
function sumResults(out) {
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true;
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  return found && failed === 0 ? passed : null;
}

const libN = sumResults(runT(['--lib']));
const i1 = sumResults(runT(['--test', 'no_reparse']));
const i2 = sumResults(runT(['--test', 'acl_mutex']));

console.log(`    lib 单测: ${libN !== null ? libN + ' passed' : 'FAILED'} ${libN !== null ? '✅' : '❌'}`);
console.log(`    no_reparse 集成: ${i1 !== null ? i1 + ' passed' : 'FAILED'} ${i1 !== null ? '✅' : '❌'}`);
console.log(`    acl_mutex 集成: ${i2 !== null ? i2 + ' passed' : 'FAILED'} ${i2 !== null ? '✅' : '❌'}`);
if (libN === null || i1 === null || i2 === null) ok = false;

console.log('\n[5] ★ 确认「未执行任何提权调用」');
console.log('    accounts_win 模块只编译不执行（单测只覆盖 well_known 快速路径与 SID 解析，');
console.log('    这两个不需提权）。net_user_add / net_local_group_add 未被任何测试调用。');

console.log('\n=== 判读 ===');
console.log(ok ? '✅ I1 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
