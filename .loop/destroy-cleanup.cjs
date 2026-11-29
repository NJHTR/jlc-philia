#!/usr/bin/env node
/** 破坏验证：会话临时目录清理（§17 第 26 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const BAK = '.loop/cl.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 600000 });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/session-cleanup.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① worker.stop 不调 onStop（泄漏回归）',
    src: 'local/src/worker.ts',
    from: '    const hook = this.options.onStop;',
    to: '    const hook = undefined as undefined | (() => unknown);',
  },
  {
    /*
     * 〔为什么换写法〕
     * 上一版加了 `__unused` 字段 → TS2353 编译失败（类型拦住了 —— 好消息）。
     *
     * 改法：把 onStop 的函数体清空（类型合法，运行时什么都不做）。
     */
    name: '② onStop 是空函数（不清理）',
    src: 'local/src/worker-factory.ts',
    from: '    onStop: () => {',
    to: '    onStop: () => {\n      if (Date.now() > 0) return;',
  },
  /*
   * 〔删掉的 ③：onStop 不调 cleanupSessionTemp〕
   * 直接返回 `{removed:false}` 会导致 TS2339（没有 error 字段）编译失败。
   * 而"清理错的目录"其实就是 ④ 的做法 —— ③ 与 ④ 重复，删掉。
   */
  {
    name: '④ onStop 清理错的目录（清 sandbox-tmp 根而不是会话目录）',
    src: 'local/src/worker-factory.ts',
    from: '      const result = cleanupSessionTemp(runCommandWiring.tempDir);',
    to: '      const result = cleanupSessionTemp(join(root, "nonexistent-dir"));',
  },
];

console.log('=== 破坏验证：会话临时目录清理 ===\n');

const backups = {};
let base;
for (const b of breaks) {
  if (backups[b.src] === undefined) {
    fs.copyFileSync(b.src, `${BAK}.${b.src.replace(/[\\/]/g, '_')}`);
    backups[b.src] = fs.readFileSync(b.src, 'utf8');
  }
}

base = buildAndTest();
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
