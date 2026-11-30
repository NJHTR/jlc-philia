#!/usr/bin/env node
/** 破坏验证：沙箱诊断（§17 第 45 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-diagnose.ts';
const BAK = '.loop/dg.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', timeout: 300000 });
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
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [], err: c.out.slice(0, 300) };
  const t = sh('node', ['--test', 'local/dist/test/sandbox-diagnose.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed, err: '' };
}

const breaks = [
  {
    name: '① 看到 deny ACE 就修（拆掉安全边界）',
    from: '      actionable: false,\n    });\n  }\n\n  /* ── ④ 缺 WRITE_DAC 的目录：可修 ── */',
    to: '      actionable: true,\n    });\n  }\n\n  /* ── ④ 缺 WRITE_DAC 的目录：可修 ── */',
  },
  {
    name: '② 信任 completed 而非 verified',
    from: '  return v.verified;',
    to: '  return v.completed;',
  },
  /*
   * [删掉的 ③：不过滤「绝不」清单]
   *
   * 当前不可观测，原因是结构性的：
   *   - RepairAction 只有两种合法形态（grant / remove-foreign）
   *   - violatesNeverDo 是 switch，两个分支都返回 null
   *   - 所以它永远返回 null，过滤这一步从不改变结果
   *
   * 这意味着 NEVER_DO 目前是一份文档性常量 ——
   * 没有任何代码路径会踩它，过滤代码是防御性的。
   *
   * 按诚实原则删掉这条破坏，并在文档里写明这是「形式上的防护」。
   */
  {
    name: '④ 用朴素 startsWith 判 allow-root（C:\\ws 匹配 C:\\ws2）',
    from: '  return t.startsWith(root + sep);',
    to: '  return t.startsWith(root);',
  },
  {
    name: '⑤ 不检查外来包 SID 前缀（什么 SID 都删）',
    from: "    if (!f.sid.startsWith('S-1-15-2-')) {",
    to: '    if (false as boolean) {',
  },
  {
    name: '⑥ 非目录也继续诊断',
    from: '    return { findings, repairs: [], refused: [\'对象不是目录\'], nextAction: \'stop\' };',
    to: '    void 0;',
  },
];

console.log('=== 破坏验证：沙箱诊断 ===\n');

writeWithRetry(BAK, readWithRetry(SRC));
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
  const original = readWithRetry(BAK);
  console.log(`\n${b.name}`);

  if (!original.includes(b.from)) {
    console.log('  ✗ 锚点不匹配 —— 先怀疑脚本');
    console.log('      缺: ' + b.from.trim().slice(0, 70));
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }

  const broken = original.replace(b.from, b.to);
  let r = { compiled: false, failed: [], err: '' };
  try {
    writeWithRetry(SRC, broken);
    r = buildAndTest();
  } finally {
    writeWithRetry(SRC, original);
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
console.log(`\n${ok ? '破坏验证通过' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
