#!/usr/bin/env node
/** 破坏验证：生产闸门（§17 第 29 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/pre-execute.ts';
const BAK = '.loop/pe.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/pre-execute.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 只检查第一个路径（漏掉后面的）',
    from: '    for (const p of intent.writePaths ?? []) {',
    to: '    for (const p of (intent.writePaths ?? []).slice(0, 1)) {',
  },
  {
    /*
     * 〔为什么改写法〕
     * 原来 `kind: 'allow' as const` 在单引号 JS 字符串里引号冲突 → TS1005。
     *
     * 改法：让 toolOnly 那次 checkAction **传一个不存在的 tool**
     * —— 于是它永远返回 allow（因为 denyTools 里没有那个名字）。
     * 类型合法、行为等价于"不检查工具维度"。
     */
    name: '② 不做工具级三态（查了一个不存在的工具）',
    from: '      tool: def.name,\n    });',
    to: "      tool: '__never_matches__',\n    });",
  },
  {
    name: '③ 提取器抛错时放行（静默放过）',
    from: "        return {\n          kind: 'deny',",
    to: "        return {\n          kind: 'allow',",
  },
  {
    name: '④ 不做路径检查（denyWrite 失效）',
    from: '    for (const p of intent.writePaths ?? []) {',
    to: '    for (const p of [] as string[]) {',
  },
  {
    name: '⑤ 不做命令检查（白名单失效）',
    from: '    if (intent.argv !== undefined) {',
    to: '    if (intent.argv !== undefined && Date.now() < 0) {',
  },
  {
    name: '⑥ 提取器只看 Update 不看 Add',
    from: '    const m = /^\\*\\*\\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim());',
    to: '    const m = /^\\*\\*\\* Update File: (.+)$/.exec(line.trim());',
  },
];

console.log('=== 破坏验证：生产闸门 ===\n');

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
