#!/usr/bin/env node
/** 破坏验证：读侧硬链接检查（§17 第 40 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/tools-fs.ts';
const BAK = '.loop/rh.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/read-hardlink.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① resolveInWorkspace 不检查硬链接',
    from: '  rejectHardlink(target, requested);',
    to: '  void rejectHardlink;',
  },
  {
    name: '② grep 遍历时不查 nlink（最隐蔽的绕过）',
    from: '          if (nlink > 1) continue;',
    to: '          if (nlink > 1 && Date.now() < 0) continue;',
  },
  {
    name: '③ 阈值写成 > 1 的反面（> 0，误伤所有文件）',
    from: '  if (st.nlink > 1) {',
    to: '  if (st.nlink > 0) {',
  },
  {
    name: '④ 不存在时也抛错（错误码从 not_found 变 forbidden）',
    from: '    return;\n  }\n  if (st.nlink > 1) {',
    to: '    throw new ToolError(\'forbidden\', \'x\');\n  }\n  if (st.nlink > 1) {',
  },
  {
    name: '⑤ grep 的 nlink 取自错的字段（永远 1）',
    from: '            nlink = st.nlink;',
    to: '            nlink = 1;',
  },
];

console.log('=== 破坏验证：读侧硬链接 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  fs.unlinkSync(BAK);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
  fs.copyFileSync(BAK, SRC);
  fs.unlinkSync(BAK);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = fs.readFileSync(BAK, 'utf8');
  console.log(`\n${b.name}`);

  if (!original.includes(b.from)) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    console.log('      缺: ' + b.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  const broken = original.replace(b.from, b.to);
  let r = { compiled: false, failed: [], err: '' };
  try {
    fs.writeFileSync(SRC, broken, 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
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

fs.unlinkSync(BAK);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
