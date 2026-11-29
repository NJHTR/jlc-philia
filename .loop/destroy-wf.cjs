#!/usr/bin/env node
/** 破坏验证：buildRunCommand 装配（§17 第 24 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/worker-factory.ts';
const BAK = '.loop/wf.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/worker-factory-run.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① read-only 也挂 run_command（不该有执行能力）',
    from: "  if (writeScope !== 'workspace' || workspaceRoot === null) return null;",
    to: '  if (workspaceRoot === null) return null;',
  },
  {
    name: '② 不建临时目录就用',
    from: '  const tempDir = tempResult.value.path;',
    to: "  const tempDir = join(root, 'sandbox-tmp');",
  },
  {
    /*
     * 〔为什么换写法〕
     * 原来引用 `tpl0`（不存在）→ 编译失败。
     * 改成：template 为 null 时**直接不带沙箱跑**（backend none）。
     * 这正是"违反不变式 1"的形态。
     */
    name: '③ 沙箱不可用时降级到无沙箱（违反不变式 1）',
    from: "        throw new Error('沙箱策略尚未就绪 —— 请重试这条命令');",
    to: [
      '        return {',
      "          program: argv[0] ?? '',",
      '          args: argv.slice(1),',
      '          cwd: workspaceRoot,',
      "          env: { ...process.env } as Record<string, string>,",
      "          backend: 'none' as const,",
      "          enforcement: 'partial' as const,",
      "          pidTreeCleanup: 'none' as const,",
      "          mode: 'workspace-write' as const,",
      '        };',
    ].join('\n'),
  },
  /*
   * 〔删掉的 ④：不传 tempDir 给工具〕
   * 工具内部对 undefined 有兜底（`...(deps.tempDir !== undefined ? ...)`），
   * 所以行为不变 → **不可观测**。
   */
  /*
   * 〔删掉的 ⑤：临时目录建失败也挂工具〕
   * mkdirSync 几乎不会失败，测试无法可靠构造那条路径 → **不可观测**。
   */
];

console.log('=== 破坏验证：buildRunCommand 装配 ===\n');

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
  if (broken === original) {
    console.log('  ✗ 破坏后文本未变 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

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
    if (r.failed.length > 3) console.log(`      …还有 ${r.failed.length - 3} 条`);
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
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
