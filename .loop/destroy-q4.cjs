#!/usr/bin/env node
/** 破坏验证：四项配额端到端（§17 第 44 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const BAK_DIR = '.loop/q4.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args, cwd) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 600000, cwd });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status === undefined ? 1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

function writeWithRetry(file, content, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.writeFileSync(file, content, 'utf8');
      return;
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等 */ }
    }
  }
  throw last;
}

function readWithRetry(file, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (e) {
      last = e;
      const end = Date.now() + 50 + i * 20;
      while (Date.now() < end) { /* 忙等 */ }
    }
  }
  throw last;
}

function buildAndTest() {
  const b = sh('cargo', ['build', '--release', '--bin', 'jlc-sandbox'], 'sandbox');
  if (b.code !== 0) return { built: false, failed: [], err: b.out.slice(0, 400) };
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { built: false, failed: [], err: c.out.slice(0, 400) };
  const t = sh('node', ['--test', 'local/dist/test/quota-four-e2e.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { built: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 不装 JOB_MEMORY（缺口回归）',
    src: 'sandbox/src/main.rs',
    from: '            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY.0;',
    to: '            // 破坏：不设',
  },
  {
    name: '② 不装 CPU 时间（缺口回归）',
    src: 'sandbox/src/main.rs',
    from: '            flags |= JOB_OBJECT_LIMIT_JOB_TIME.0;',
    to: '            // 破坏：不设',
  },
  {
    name: '③ CPU 单位换算错（ms 当 100ns）',
    src: 'sandbox/src/main.rs',
    from: 'info.BasicLimitInformation.PerJobUserTimeLimit = (ms as i64) * 10_000;',
    to: 'info.BasicLimitInformation.PerJobUserTimeLimit = ms as i64;',
  },
  {
    name: '④ 不映射 maxJobMemoryBytes（TS 侧丢失）',
    src: 'local/src/sandbox-provider.ts',
    from: '    if (limits.maxJobMemoryBytes !== undefined) {\n      out.max_job_memory_bytes = limits.maxJobMemoryBytes;\n    }',
    to: '    void limits.maxJobMemoryBytes;',
  },
  {
    name: '⑤ 不映射 maxCpuTimeMs（TS 侧丢失）',
    src: 'local/src/sandbox-provider.ts',
    from: '    if (limits.maxCpuTimeMs !== undefined) {\n      out.max_cpu_time_ms = limits.maxCpuTimeMs;\n    }',
    to: '    void limits.maxCpuTimeMs;',
  },
];

console.log('=== 破坏验证：四项配额 ===\n');

const backups = {};
for (const b of breaks) {
  if (backups[b.src] === undefined) {
    backups[b.src] = readWithRetry(b.src);
  }
}

const base = buildAndTest();
if (!base.built) {
  console.log('基线失败：' + base.err);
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
  let r = { built: false, failed: [], err: '' };
  try {
    writeWithRetry(b.src, broken);
    r = buildAndTest();
  } finally {
    writeWithRetry(b.src, original);
  }

  if (!r.built) {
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
console.log(`\n还原后：${restored.built ? '编译 ok' : '编译失败'}，失败 ${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  console.log(`${s.caught > 0 ? '✓' : '✗'} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.built && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
