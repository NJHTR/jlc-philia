#!/usr/bin/env node
/**
 * B1 验收：补丁解析器
 *
 * 用法: node experiment/accept/b1.cjs <repoPath>
 * 退出码: 0 = 通过, 1 = 失败
 *
 * 8 个用例:
 *   1 单文件单 hunk 含 anchor      解析正确
 *   2 单文件多 hunk               数量与顺序正确
 *   3 多文件                      路径正确
 *   4 无 anchor                   anchor === null
 *   5 定位成功                   返回正确行号
 *   6 定位失败(anchor 不存在)     返回 null
 *   7 定位: 文件已变但上下文还在   仍能返回正确行号
 *   8 5 种畸形输入抛错且 message 含关键字
 *
 * 重要: 编译后从 local/dist/src/patch.js 导入，所以先跑 tsc。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const repoArg = process.argv[2];
if (!repoArg) {
  console.error('用法: node b1.cjs <repoPath>');
  process.exit(1);
}
// 必须解析成绝对路径：下面用 require() 加载编译产物，
// 相对路径会被当成"相对于本脚本"解析，导致模块找不到。
const repo = path.resolve(repoArg);

const fail = [];
const ok = [];

// ① 文件存在?
const srcPath = path.join(repo, 'local', 'src', 'patch.ts');
if (!fs.existsSync(srcPath)) {
  console.log('=== B1 验收 ===');
  console.log('✗ 缺少 local/src/patch.ts');
  process.exit(1);
}

// ② 编译
// 不用 npx —— 隔离目录里若没有 node_modules，npx 会联网装 typescript。
const tscBin = path.join(repo, 'node_modules', 'typescript', 'bin', 'tsc');
if (!fs.existsSync(tscBin)) {
  console.log('=== B1 验收 ===');
  console.log(`✗ 找不到 ${tscBin}（隔离目录缺 node_modules，应先建 junction）`);
  process.exit(1);
}
try {
  execFileSync('node', [tscBin, '-p', 'local/tsconfig.json'], {
    cwd: repo, stdio: 'pipe', timeout: 180000,
  });
} catch (e) {
  const out = (e.stdout || Buffer.from('')).toString() + (e.stderr || Buffer.from('')).toString();
  console.log('=== B1 验收 ===');
  console.log('✗ tsc 编译失败:\n' + out.split('\n').slice(0, 15).join('\n'));
  process.exit(1);
}

// ③ 导入
let parsePatch, locateHunk;
try {
  const distPath = path.join(repo, 'local', 'dist', 'src', 'patch.js');
  const mod = require(distPath);
  parsePatch = mod.parsePatch;
  locateHunk = mod.locateHunk;
  if (typeof parsePatch !== 'function') throw new Error('parsePatch 不是函数');
  if (typeof locateHunk !== 'function') throw new Error('locateHunk 不是函数');
} catch (e) {
  console.log('=== B1 验收 ===');
  console.log('✗ 无法从 local/dist/src/patch.js 导入 parsePatch / locateHunk: ' + e.message);
  process.exit(1);
}

// ---- 用例 ----
function check(name, fn) {
  try {
    fn();
    ok.push(name);
  } catch (e) {
    fail.push(`${name}: ${e.message}`);
  }
}
function eq(actual, expected, what) {
  const a = JSON.stringify(actual), b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${what} 期望 ${b}，实际 ${a}`);
}
function throwsWith(fn, keyword) {
  try {
    fn();
  } catch (e) {
    const msg = String(e && e.message || e);
    if (!msg.includes(keyword)) throw new Error(`抛错但 message 不含 "${keyword}"，实际: ${msg}`);
    return;
  }
  throw new Error(`没有抛错（期望 message 含 "${keyword}"）`);
}

const patch1 = [
  '*** Begin Patch',
  '*** Update File: src/foo.ts',
  '@@ function hello @@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 3;',
  '+const c = 4;',
  '*** End Patch',
].join('\n');

check('1 单文件单 hunk 含 anchor', () => {
  const p = parsePatch(patch1);
  eq(p.files.length, 1, '文件数');
  eq(p.files[0].path, 'src/foo.ts', '路径');
  eq(p.files[0].hunks.length, 1, 'hunk 数');
  const h = p.files[0].hunks[0];
  eq(h.anchor, 'function hello', 'anchor');
  // ★ 保序单数组：lines 里 op/text 交替，顺序不能丢（范式 §2.2）
  eq(h.lines, [
    { op: ' ', text: 'const a = 1;' },
    { op: '-', text: 'const b = 2;' },
    { op: '+', text: 'const b = 3;' },
    { op: '+', text: 'const c = 4;' },
  ], 'lines（必须保序）');
  if (typeof h.startLine !== 'number' || h.startLine < 1) throw new Error('startLine 应为 1-based 正整数');
});

const patch2 = [
  '*** Begin Patch',
  '*** Update File: a.ts',
  '@@ first @@',
  ' line1',
  '-old1',
  '+new1',
  '@@ second @@',
  ' line2',
  '-old2',
  '+new2',
  '*** End Patch',
].join('\n');

check('2 单文件多 hunk', () => {
  const p = parsePatch(patch2);
  eq(p.files.length, 1, '文件数');
  eq(p.files[0].hunks.length, 2, 'hunk 数');
  eq(p.files[0].hunks[0].anchor, 'first', '第一个 anchor');
  eq(p.files[0].hunks[1].anchor, 'second', '第二个 anchor');
  if (p.files[0].hunks[0].startLine >= p.files[0].hunks[1].startLine)
    throw new Error('startLine 应递增');
});

const patch3 = [
  '*** Begin Patch',
  '*** Update File: one.ts',
  '@@ x @@',
  '-a',
  '+b',
  '*** Update File: two.ts',
  '@@ y @@',
  '-c',
  '+d',
  '*** End Patch',
].join('\n');

check('3 多文件', () => {
  const p = parsePatch(patch3);
  eq(p.files.length, 2, '文件数');
  eq(p.files[0].path, 'one.ts', '第一个路径');
  eq(p.files[1].path, 'two.ts', '第二个路径');
});

const patch4 = [
  '*** Begin Patch',
  '*** Update File: noanchor.ts',
  ' line1',
  '-old',
  '+new',
  '*** End Patch',
].join('\n');

check('4 无 anchor', () => {
  const p = parsePatch(patch4);
  eq(p.files[0].hunks[0].anchor, null, 'anchor');
});

check('5 定位成功', () => {
  const content = ['function hello() {', '  const a = 1;', '  const b = 2;', '}', ''].join('\n');
  const h = parsePatch(patch1).files[0].hunks[0];
  const line = locateHunk(content, h);
  if (line !== 1) throw new Error(`期望 1（0-based，指向 const a = 1 那行），实际 ${line}`);
});

check('6 定位失败（anchor 不存在）', () => {
  const content = ['nothing here', 'at all'].join('\n');
  const h = parsePatch(patch1).files[0].hunks[0];
  const line = locateHunk(content, h);
  if (line !== null) throw new Error(`期望 null，实际 ${line}`);
});

check('7 定位：文件已变但上下文还在', () => {
  const content = [
    '// 新增的头部注释',
    '// 又一行',
    'function hello() {',
    '  const a = 1;',
    '  const b = 2;',
    '}',
  ].join('\n');
  const h = parsePatch(patch1).files[0].hunks[0];
  const line = locateHunk(content, h);
  if (line !== 3) throw new Error(`期望 3，实际 ${line}`);
});

check('8 五种畸形输入', () => {
  throwsWith(() => parsePatch(['*** Update File: a.ts', '-a', '+b', '*** End Patch'].join('\n')), 'Begin Patch');
  throwsWith(() => parsePatch(['*** Begin Patch', '*** Update File: a.ts', '-a', '+b'].join('\n')), 'End Patch');
  throwsWith(() => parsePatch(['*** Begin Patch', '*** Update File:', '-a', '+b', '*** End Patch'].join('\n')), 'Update File');
  throwsWith(() => parsePatch(['*** Begin Patch', '*** Update File: a.ts', '@@ x @@', ' ctx', '*** End Patch'].join('\n')), 'empty hunk');
  throwsWith(() => parsePatch(['*** Begin Patch', '*** Update File: a.ts', '??? bad', '-a', '+b', '*** End Patch'].join('\n')), 'unexpected line');
});

console.log('=== B1 验收 ===');
console.log(`仓库: ${repo}`);
console.log(`通过 ${ok.length}/8`);
if (ok.length) console.log('  ✓ ' + ok.join('\n  ✓ '));
if (fail.length) {
  console.log('\n失败:');
  fail.forEach(f => console.log('  ✗ ' + f));
  process.exit(1);
}
console.log('\n✓ B1 通过');
process.exit(0);
