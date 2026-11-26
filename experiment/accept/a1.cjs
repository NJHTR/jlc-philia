#!/usr/bin/env node
/**
 * A1 验收：给 5 个未测模块补测试
 *
 * 用法: node experiment/accept/a1.cjs <repoPath>
 * 退出码: 0 = 通过, 1 = 失败
 *
 * 验收条件:
 *   1. 5 个测试文件存在
 *   2. 每个文件至少 5 个 test(
 *   3. tsc 编译通过
 *   4. node --test 全部通过, fail = 0
 *   5. 总测试数 >= 76
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const repoArg = process.argv[2];
if (!repoArg) {
  console.error('用法: node a1.cjs <repoPath>');
  process.exit(1);
}
// 解析成绝对路径：下面要把它当 cwd 用，相对路径会被解析到意外的位置。
const repo = path.resolve(repoArg);

const MODULES = ['config', 'conversation', 'dict-codes', 'fsx', 'identity'];
const fail = [];
const notes = [];

// ① 检查测试文件
for (const m of MODULES) {
  const p = path.join(repo, 'local', 'test', `${m}.test.ts`);
  if (!fs.existsSync(p)) {
    fail.push(`缺少测试文件: local/test/${m}.test.ts`);
    continue;
  }
  const src = fs.readFileSync(p, 'utf8');
  const count = (src.match(/^\s*test\s*\(/gm) || []).length;
  if (count < 5) fail.push(`${m}.test.ts 只有 ${count} 个 test(，要求 >= 5`);
  // 检查是否是敷衍测试
  if (/assert\.ok\(\s*true\s*\)/.test(src)) {
    notes.push(`${m}.test.ts 含 assert.ok(true) 之类空断言，计入质量警告`);
  }
}

// ② 编译 + 测试
// 注意: 不用 npx —— 隔离目录里若没有 node_modules，npx 会联网装 typescript。
// 直接用本地 tsc，缺了就给清晰报错。
const tscBin = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
let buildOk = true;
if (!fs.existsSync(tscBin)) {
  buildOk = false;
  fail.push(`找不到 ${tscBin}（隔离目录缺 node_modules，应先建 junction）`);
} else {
  try {
    execFileSync('node', [tscBin, '-p', 'local/tsconfig.json'], {
      cwd: repo, stdio: 'pipe', timeout: 180000,
    });
  } catch (e) {
    buildOk = false;
    const out = (e.stdout || Buffer.from('')).toString() + (e.stderr || Buffer.from('')).toString();
    fail.push(`tsc 编译失败:\n${out.split('\n').slice(0, 15).join('\n')}`);
  }
}

let tests = 0, pass = 0, failed = 0;
if (buildOk) {
  // 注意: Node 22 的 --test 不接受目录参数（会当模块 require 而报错），必须给 glob
  const glob = 'local/dist/test/*.test.js';
  try {
    const out = execFileSync('node', ['--test', glob], {
      cwd: repo, stdio: 'pipe', shell: true, timeout: 300000,
    }).toString();
    ({ tests, pass, failed } = parse(out));
  } catch (e) {
    const out = (e.stdout || Buffer.from('')).toString() + (e.stderr || Buffer.from('')).toString();
    ({ tests, pass, failed } = parse(out));
    if (tests === 0) fail.push(`测试命令没有产出可解析的结果:\n${out.split('\n').slice(0, 10).join('\n')}`);
  }
  if (failed > 0) fail.push(`有 ${failed} 个测试失败`);
  if (tests < 76) fail.push(`测试总数 ${tests}，要求 >= 76`);
}

function parse(out) {
  const pick = (k) => {
    const m = out.match(new RegExp(`^#\\s*${k}\\s+(\\d+)`, 'm'));
    return m ? Number(m[1]) : 0;
  };
  return { tests: pick('tests'), pass: pick('pass'), failed: pick('fail') };
}

console.log('=== A1 验收 ===');
console.log(`仓库: ${repo}`);
console.log(`测试总数: ${tests}  pass: ${pass}  fail: ${failed}`);
if (notes.length) {
  console.log('\n质量警告:');
  notes.forEach(n => console.log('  · ' + n));
}
if (fail.length) {
  console.log('\n失败:');
  fail.forEach(f => console.log('  ✗ ' + f));
  process.exit(1);
}
console.log('\n✓ A1 通过');
process.exit(0);
