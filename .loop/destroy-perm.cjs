#!/usr/bin/env node
/**
 * 破坏验证：权限判定（§17 第 3 步）。
 *
 * 每条破坏都必须让**具体几条**测试挂。
 * 遵守上轮教训：**每条破坏后立刻还原**（try/finally）。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/permission-check.ts';
const BAK = '.loop/perm-check.bak';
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
  if (c.code !== 0) return { compiled: false, failed: [] };
  const t = sh('node', ['--test', 'local/dist/test/permission-check.test.js']);
  const failed = [];
  for (const line of t.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return { compiled: true, failed };
}

const breaks = [
  {
    /*
     * 〔第一次这条破坏无效〕
     * 我原来只是往数组开头插了个注释 `/* 破坏 *\/` ——
     * 数组元素一个没少，当然抓不到。**那是破坏脚本的错**。
     * 正确做法：把整个清单替换成空数组。
     */
    name: '① 默认 deny 清单清空（放弃 .git/.env 保护）',
    from: `export const DEFAULT_DENY_WRITE: readonly string[] = [
  '.git/**',
  '.jlc/**',
  'node_modules/**',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa*',
  '.github/workflows/**',
  '.gitmodules',
  '**/.npmrc',
  '**/.pypirc',
];`,
    to: `export const DEFAULT_DENY_WRITE: readonly string[] = [];`,
  },
  {
    name: '② deny 检查挪到 allow 之后（破坏 deny 优先）',
    from: `  if (access === 'read-only' && input.writePath !== undefined) {`,
    to: `  if (false && access === 'read-only' && input.writePath !== undefined) {`,
  },
  {
    name: '③ intersectAccess 变成"取 agent 的"（破坏只能收紧）',
    from: `  if (ws === 'read-only' || agent === 'read-only') return 'read-only';`,
    to: `  if (agent === 'read-write') return 'read-write';`,
  },
  {
    name: '④ 空白名单变成允许一切',
    from: `    if (rules === undefined || rules.length === 0) {`,
    to: `    if (rules !== undefined && rules.length === 0) {\n      return { kind: 'allow' };\n    }\n    if (rules === undefined) {`,
  },
  {
    name: '⑤ 参数匹配变成前缀匹配',
    from: `    if (actualArgs.length !== pattern.length) return false;
    return pattern.every((p, i) => p === actualArgs[i]);`,
    to: `    return actualArgs.length >= pattern.length
      && pattern.every((p, i) => actualArgs[i] !== undefined && actualArgs[i].startsWith(p));`,
  },
  {
    name: '⑥ 末位 * 只匹配一个或多个（不匹配零个）',
    from: `  if (actualArgs.length < starIdx) return false;`,
    to: `  if (actualArgs.length <= starIdx) return false;`,
  },
  {
    name: '⑦ 工具 ask 变成 allow（fail-open）',
    from: `      return { kind: 'prompt', reason: \`工具 \${input.tool} 需要审批\` };`,
    to: `      return { kind: 'allow' };`,
  },
  {
    name: '⑧ 命令名不去 .exe 后缀',
    from: `  for (const suf of ['.exe', '.cmd', '.bat', '.com']) {`,
    to: `  for (const suf of [] as string[]) {`,
  },
  {
    name: '⑨ denyWrite 只取工作区不取 agent（漏一侧）',
    from: `  return [...(ws ?? []), ...(agent ?? [])];`,
    to: `  return [...(ws ?? [])];`,
  },
  {
    name: '⑩ 没有工作区授权时仍然放行',
    from: `  if (!input.workspaceAuthorized) {`,
    to: `  if (false) {`,
  },
];

console.log('=== 破坏验证：权限判定 ===\n');

fs.copyFileSync(SRC, BAK);
const base = buildAndTest();
if (!base.compiled) { console.log('基线编译失败'); fs.unlinkSync(BAK); process.exit(1); }
console.log(`基线：${base.failed.length} 条失败（期望 0）`);
if (base.failed.length !== 0) {
  console.log('基线不干净：');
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

  // 〔key〕每条破坏后立刻还原
  let r = { compiled: false, failed: [] };
  try {
    fs.writeFileSync(SRC, original.replace(b.from, b.to), 'utf8');
    r = buildAndTest();
  } finally {
    fs.writeFileSync(SRC, original, 'utf8');
  }

  if (!r.compiled) {
    console.log('  ✗ 破坏后编译失败 —— 破坏无效');
    allCaught = false;
    summary.push({ name: b.name, caught: -1 });
  } else if (r.failed.length === 0) {
    console.log('  ✗ 测试仍全过 —— 没抓到回归');
    allCaught = false;
    summary.push({ name: b.name, caught: 0 });
  } else {
    console.log(`  ✓ 抓到 ${r.failed.length} 条：`);
    for (const f of r.failed.slice(0, 5)) console.log('      ' + f);
    if (r.failed.length > 5) console.log(`      …还有 ${r.failed.length - 5} 条`);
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
