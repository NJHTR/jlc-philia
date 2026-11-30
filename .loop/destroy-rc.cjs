#!/usr/bin/env node
/** 破坏验证：侦察解析与归属筛选（§17 第 50 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-recon.ts';
const BAK = '.loop/rc.bak';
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
    try { fs.writeFileSync(file, content, 'utf8'); return; }
    catch (e) { last = e; const end = Date.now() + 50 + i * 20; while (Date.now() < end) {} }
  }
  throw last;
}

function readWithRetry(file, attempts = 10) {
  let last;
  for (let i = 0; i < attempts; i += 1) {
    try { return fs.readFileSync(file, 'utf8'); }
    catch (e) { last = e; const end = Date.now() + 50 + i * 20; while (Date.now() < end) {} }
  }
  throw last;
}

function build() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  return c.code === 0 ? { ok: true, err: '' } : { ok: false, err: c.out.slice(0, 300) };
}

function runSuite() {
  const r = sh('node', ['--test', 'local/dist/test/sandbox-recon.test.js']);
  const failed = [];
  for (const line of r.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return failed;
}

console.log('=== 破坏验证：侦察解析与归属筛选 ===\n');

const original = readWithRetry(SRC);
writeWithRetry(BAK, original);

{
  const b = build();
  if (!b.ok) { console.log('基线编译失败:', b.err); process.exit(1); }
  const failed = runSuite();
  console.log(`基线：失败 ${failed.length} 条（期望 0）`);
  if (failed.length > 0) { for (const f of failed) console.log('  ' + f); process.exit(1); }
}

const breaks = [
  {
    name: '① 用宽泛的 "Sandbox" 前缀（会命中 Codex 的账号）',
    from: "  return name.startsWith(OUR_ACCOUNT_PREFIX);",
    to: "  return name.includes('Sandbox');",
  },
  {
    name: '② 组也用账号前缀判断（混用）',
    from: "  return name.startsWith(OUR_GROUP_PREFIX);",
    to: "  return name.includes('Sandbox');",
  },
  {
    name: '③ wfp-unavailable 当成空规则列表（假否定）',
    from: "        wfp = { kind: 'unavailable', reason: String(data) };",
    to: "        wfp = { kind: 'ok', rules: [] };",
  },
  {
    name: '④ 采集失败静默（不记 problems）',
    from: "        problems.push(`${String(kind)}：${String(data)}`);",
    to: '        void kind;',
  },
  {
    name: '⑤ toObservedState 不过滤（把别人的账号给 doctor）',
    from: '    accounts: ours.accounts,\n    groups: ours.groups,',
    to: '    accounts: recon.accounts ?? [],\n    groups: recon.groups ?? [],',
  },
  {
    name: '⑥ 坏行导致整行丢弃但不记 problem',
    from: "      problems.push(`无法解析行：${line.slice(0, 60)}（${e instanceof Error ? e.message : ''}）`);",
    to: '      void e;',
  },
];

let pass = 0;
let fail = 0;
const ck = (name, ok, detail) => {
  if (ok) { console.log('  ✓ ' + name); pass += 1; }
  else { console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); fail += 1; }
};

for (const b of breaks) {
  const cur = readWithRetry(BAK);
  console.log(`\n${b.name}`);

  if (!cur.includes(b.from)) {
    console.log('  ✗ 锚点不匹配');
    console.log('    缺: ' + b.from.trim().slice(0, 70));
    ck(b.name, false, '锚点');
    continue;
  }

  const broken = cur.replace(b.from, b.to);
  let built = false;
  let failed = [];
  try {
    writeWithRetry(SRC, broken);
    const bb = build();
    built = bb.ok;
    if (built) failed = runSuite();
  } finally {
    writeWithRetry(SRC, original);
  }

  if (!built) {
    console.log('  ✗ 破坏后编译失败——破坏无效');
    ck(b.name, false, '编译');
    continue;
  }

  console.log(`  测试套件失败 ${failed.length} 条`);
  for (const f of failed.slice(0, 3)) console.log('    ' + f);
  ck('测试套件抓到回归', failed.length > 0, `失败 ${failed.length} 条`);
}

{
  writeWithRetry(SRC, original);
  const bb = build();
  if (!bb.ok) { console.log('还原编译失败:', bb.err); fail += 1; }
  const failed = runSuite();
  console.log(`\n还原后：失败 ${failed.length} 条（期望 0）`);
  ck('还原后恢复正常', failed.length === 0);
}

fs.unlinkSync(BAK);

console.log('\n================ 汇总 ================');
console.log(`  通过 ${pass} / 失败 ${fail}`);
process.exit(fail === 0 ? 0 : 1);
