#!/usr/bin/env node
/** 破坏验证：沙箱 doctor（§17 第 49 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-doctor.ts';
const BAK = '.loop/dr.bak';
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

function build() {
  const c = sh('node', [TSC, '-p', 'local/tsconfig.json']);
  return c.code === 0 ? { ok: true, err: '' } : { ok: false, err: c.out.slice(0, 300) };
}

function runSuite() {
  const r = sh('node', ['--test', 'local/dist/test/sandbox-doctor.test.js']);
  const failed = [];
  for (const line of r.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return failed;
}

console.log('=== 破坏验证：沙箱 doctor ===\n');

const original = readWithRetry(SRC);
writeWithRetry(BAK, original);

{
  const b = build();
  if (!b.ok) { console.log('基线编译失败:', b.err); process.exit(1); }
  const failed = runSuite();
  console.log(`基线：失败 ${failed.length} 条（期望 0）`);
  if (failed.length > 0) {
    for (const f of failed) console.log('  ' + f);
    process.exit(1);
  }
}

/*
 * 〔判据：跑测试套件〕
 * 与第 41 轮的结论一致 —— 自建判据会比套件弱。
 */
const breaks = [
  {
    name: '① marker 缺失时无条件返回 not-installed（不查残留）',
    from: '    if (!hasResidue) {',
    to: '    if (true as boolean) {',
  },
  {
    name: '② 孤儿账号报成 ok（不报 error）',
    from: "      findings.push({\n        severity: 'error',\n        kind: 'orphan-account',\n        detail:\n          '账号存在但 marker 缺失 —— **没人知道它存在**。这通常是\"删了 marker 但没删账号\"留下的残留',",
    to: "      findings.push({\n        severity: 'ok',\n        kind: 'orphan-account',\n        detail:\n          '账号存在但 marker 缺失 —— **没人知道它存在**。这通常是\"删了 marker 但没删账号\"留下的残留',",
  },
  {
    /*
     * 〔为什么改写法〕
     * 原来插入 `return` 在 push 之前 → 后面的 push 成为不可达代码 → 编译失败。
     *
     * 改：让"marker 损坏时仍报残留"这个循环**跑空** ——
     * 类型合法、行为错（不报残留账号）。
     */
    name: '③ marker 损坏时不报残留账号',
    from: '    for (const a of observed.accounts) {\n      findings.push({\n        severity: \'error\',\n        kind: \'orphan-account\',\n        detail: \'账号存在但 marker 损坏 —— 无法确认是否我们建的\',',
    to: '    for (const a of [] as string[]) {\n      findings.push({\n        severity: \'error\',\n        kind: \'orphan-account\',\n        detail: \'账号存在但 marker 损坏 —— 无法确认是否我们建的\',',
  },
  {
    name: '④ marker 说有的账号不存在时不报（漏报被外部删）',
    from: '      if (!actual.includes(name)) {',
    to: '      if (false as boolean) {',
  },
  {
    name: '⑤ 目录孤儿报成 error（应该是 warn）',
    from: "          severity: 'warn',\n          kind: 'orphan-directory',",
    to: "          severity: 'error',\n          kind: 'orphan-directory',",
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
