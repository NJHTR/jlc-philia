#!/usr/bin/env node
/** 破坏验证：doctor 端到端装配（§17 第 51 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-doctor-run.ts';
const BAK = '.loop/dru.bak';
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
  const r = sh('node', ['--test', 'local/dist/test/sandbox-doctor-run.test.js']);
  const failed = [];
  for (const line of r.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return failed;
}

console.log('=== 破坏验证：doctor 端到端装配 ===\n');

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
    name: '① observed 直接并入 marker 声明（missing 检不出来）',
    from: '      ...keepExisting(declared?.accounts ?? [], actualAccounts),',
    to: '      ...(declared?.accounts ?? []),',
  },
  {
    name: '② 结论可信判据不排除 incomplete-observation',
    from: "  return r.findings.some((f) => f.kind !== 'incomplete-observation' && f.severity !== 'ok');",
    to: "  return r.severity !== 'ok';",
  },
  {
    name: '③ 不把采集限制变成 warn（静默）',
    from: '  for (const lim of limitations) {',
    to: '  for (const lim of [] as string[]) {',
  },
  {
    name: '④ 采集限制永远为空（假装采集完整）',
    from: '  const limitations = reconLimitations(recon);',
    to: '  const limitations: readonly string[] = [];\n  void reconLimitations;',
  },
  {
    name: '⑤ 不做前缀筛选（直接把全部实际账号给 doctor）',
    from: "  const prefixMatched = toObservedState(recon, []);",
    to: '  const prefixMatched = { accounts: recon.accounts ?? [], groups: recon.groups ?? [], wfpRules: [] };\n  void toObservedState;',
  },
  {
    name: '⑥ 不探测目录（directoriesExist 恒空）',
    from: '  const directoriesExist = probeDirectories(dirsToCheck);',
    to: '  const directoriesExist = [] as { path: string; exists: boolean }[];\n  void probeDirectories;',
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
