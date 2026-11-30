#!/usr/bin/env node
/** 破坏验证：工作区命令白名单（§17 第 30 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/workspace.ts';
const BAK = '.loop/wsr.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/workspace-command-rules.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 加载时不校验规则（非法规则静默接受）',
    from: '        const bad = validateCommandRule(rule);',
    to: '        const bad = null as string | null;\n        void validateCommandRule;',
  },
  {
    name: '② 写入时不校验规则',
    from: '    const bad = validateCommandRule(rule);',
    to: '    const bad = null as string | null;\n    void validateCommandRule;',
  },
  {
    name: '③ 不持久化 allowCommands',
    from: "    if (options.allowCommands !== undefined) entry.allowCommands = options.allowCommands;",
    to: '    void options;',
  },
  {
    name: '④ 不持久化 allowCommandRules',
    from: "    if (options.allowCommandRules !== undefined) {\n      entry.allowCommandRules = validateRulesOrThrow(options.allowCommandRules, name);\n    }",
    to: '    void options.allowCommandRules;',
  },
  {
    name: '⑤ 加载时不解析 allowCommands（读回丢失）',
    from: "    if (typeof w['allowCommands'] === 'boolean') {\n      entry.allowCommands = w['allowCommands'];\n    }",
    to: '    void w;',
  },
  {
    name: '⑥ 加载时不解析 allowCommandRules（读回丢失）',
    from: "    const rawRules = w['allowCommandRules'];",
    to: "    const rawRules = undefined as unknown;",
  },
];

console.log('=== 破坏验证：工作区命令白名单 ===\n');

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
