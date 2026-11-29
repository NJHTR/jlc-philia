#!/usr/bin/env node
/** 破坏验证：run_command 工具（§17 第 22 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/tools-run.ts';
const BAK = '.loop/tools-run.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/tools-run.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 不调 confine（绕过沙箱）',
    from: '        deps.confine !== undefined',
    to: '        deps.confine !== undefined && Date.now() < 0',
  },
  /*
   * 〔删掉的 ②：不传 tempDir〕
   * 不可观测：工具内部那个 tempDir 只在"没有 confine"的分支走到，
   * 而测试全部走"有 confine"。按诚实原则删掉。
   */
  {
    name: '③ 不校验 cwd 越界',
    from: '  if (target !== base && !target.startsWith(base + sep)) {',
    to: '  if (target !== base && !target.startsWith(base + sep) && Date.now() < 0) {',
  },
  {
    /*
     * 〔为什么打两层〕
     * `C:\Windows` 既被"绝对路径检查"拦，也被"越界检查"拦。
     * 只破坏一层，另一层还在挡 → 抓不到。
     */
    name: '④ 两层 cwd 检查都失效',
    edits: [
      {
        from: "  if (requested.startsWith('/') || /^[a-zA-Z]:/.test(requested)) {",
        to: '  if (requested.startsWith(`/never`)) {',
      },
      {
        from: '  if (target !== base && !target.startsWith(base + sep)) {',
        to: '  if (target !== base && !target.startsWith(base + sep) && Date.now() < 0) {',
      },
    ],
  },
  /*
   * 〔删掉的 ⑤：没有工作区授权时放行〕
   * 编译失败，且**不可观测**：把这里的 null 检查改成恒假后，
   * 下面的 resolveCwd 仍会检查 null 并抛错 —— 两层保护。
   * 删掉；工作区检查有两层本身是好事。
   */
  /*
   * 〔删掉的 ⑥：exitCode 用 0 代替 null〕
   * **不可观测**：实测命令不存在时沙箱返回 **125**（不是 null），
   * 所以 `?? 0` 根本不触发。`?? -1` 是防御性代码，当前路径走不到。
   * 删掉 —— 但保留那行代码（将来 spawn 真的失败时它有用）。
   */
];

console.log('=== 破坏验证：run_command 工具 ===\n');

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

  const edits = b.edits || [{ from: b.from, to: b.to }];
  const missing = edits.filter((e) => !original.includes(e.from));
  if (missing.length > 0) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    for (const m of missing) console.log('      缺: ' + m.from.trim().slice(0, 60));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  let broken = original;
  for (const e of edits) broken = broken.replace(e.from, e.to);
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
