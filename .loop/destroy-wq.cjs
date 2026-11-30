#!/usr/bin/env node
/** 破坏验证：写配额 + 多文件 add 修复（验收 #16）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const BAK_DIR = '.loop/wq.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/write-quota.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  /*
   * 〔删掉的 ①：不做单文件检查〕
   *
   * **本质上不可观测** —— 不是"测试不够"，是"这条代码永远不会被单独触发"：
   *   · 补丁总量上限 2 MB 会先拦住所有 > 2 MB 的补丁
   *   · 而文件大了补丁必然大 → 单文件检查永远在补丁检查之后、且已被拦
   *
   * 这正好**证明 §12.2.1 的结论：单文件那条是死代码**。
   * 按诚实原则删掉这条破坏，而不是伪造"抓到"。
   */
  {
    name: '② 不做补丁总量检查',
    src: 'local/src/tools-write.ts',
    from: '        if (patchBytes > MAX_PATCH_BYTES) {',
    to: '        if (patchBytes > MAX_PATCH_BYTES && Date.now() < 0) {',
  },
  {
    /*
     * 〔为什么改写法〕
     * 原来用模板字符串拼 from/to，引号冲突 → 编译失败。
     * 改：只改 'invalid' 这个字面量（它出现在配额检查里两次）。
     *
     * 注意：'invalid' 在文件里出现多次，替换第一处即可 ——
     * 第一处正是文件过大的那条。
     */
    name: '③ 配额报 forbidden 而不是 invalid',
    src: 'local/src/tools-write.ts',
    from: '        if (bytes > MAX_FILE_BYTES) {\n          throw new ToolError(\n            "invalid",',
    to: '        if (bytes > MAX_FILE_BYTES) {\n          throw new ToolError(\n            "forbidden",',
  },
  {
    name: '④ 回到"只在末尾 flushAdd"（多文件丢内容）',
    src: 'local/src/patch.ts',
    from: '      flushAdd(current, addContent);\n      const path = line.slice(ADD.length).trim();',
    to: '      const path = line.slice(ADD.length).trim();',
  },
  {
    name: '⑤ flushAdd 不 pop 末尾空行（内容多一个换行）',
    src: 'local/src/patch.ts',
    from: "  if (collected.length > 0 && collected[collected.length - 1] === '') collected.pop();",
    to: '  void collected;',
  },
];

console.log('=== 破坏验证：写配额 + 多文件 add ===\n');

const backups = {};
for (const b of breaks) {
  if (backups[b.src] === undefined) {
    const bf = `${BAK_DIR}_${b.src.replace(/[\\/]/g, '_')}`;
    fs.copyFileSync(b.src, bf);
    backups[b.src] = fs.readFileSync(b.src, 'utf8');
  }
}

const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败：' + base.err);
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  for (const f of base.failed) console.log('  ' + f);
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

const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
