#!/usr/bin/env node
/**
 * 破坏验证：模式解析 + 升权阶梯（§17 第 7+8 步，验收 19）。
 *
 * 遵守教训：每条破坏后立刻还原；破坏必须编译；破坏必须真的改变行为。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-mode.ts';
const BAK = '.loop/mode.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/sandbox-mode.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 默认模式改成 workspace-write（验收 19 失效）',
    from: "  fallback: SandboxMode = 'read-only',",
    to: "  fallback: SandboxMode = 'workspace-write',",
  },
  {
    name: '② 非法模式静默回落（不抛错）',
    from: `  if (isSandboxMode(requested)) return requested;
  throw new Error(`,
    to: `  if (isSandboxMode(requested)) return requested;
  return fallback;
  throw new Error(`,
  },
  {
    name: '③ 阶梯里 workspace-write 也能升到 read-only（更窄）',
    from: "  'workspace-write': ['danger-full-access'],",
    to: "  'workspace-write': ['read-only', 'danger-full-access'],",
  },
  {
    name: '④ 同模式也要求审批（same-mode 失效）',
    from: `  if (target === current) {
    return { kind: 'same-mode', mode: current };
  }`,
    to: `  if (target === current && false) {
    return { kind: 'same-mode', mode: current };
  }`,
  },
  {
    name: '⑤ 更窄的目标不拒绝（narrower 失效）',
    from: `  if (!isWider(target, current)) {`,
    to: `  if (false) {`,
  },
  {
    /*
     * 〔为什么改成"只去掉 trim 校验"〕
     * 原来写 `if (false)` 会让 TS 把 justification 收窄成
     * `string | undefined`，后面 `to: justification` 报 TS2322 ——
     * **破坏后编译失败**，测不到运行时（第 99/112 轮的同一教训）。
     *
     * 改法：只去掉空白串检查，保留 undefined 检查。
     * 这样 `justification: '   '` 会被当成合法 → 那条测试挂。
     * 破坏依然有意义，但类型不变。
     */
    name: '⑥ 空白 justification 被当成合法（只留 undefined 检查）',
    from: "  if (justification === undefined || justification.trim() === '') {",
    to: '  if (justification === undefined) {',
  },
  {
    name: '⑦ 一次限制失效（tryRecord 永远返回 true）',
    from: `    const key = keyOf(argv);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;`,
    to: `    const key = keyOf(argv);
    this.seen.add(key);
    return true;`,
  },
  {
    name: '⑧ 用空格分隔 argv 键（会撞键）',
    from: `  return argv.join('\\u0000');`,
    to: `  return argv.join(' ');`,
  },
  {
    name: '⑨ modeWidth 顺序反转（更宽判断错）',
    from: `    case 'read-only':
      return 0;
    case 'workspace-write':
      return 1;`,
    to: `    case 'read-only':
      return 2;
    case 'workspace-write':
      return 1;`,
  },
];

console.log('=== 破坏验证：模式解析 + 升权阶梯 ===\n');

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
    for (const f of r.failed.slice(0, 4)) console.log('      ' + f);
    if (r.failed.length > 4) console.log(`      …还有 ${r.failed.length - 4} 条`);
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
