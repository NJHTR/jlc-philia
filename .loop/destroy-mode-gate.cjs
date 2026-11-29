#!/usr/bin/env node
/** 破坏验证：模式闸门（§17 第 20 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/mode-gate.ts';
const BAK = '.loop/mode-gate.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/mode-gate.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 不调 resolveMode（非法模式名也不拒）',
    from: '    requested = resolveMode(input.requested, input.current);',
    to: "    requested = (input.requested ?? input.current) as SandboxMode;",
  },
  {
    /*
     * 〔为什么上一版没抓到〕
     * 我只加了 `const forced = ...` 但没传给 checkEscalation ——
     * 那是"加了个变量"，不是破坏。
     *
     * 改法：把 justification **真的**替换成兜底值，
     * 这样缺理由也能通过校验。
     */
    name: '② 升权不需要 justification（兜底成默认理由）',
    from: '    ...(input.justification !== undefined ? { justification: input.justification } : {}),',
    to: "    justification: input.justification ?? 'auto-justified',",
  },
  {
    /*
     * 〔为什么不能写 if (false && ...)〕
     * TS 会据此收窄 opts.ledger → TS18048 编译失败。
     * 用运行时恒假的右操作数：Date.now() < 0。
     */
    name: '③ 不做一次限制（可以反复升权）',
    from: '    if (!opts.ledger.tryRecord(input.argv)) {',
    to: '    if (!opts.ledger.tryRecord(input.argv) && Date.now() < 0) {',
  },
  /*
   * 〔删掉的 ④：同模式也消耗额度〕
   * **不可观测**：同模式时 escalated 本来就是 false，
   * 挪动判断顺序对返回值没有影响 —— checkEscalation 也会返回 same-mode。
   * 按诚实原则删掉。
   */
  {
    name: '⑤ 更窄的目标也放行（narrower 失效）',
    from: "    case 'narrower':\n      return { kind: 'deny', code: 'narrower', reason: decision.reason };",
    to: "    case 'narrower':\n      return { kind: 'use', mode: requested, escalated: true };",
  },
  {
    name: '⑥ 被拒的升权也消耗额度',
    from: "  if (opts.ledger !== undefined && input.argv !== undefined) {",
    to: "  if (opts.ledger !== undefined && input.argv !== undefined && Date.now() < 0) {",
  },
];

console.log('=== 破坏验证：模式闸门 ===\n');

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
