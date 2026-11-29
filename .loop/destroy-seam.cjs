#!/usr/bin/env node
/**
 * 破坏验证：seam 抽象（§17 第 1 步）。
 *
 * 每条破坏都必须让**具体几条**测试挂。如果破坏了测试还全过，
 * 说明那些测试是装饰品。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const SRC = 'local/src/sandbox-seam.ts';
const BAK = '.loop/seam.bak';
const TSC = 'node_modules/typescript/bin/tsc';

function sh(cmd, args) {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status ?? 1, out: (e.stdout || '') + (e.stderr || '') };
  }
}

/** 编译 + 跑测试，返回 {compiled, failed:[测试名]}。 */
function buildAndTest() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  if (c.code !== 0) return { compiled: false, failed: [] };
  const t = sh('node', ['--test', 'local/dist/test/sandbox-seam.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed };
}

const breaks = [
  {
    name: '① 默认模式改成 workspace-write（违反故障安全默认）',
    from: "export const DEFAULT_SANDBOX_MODE: SandboxMode = 'read-only';",
    to: "export const DEFAULT_SANDBOX_MODE: SandboxMode = 'workspace-write';",
  },
  {
    name: '② read-only 也返回工作区根（违反只读语义）',
    from: "  if (policy.mode === 'read-only') return out;",
    to: '  // 破坏：read-only 也给工作区',
  },
  {
    name: '③ 用 startsWith 替代 root+sep（前缀陷阱）',
    from: '    if (t.startsWith(root + sep)) return true;',
    to: '    if (t.startsWith(root)) return true;',
  },
  {
    name: '④ Windows 后端自报 full（掩盖设备不受约束的事实）',
    from: "  'windows-restricted-token': 'partial', // §24：设备对象不受 ACL 约束",
    to: "  'windows-restricted-token': 'full', // 破坏：自报 full",
  },
  {
    name: '⑤ 去掉可写根去重（同一目录多种写法变多个根）',
    from: '    if (n !== \'\' && !out.includes(n)) out.push(n);',
    to: '    if (n !== \'\') out.push(n);',
  },
  {
    name: '⑥ partial 后端在 require 时不失败关闭（违反不变式 1）',
    from: "    if (enf === 'partial') {\n      return {\n        closed: true,",
    to: "    if (enf === 'partial') {\n      return {\n        closed: false,",
  },
  {
    name: '⑦ 没有后端时标记 unrestricted（把"不可用"当成"允许裸跑"）',
    from: "    reason: `平台 ${env.platform} 没有可用后端（候选：${candidates.join(', ')}）`,\n    unrestricted: false,",
    to: "    reason: `平台 ${env.platform} 没有可用后端（候选：${candidates.join(', ')}）`,\n    unrestricted: true,",
  },
];

console.log('=== 破坏验证：seam 抽象 ===\n');

// 先确认基线全绿
fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) {
  console.log('基线编译失败，无法做破坏验证');
  process.exit(1);
}
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  console.log('基线不干净，先修再破坏。失败的测试：');
  for (const f of base.failed) console.log('  ' + f);
  process.exit(1);
}

let allCaught = true;
const summary = [];

for (const b of breaks) {
  const original = fs.readFileSync(BAK, 'utf8');
  if (!original.includes(b.from)) {
    console.log(`\n${b.name}`);
    console.log('  ✗ 锚点不匹配 —— 破坏脚本本身有问题（先怀疑脚本）');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
    continue;
  }
  const broken = original.replace(b.from, b.to);
  fs.writeFileSync(SRC, broken, 'utf8');

  const r = buildAndTest();
  console.log(`\n${b.name}`);
  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效（必须能编译才能测到运行时）');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— **这些测试没抓到回归**');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed) console.log('      ' + f);
    summary.push({ name: b.name, caught: r.failed.length });
  }
}

// 还原
fs.copyFileSync(BAK, SRC);
fs.unlinkSync(BAK);
const restored = buildAndTest();
console.log(`\n还原后：编译=${restored.compiled} 失败=${restored.failed.length}（期望 0）`);

console.log('\n================ 汇总 ================');
for (const s of summary) {
  const mark = s.caught > 0 ? '✓' : '✗';
  console.log(`${mark} ${String(s.caught).padStart(2)} 条  ${s.name}`);
}

const ok = allCaught && restored.compiled && restored.failed.length === 0;
console.log(`\n${ok ? '破坏验证通过（每条都被抓到，且已还原干净）' : '破坏验证未通过'}`);
process.exit(ok ? 0 : 1);
