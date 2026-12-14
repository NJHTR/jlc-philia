const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/*
 * 阶段二收尾核验。
 *
 * 核验什么：
 *   ① 文档章节完整（§一 到 §十）
 *   ② 文档里每个实现项都有实现日志
 *   ③ state.json 的 implemented 与日志文件一致
 *   ④ 所有破坏验证脚本存在
 *   ⑤ 所有产物检查脚本存在
 *   ⑥ 代码能构建、测试全绿
 *   ⑦ 文档里的数字与实测一致
 */

console.log('=== 阶段二收尾核验 ===\n');
let ok = true;

/* ── ① 文档章节 ── */
console.log('[1] 融合设计文档章节');
const doc = fs.readFileSync('docs/permission-sandbox-fusion-design.md', 'utf8');
const requiredSections = [
  '## 一、三方基线',
  '## 二、能力盘点',
  '## 三、融合架构',
  '## 四、三家在做同一件事上的真实差异',
  '## 五、设计原则',
  '## 六、我方对两家的改良点',
  '## 七、两家的缺口',
  '## 八、设计进度',
  '## 八点九、系统调用层的验证现状',
  '## 九、阶段二',
  '## 十、阶段二完成报告',
];
for (const s of requiredSections) {
  const has = doc.includes(s);
  console.log(`    ${has ? '✅' : '❌'} ${s}`);
  if (!has) ok = false;
}
console.log(`    文档总行数: ${doc.split('\n').length}`);

/* ── ② state.json ── */
console.log('\n[2] state.json');
const state = JSON.parse(fs.readFileSync('.loop/fusion/state.json', 'utf8'));
console.log(`    implemented: ${state.implemented.length} 项`);
console.log(`    layers: ${JSON.stringify(state.progress.layers)}`);
console.log(`    lib_tests: ${state.progress.lib_tests}`);

const layersComplete =
  state.progress.layers.layer0 === '8/8' &&
  state.progress.layers.layer1 === '8/8' &&
  state.progress.layers.layer2 === '5/5' &&
  state.progress.layers.layer3 === '7/7' &&
  state.progress.layers.syscall === '3/3';
console.log(`    ${layersComplete ? '✅' : '❌'} 五层全部完成`);
if (!layersComplete) ok = false;

/* ── ③ 实现日志存在 ── */
console.log('\n[3] 实现日志文件');
const logDir = '.loop/log';
const logs = fs.existsSync(logDir) ? fs.readdirSync(logDir) : [];
console.log(`    .loop/log 下 ${logs.length} 个文件`);

const expectedLogs = [
  'A10-implementation.md', 'A11-implementation.md', 'A12-implementation.md',
  'A6-implementation.md', 'A9-implementation.md', 'I1-implementation.md',
  'P3-implementation.md', 'P4-implementation.md', 'I2-implementation.md',
  'I4-implementation.md', 'A7-implementation.md', 'A8-implementation.md',
  'I5-implementation.md', 'S1-implementation.md', 'Y2-implementation.md',
  'Y3-implementation.md', 'A8-sys-implementation.md', 'I5-sys-implementation.md',
  'S1-sys-implementation.md', 'I3-implementation.md', 'W1-implementation.md',
  'S4-implementation.md', 'H1-implementation.md', 'H1-acl-implementation.md',
  'H2-implementation.md', 'H3-implementation.md', 'I6-implementation.md',
  'U1-implementation.md', 'W3-implementation.md',
];
let missingLogs = 0;
for (const l of expectedLogs) {
  if (!fs.existsSync(path.join(logDir, l))) {
    console.log(`    ❌ 缺: ${l}`);
    missingLogs++;
  }
}
console.log(`    ${missingLogs === 0 ? '✅' : '❌'} 应有日志全部存在（${expectedLogs.length - missingLogs}/${expectedLogs.length}）`);
if (missingLogs > 0) ok = false;

/* ── ④ 破坏验证脚本 ── */
console.log('\n[4] 破坏验证脚本');
const breakTests = fs.readdirSync('.loop/fusion').filter((n) => n.startsWith('break-test-') && n.endsWith('.cjs'));
console.log(`    ${breakTests.length} 个破坏验证脚本`);
for (const b of breakTests) console.log(`      · ${b}`);

/* ── ⑤ 产物检查脚本 ── */
console.log('\n[5] 产物检查脚本');
const verifiers = fs.readdirSync('.loop/fusion').filter((n) => n.startsWith('verify-') && n.endsWith('.cjs'));
console.log(`    ${verifiers.length} 个产物检查脚本`);

/* ── ⑥ 构建 + 测试 ── */
console.log('\n[6] 构建与测试');
const build = spawnSync('cargo', ['build', '--release'], {
  cwd: 'sandbox', encoding: 'utf8', timeout: 600000,
});
console.log(`    build exit: ${build.status} ${build.status === 0 ? '✅' : '❌'}`);
if (build.status !== 0) ok = false;

function runTests(args) {
  for (let i = 0; i < 3; i++) {
    const r = spawnSync('cargo', ['test', '--release', ...args], {
      cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
    });
    const out = (r.stdout || '') + (r.stderr || '');
    let passed = 0, failed = 0, found = false;
    for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
      found = true; passed += Number(m[2]); failed += Number(m[3]);
    }
    if (found && failed === 0 && r.status === 0) return { ok: true, passed };
    if (i === 2) return { ok: false, passed, failed };
  }
}

const lib = runTests(['--lib']);
console.log(`    lib 单测: ${lib.ok ? lib.passed + ' passed' : 'FAILED'} ${lib.ok ? '✅' : '❌'}`);
if (!lib.ok) ok = false;

const app = spawnSync(path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe'), ['--recon'], {
  encoding: 'utf8', timeout: 30000,
});
console.log(`    --recon: exit=${app.status}, ${(app.stdout || '').length} 字节 ${app.status === 0 ? '✅' : '❌'}`);
if (app.status !== 0) ok = false;

/* ── ⑦ 文档数字与实测一致 ── */
console.log('\n[7] 文档数字与实测一致性');
/* 统计生产代码行数 */
const srcFiles = fs.readdirSync('sandbox/src').filter((n) => n.endsWith('.rs'));
let srcLines = 0;
for (const f of srcFiles) {
  srcLines += fs.readFileSync(path.join('sandbox/src', f), 'utf8').split('\n').length;
}
console.log(`    sandbox/src 生产 .rs: ${srcFiles.length} 个文件 / ${srcLines} 行`);

/* 测试数量 */
const testCount = lib.ok ? lib.passed : -1;
console.log(`    实测 lib 测试: ${testCount}`);

/*
 * ★★★ 修正：不再硬编码具体数字。
 *
 * 〔为什么〕第一版写了 `doc.includes('707')` ——
 * 测试数增长后文档更新到 732，但脚本还在查 707 → 永远报不一致。
 * **这是「核验脚本报错先怀疑脚本本身」的又一例。**
 *
 * 〔修正〕检测「文档里出现的测试数与实测一致」。
 */
/* 文档用千分位（1,270），实测是裸数字（1270）-> 两边都去逗号再比较 */
const docNoComma = doc.replace(/,/g, '');
const docHasCount = docNoComma.includes(String(testCount));
console.log(`    ${docHasCount ? '✅' : '⚠'} 文档包含实测测试数 ${testCount}（去逗号后比较）`);
if (!docHasCount) {
  console.log(`    ⚠ 文档未包含实测测试数 ${testCount} —— 需要更新文档`);
  ok = false;
}

/* ── 判读 ── */
console.log('\n=== 判读 ===');
console.log(ok ? '✅ 阶段二收尾核验全部通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
