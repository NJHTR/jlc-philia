#!/usr/bin/env node
/** 破坏验证：资源配额（§17 第 32 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/quota.ts';
const BAK = '.loop/q.bak';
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
  const t = sh('node', ['--test', 'local/dist/test/quota.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① maxProcesses 说 not-enforced（明明是实测有效）',
    from: "      enforcement: windowsJob ? 'enforced' : 'not-enforced',\n      note: windowsJob\n        ? 'ACTIVE_PROCESS：嵌套 Job 下实测有效（第 2 次 Assign → 1816）'",
    to: "      enforcement: 'not-enforced',\n      note: windowsJob\n        ? 'ACTIVE_PROCESS：嵌套 Job 下实测有效（第 2 次 Assign → 1816）'",
  },
  {
    name: '② maxProcessMemoryBytes 说 not-enforced',
    from: "      enforcement: windowsJob ? 'enforced' : 'not-enforced',\n      note: windowsJob\n        ? 'PROCESS_MEMORY：嵌套 Job 下实测有效（峰值卡在限额，有对照组）'",
    to: "      enforcement: 'not-enforced',\n      note: windowsJob\n        ? 'PROCESS_MEMORY：嵌套 Job 下实测有效（峰值卡在限额，有对照组）'",
  },
  {
    name: '③ maxJobMemoryBytes 编成 enforced（未单独实测）',
    from: "      enforcement: windowsJob ? 'unknown' : 'not-enforced',\n      note: windowsJob\n        ? 'JOB_MEMORY：**未单独实测**（PROCESS_MEMORY 有效，但不等于 JOB_MEMORY 有效）'",
    to: "      enforcement: windowsJob ? 'enforced' : 'not-enforced',\n      note: windowsJob\n        ? 'JOB_MEMORY：**未单独实测**（PROCESS_MEMORY 有效，但不等于 JOB_MEMORY 有效）'",
  },
  {
    name: '④ maxCpuTimeMs 编成 enforced（从未测过）',
    from: "      enforcement: 'unknown',\n      note: 'PerJobUserTimeLimit：**未实测**（嵌套下时间累积在哪一层未知）'",
    to: "      enforcement: 'enforced',\n      note: 'PerJobUserTimeLimit：**未实测**（嵌套下时间累积在哪一层未知）'",
  },
  {
    name: '⑤ maxWallClockMs 说 not-enforced（它确实强制）',
    from: "      enforcement: 'enforced',\n      note: '由 execConfined 的定时器实现（不依赖 Job）'",
    to: "      enforcement: 'unknown',\n      note: '由 execConfined 的定时器实现（不依赖 Job）'",
  },
  {
    name: '⑥ maxProcesses=0 被放行（语义歧义）',
    from: "    if (p < 1) return `maxProcesses 必须 ≥ 1（0 在 Win32 里表示\"不限制\"，语义歧义）`;",
    to: '    if (p < 0) return `x`;',
  },
  {
    name: '⑦ 内存 < 1 MiB 被放行',
    from: "    if (v < 1024 * 1024) {",
    to: "    if (v < 1) {",
  },
  {
    name: '⑧ 进程内存 > Job 内存 被放行（后者永不生效）',
    from: '  if (pm !== undefined && jm !== undefined && pm > jm) {',
    to: '  if (pm !== undefined && jm !== undefined && pm > jm && Date.now() < 0) {',
  },
  {
    name: '⑨ hint 把 enforced 也说成未生效（刷屏）',
    from: '  return status.filter((s) => s.enforcement !== \'enforced\');',
    to: '  return status.slice();',
  },
];

console.log('=== 破坏验证：资源配额 ===\n');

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
