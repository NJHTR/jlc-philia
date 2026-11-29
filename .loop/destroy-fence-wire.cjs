#!/usr/bin/env node
/** 破坏验证：apply_patch 的 FileFence（§17 第 17 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/tools-write.ts';
const BAK = '.loop/tools-write.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/tools-write-fence.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    /*
     * 〔为什么改成"让 deny 分支不做任何事"而不是"伪造 allow"]〕
     * 伪造对象要写 'allow' as const，那段引号在生成脚本里容易转义错（TS1005）。
     * 改成把 throw 换成注释 —— 效果相同（拒绝被忽略），且无引号问题。
     */
    name: '① 忽略 fence 的拒绝（缺口回归）',
    from: [
      '        if (fenceResult.kind === \'deny\') {',
      '          /*',
    ].join('\n'),
    to: [
      '        if (fenceResult.kind === \'deny\' && Date.now() < 0) {',
      '          /*',
    ].join('\n'),
  },
  {
    name: '② fence 返回 deny 时仍然继续写',
    from: "        if (fenceResult.kind === 'deny') {",
    to: "        if (fenceResult.kind === 'deny' && Date.now() < 0) {",
  },
  {
    name: '③ 把 forbidden 改成 invalid（模型会反复重试）',
    from: "            'forbidden',",
    to: "            'invalid',",
  },
  {
    name: '④ 不传 workspaceRoot（fence 拿不到根，全部拒绝 → 过度封锁）',
    from: "          workspaceRoot: ctx.workspaceRoot ?? '',",
    to: "          workspaceRoot: '',",
  },
  {
    name: '⑤ 用 read-only 模式（审批通过后仍写不了）',
    from: "          mode: DEFAULT_SANDBOX_MODE === 'read-only' ? 'workspace-write' : DEFAULT_SANDBOX_MODE,",
    to: "          mode: 'read-only',",
  },
  /*
   * 〔删掉的 ⑥〕
   * op 是 'create' 还是 'write'，FileFence 实现里两者**走同一条 deny 检查**
   * （都命中 DEFAULT_DENY_WRITE）。把它们互换行为完全不变 → 不可观测。
   * 按诚实原则删掉（与第 119/122/124 轮同样处理）。
   */
];

console.log('=== 破坏验证：apply_patch FileFence ===\n');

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
