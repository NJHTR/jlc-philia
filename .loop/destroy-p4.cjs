#!/usr/bin/env node
/** 破坏验证：P4 大输出截断（§17 第 52 步）。 */

const { execFileSync } = require('child_process');
const fs = require('fs');

const SRC = 'local/src/sandbox-exec.ts';
const BAK = '.loop/p4.bak';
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
  const r = sh('node', ['--test', 'local/dist/test/p4-output.test.js']);
  const failed = [];
  for (const line of r.out.split('\n')) {
    const m = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (m) failed.push(m[1]);
  }
  return failed;
}

console.log('=== 破坏验证：P4 大输出截断 ===\n');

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
    name: '① 不做 UTF-8 边界回退（产生 U+FFFD）',
    from: '    if ((byte & 0b1100_0000) !== 0b1000_0000) break; // 不是续字节 → 是边界\n    end -= 1;',
    to: '    if ((byte & 0b1100_0000) !== 0b1000_0000) break;\n    break;',
  },
  {
    name: '② 截断点直接用 buf.length（不截断）',
    from: '  let end = limit;',
    to: '  let end = buf.length;',
  },
  {
    /*
     * 〔为什么改写法〕
     * 原来插入的是不可达代码，真正的 return 没被改 → 抓不到。
     * 现在直接改截断分支的 truncated 标志。
     */
    name: '③ 截断分支的 truncated 写成 false',
    from: "  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };",
    to: "  return { text: buf.subarray(0, end).toString('utf8'), truncated: false };",
  },
  {
    name: '④ 小输入也被截断（<= 写成 <）',
    from: '  if (buf.length <= limit) {',
    to: '  if (buf.length < limit) {',
  },
  {
    name: '⑤ 上限常量改大（20KB → 80KB）',
    from: 'export const MAX_STDOUT_BYTES = 20 * 1024;',
    to: 'export const MAX_STDOUT_BYTES = 80 * 1024;',
  },
  {
    name: '⑥ stderr 上限写错（8KB → 80KB）',
    from: 'export const MAX_STDERR_BYTES = 8 * 1024;',
    to: 'export const MAX_STDERR_BYTES = 80 * 1024;',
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
