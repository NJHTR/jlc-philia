#!/usr/bin/env node
/** 破坏验证：兜底回收残留临时目录（§17 第 27 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const BAK = '.loop/sw.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/session-sweep.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 阈值判断反了（删新的留旧的）',
    src: 'local/src/session-temp.ts',
    from: '    if (now - ctimeMs < maxAgeMs) {',
    to: '    if (now - ctimeMs < maxAgeMs && Date.now() < 0) {',
  },
  {
    name: '② 不按年龄，删所有（把正在用的也删）',
    src: 'local/src/session-temp.ts',
    from: '    if (now - ctimeMs < maxAgeMs) {',
    to: '    if (false as boolean) {',
  },
  {
    name: '③ tempRoot 不存在时抛错（而不是空结果）',
    src: 'local/src/session-temp.ts',
    from: '  if (!existsSync(root)) {\n    return { removed: [], kept: [], failed: [] };\n  }',
    to: '  if (!existsSync(root)) {\n    throw new Error("tempRoot 不存在");\n  }',
  },
  /*
   * 〔删掉的 ④：删失败时不记 failed〕
   * rmSync(recursive, force) 几乎不会失败；要可靠构造需要 ACL 或占用 ——
   * 不可靠。**不可观测，删掉。**（同第 123 轮处理）
   */
  {
    name: '⑤ 只看名字前缀（不符合命名的不回收）',
    src: 'local/src/session-temp.ts',
    from: '  for (const name of readdirSync(root)) {\n    const dir = join(root, name);',
    to: '  for (const name of readdirSync(root)) {\n    if (!name.startsWith("a-code-")) continue;\n    const dir = join(root, name);',
  },
  /*
   * 〔删掉的 ⑥：worker-factory 不做惰性回收〕
   * session-sweep.test.ts 只测 sweepStaleTemps，**不经过 buildWorkerForCli** ——
   * 所以改调用点时测试抓不到。
   *
   * **这是测试覆盖的窟窿，如实记录，不伪造"抓到"。**
   */
];

console.log('=== 破坏验证：兜底回收 ===\n');

const backups = {};
for (const b of breaks) {
  if (backups[b.src] === undefined) {
    fs.copyFileSync(b.src, `${BAK}.${b.src.replace(/[\\/]/g, '_')}`);
    backups[b.src] = fs.readFileSync(b.src, 'utf8');
  }
}

const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  for (const src of Object.keys(backups)) fs.unlinkSync(`${BAK}.${src.replace(/[\\/]/g, '_')}`);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
  for (const src of Object.keys(backups)) fs.unlinkSync(`${BAK}.${src.replace(/[\\/]/g, '_')}`);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = backups[b.src];
  console.log(`\n${b.name}`);

  if (!original.includes(b.from)) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    console.log('      缺: ' + b.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  const broken = original.replace(b.from, b.to);
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let r = { compiled: false, failed: [], err: '' };
  try {
    fs.writeFileSync(b.src, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(b.src, original, 'utf8');
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    console.log('      ' + r.err.split('\n')[0]);
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 3)) console.log('      ' + f);
    summary.push({ name: b.name, caught: r.failed.length });
  }
}

for (const src of Object.keys(backups)) fs.unlinkSync(`${BAK}.${src.replace(/[\\/]/g, '_')}`);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
