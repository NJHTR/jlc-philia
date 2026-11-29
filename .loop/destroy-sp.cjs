#!/usr/bin/env node
/** 破坏验证：SandboxProvider 实现（§17 第 23 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-provider.ts';
const BAK = '.loop/sp.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/sandbox-provider.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  /*
   * 〔①② 为什么改成"绕类型"的写法〕
   * 直接改字段名会编译失败 —— TS2561/TS2353，因为 RustPolicy 类型不允许。
   * **这其实是好消息**：类型把跨语言契约错误拦在编译期。
   *
   * 但要验证"运行时真的会有问题"，需要在类型之外造：
   * 用 JSON.stringify 的 replacer 改键名。
   */
  {
    name: '① 序列化时把 workspace 改成 workspaceRoot（绕类型）',
    from: '    writeFileSync(policyPath, JSON.stringify(rustPolicy, null, 2), \'utf8\');',
    to: [
      '    const mangled = JSON.stringify(rustPolicy, null, 2).replace(',
      '      /"workspace":/g,',
      '      \'"workspaceRoot":\',',
      '    );',
      '    writeFileSync(policyPath, mangled, \'utf8\');',
    ].join('\n'),
  },
  {
    name: '② 序列化时把 write_scope 改成 mode（绕类型）',
    from: '    writeFileSync(policyPath, JSON.stringify(rustPolicy, null, 2), \'utf8\');',
    to: [
      '    const mangled = JSON.stringify(rustPolicy, null, 2).replace(',
      '      /"write_scope":/g,',
      '      \'"mode":\',',
      '    );',
      '    writeFileSync(policyPath, mangled, \'utf8\');',
    ].join('\n'),
  },
  {
    name: '③ read-only 映射成 read-only（值域错）',
    from: "    case 'read-only':\n      return 'none';",
    to: "    case 'read-only':\n      return 'read-only';",
  },
  {
    name: '④ danger-full-access 返回 fs（危险默认）',
    from: "      throw new Error(\n        'danger-full-access 不应被包装 —— 它不经过沙箱。若看到这条，说明调用方忘了分支。',\n      );",
    to: "      return 'fs';",
  },
  {
    name: '⑤ 多个额外根静默丢弃（不报错）',
    from: '  if (extras.length > 1) {',
    to: '  if (extras.length > 99) {',
  },
  {
    name: '⑥ exe 不存在时不抛错（静默无隔离）',
    from: '    if (!existsSync(this.exePath)) {',
    to: '    if (!existsSync(this.exePath) && Date.now() < 0) {',
  },
  {
    name: '⑦ 并发 confine 共用同一个 policy 文件名',
    from: '        return `${process.pid}-${Date.now()}-${this.counter}`;',
    to: "        return 'fixed';",
  },
  {
    name: '⑧ danger-full-access 也包装（应不包装）',
    from: "    if (policy.mode === 'danger-full-access') {",
    to: "    if (policy.mode === 'danger-full-access' && Date.now() < 0) {",
  },
  {
    name: '⑨ probe 恒为 true',
    from: '    return existsSync(this.exePath);',
    to: '    return true;',
  },
  {
    name: '⑩ policyWithTemp 覆盖已有可写根',
    from: '    extraWritableRoots: [...(base.extraWritableRoots ?? []), tempDir],',
    to: '    extraWritableRoots: [tempDir],',
  },
];

console.log('=== 破坏验证：SandboxProvider ===\n');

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
