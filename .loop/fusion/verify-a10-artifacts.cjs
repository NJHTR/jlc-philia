const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/*
 * A10 构建产物检查 + 集成验证
 *
 * 〔为什么需要〕
 * 测试通过 ≠ 产物正确。
 * 必须验证：
 *   ① cargo build --release 成功
 *   ② 产物文件存在且有合理大小
 *   ③ 产物能运行（不是坏的可执行文件）
 */

console.log('=== A10 构建产物检查 ===\n');

/* ① 构建 */
console.log('[1] cargo build --release');
const build = spawnSync('cargo', ['build', '--release'], {
  cwd: 'sandbox',
  encoding: 'utf8',
  timeout: 600000,
});
const buildOut = (build.stdout || '') + (build.stderr || '');
const warnings = (buildOut.match(/^warning: /gm) || []).length;
console.log('    exit:', build.status, '| 警告:', warnings);
if (build.status !== 0) {
  console.log('    ✗ 构建失败');
  process.exitCode = 1;
  process.exit(1);
}
console.log('    ✅ 构建成功');

/* ② 产物检查 */
console.log('\n[2] 产物检查');
const targets = [
  { name: 'jlc-sandbox.exe', desc: '主程序' },
  { name: 'probe_abs_check.exe', desc: '盘符相对路径探针' },
];
let ok = true;
for (const t of targets) {
  const p = path.join('sandbox', 'target', 'release', t.name);
  if (!fs.existsSync(p)) {
    console.log(`    ✗ ${t.name} 不存在（${t.desc}）`);
    ok = false;
    continue;
  }
  const size = fs.statSync(p).size;
  const okSize = size > 100 * 1024;   // 至少 100KB
  console.log(`    ${okSize ? '✅' : '❌'} ${t.name} (${(size / 1024).toFixed(0)} KB) — ${t.desc}`);
  if (!okSize) ok = false;
}

/* ③ 产物可运行 */
console.log('\n[3] 产物可运行性');
const run = spawnSync(path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe'), ['--recon'], {
  encoding: 'utf8',
  timeout: 30000,
});
const ran = run.status !== null && (run.stdout || '').length > 0;
console.log(`    jlc-sandbox --recon: exit=${run.status}, 输出 ${(run.stdout || '').length} 字节 → ${ran ? '✅' : '❌'}`);
if (!ran) ok = false;

/* ④ 最终测试确认 */
console.log('\n[4] 最终测试确认');
const lib = spawnSync('cargo', ['test', '--release', '--lib'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
});
const integ = spawnSync('cargo', ['test', '--release', '--test', 'no_reparse'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
});
const libM = /test result: ok\. (\d+) passed/.exec(lib.stdout || '');
const integM = /test result: ok\. (\d+) passed/.exec(integ.stdout || '');
console.log(`    lib 单测: ${libM ? libM[1] + ' passed' : 'FAILED'} → ${libM ? '✅' : '❌'}`);
console.log(`    集成测试: ${integM ? integM[1] + ' passed' : 'FAILED'} → ${integM ? '✅' : '❌'}`);
if (!libM || !integM) ok = false;

console.log('\n=== 判读 ===');
if (ok) {
  console.log('✅ A10 构建产物检查通过：构建成功、产物存在、可运行、测试全绿。');
} else {
  console.log('❌ 有检查项失败。');
  process.exitCode = 1;
}
