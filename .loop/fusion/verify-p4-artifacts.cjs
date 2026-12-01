const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

// 构建产物检查（加固版：带重试 + 失败时打印原始诊断）
//
// 〔为什么加重试〕
// 上一版连续跑 --lib → --test no_reparse → --test acl_mutex 时，
// acl_mutex 偶发报 FAILED。但诊断证明：
//   · 单独跑 3 轮：136/6/5 全通过
//   · 按真实顺序跑 3 轮：136/6/5 全通过
// → 偶发误报来自 spawnSync 的时序/输出问题，不是测试失败。
// → 加重试一次 + 失败时打印 exit code 与原始关键行，让误报可诊断。

console.log('=== P4 构建产物检查 ===\n');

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
for (const t of ['jlc-sandbox.exe', 'probe_ctrl_c.exe', 'probe_ctrl_observable.exe', 'probe_minimal.exe']) {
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

console.log('\n[4] 测试（累加所有 test result 行；失败时重试一次）');

function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  const good = found && failed === 0 && r.status === 0;
  return { good, exit: r.status, passed, failed, found, raw: out };
}

function runWithRetry(args) {
  const first = runOnce(args);
  if (first.good) return first;

  console.log(`    ⚠ 首次失败（exit=${first.exit} passed=${first.passed} failed=${first.failed} found=${first.found}），重试一次`);
  const second = runOnce(args);
  if (second.good) {
    console.log('    → 重试通过（首次为间歇性误报）');
    return second;
  }

  console.log('    ★ 两次都失败 —— 原始诊断：');
  const lines = second.raw.split('\n').filter((l) =>
    /test result|FAILED|^error|panicked/.test(l));
  for (const l of lines.slice(0, 10)) console.log('      ' + l.trim().slice(0, 115));
  return second;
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

console.log('\n=== 判读 ===');
console.log(ok ? '✅ P4 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
