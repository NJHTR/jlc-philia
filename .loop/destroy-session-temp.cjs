#!/usr/bin/env node
/**
 * 破坏验证：私有临时目录会话生命周期（§17 第 15 步）。
 *
 * 遵守全部教训：每条立刻还原；破坏必须能编译；破坏必须真改变行为；
 * 不可观测的破坏要删掉而不是伪造。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/session-temp.ts';
const BAK = '.loop/session-temp.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/session-temp.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 不做"在工作区内"检查（权限发散）',
    from: '  if (dir === ws || dir.startsWith(ws + sep)) {',
    to: '  if (false as boolean) {',
  },

  {
    name: '③ agentId 不转义（路径注入）',
    from: "  const safeAgent = agentId.replace(/[\\\\/:*?\"<>|]/g, '_');",
    to: '  const safeAgent = agentId;',
  },

  {
    name: '⑤ 只设 TMP 和 TEMP（漏 TMPDIR → 回退到系统 %TEMP%）',
    from: [
      '    TMP: tempDir,',
      '    TEMP: tempDir,',
      '    TMPDIR: tempDir,',
    ].join('\n'),
    to: ['    TMP: tempDir,', '    TEMP: tempDir,'].join('\n'),
  },
  {
    name: '⑥ withPrivateTemp 就地修改入参（串扰）',
    from: [
      '  return {',
      '    ...env,',
      '    TMP: tempDir,',
      '    TEMP: tempDir,',
      '    TMPDIR: tempDir,',
      '  };',
    ].join('\n'),
    to: [
      '  const mutable = env as Record<string, string>;',
      '  mutable.TMP = tempDir;',
      '  mutable.TEMP = tempDir;',
      '  mutable.TMPDIR = tempDir;',
      '  return mutable;',
    ].join('\n'),
  },
  {
    name: '⑦ checkPrivateTempEnv 不检查缺失',
    /*
     * 〔为什么用简化锚点〕上次写整行时引号转义出错导致锚点不匹配。
     * 用一个唯一的前缀片段就够了。
     */
    from: '  if (missing.length > 0)',
    to: '  if (missing.length > 99)',
  },
  {
    name: '⑧ checkPrivateTempEnv 不检查值错误',
    from: '  if (wrong.length > 0) return `临时目录变量指向错误位置：${wrong.join(\', \')}`;',
    to: '  // 破坏：不检查值错误',
  },
  {
    name: '⑨ 清理不幂等（不存在时报错）',
    from: [
      '  if (!existsSync(dir)) {',
      '    return { removed: false };',
      '  }',
    ].join('\n'),
    to: '  // 破坏：不检查存在性',
  },

  {
    name: '⑪ cleanupAgentTemps 删所有而不是只删该 agent',
    from: '    if (name.startsWith(prefix)) {',
    to: '    if (true) {',
  },
  {
    name: '⑫ 目录名不含 agentId（无法诊断归属）',
    from: '  return join(tempRoot(jlcHome), `${safeAgent}-${safeSession}`);',
    to: '  return join(tempRoot(jlcHome), safeSession);',
  },
];

console.log('=== 破坏验证：私有临时目录 ===\n');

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
