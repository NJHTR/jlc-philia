#!/usr/bin/env node
/**
 * D3 前置探针：临时目录写入是不是真实需求？
 *
 * ══════════════════════════════════════════════════
 * 为什么先测这个
 * ══════════════════════════════════════════════════
 *
 * D1/D2 的收益是"纵深防御"（实测不改变行为）。
 * D3 不一样：**临时目录是真实需求** —— npm/tsc/git 都要写临时文件。
 *
 * 如果实测证明"沙箱内这些工具跑不了"，那 D3 就是**功能修复**，不是防御。
 * 如果实测证明"它们其实能跑"，那 D3 也只是防御。
 *
 * ══════════════════════════════════════════════════
 * 测什么
 * ══════════════════════════════════════════════════
 *
 * ① Node 自己写 os.tmpdir() —— 几乎所有工具都会做
 * ② npm --version（会写临时吗？也许不写）
 * ③ tsc --version
 * ④ git status（会写 .git/index.lock 之类）
 * ⑤ 显式写 process.env.TEMP
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d3-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

function runSandboxed(argv, env) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', ...argv], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ...(env || {}) },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function runPlain(argv, env) {
  const r = spawnSync(argv[0], argv.slice(1), {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, ...(env || {}) },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

console.log('=== D3 前置：临时目录是不是真实需求 ===\n');

// ① Node 写 os.tmpdir()
{
  const code =
    `const fs=require('fs'),os=require('os'),path=require('path');` +
    `const t=path.join(os.tmpdir(),'jlc-d3-'+process.pid+'.txt');` +
    `try { fs.writeFileSync(t,'x'); fs.unlinkSync(t); console.log('TMPDIR-WRITE-OK'); } ` +
    `catch (e) { console.log('TMPDIR-WRITE-FAIL:' + e.code); }`;
  const plain = runPlain([nodeExe, '-e', code]);
  const boxed = runSandboxed([nodeExe, '-e', code]);
  console.log('[①] Node 写 os.tmpdir()');
  console.log('    无沙箱:', plain.out);
  console.log('    沙箱内:', boxed.out);
}

// ② Node 写 process.env.TEMP
{
  const code =
    `const fs=require('fs'),path=require('path');` +
    `const t=path.join(process.env.TEMP||'', 'jlc-d3-env-' + process.pid + '.txt');` +
    `try { fs.writeFileSync(t,'x'); fs.unlinkSync(t); console.log('TEMP-ENV-WRITE-OK'); } ` +
    `catch (e) { console.log('TEMP-ENV-WRITE-FAIL:' + e.code); }`;
  const boxed = runSandboxed([nodeExe, '-e', code]);
  console.log('\n[②] Node 写 process.env.TEMP');
  console.log('    沙箱内:', boxed.out);
}

// ③ 真工具：npm / tsc / git
const tools = [
  ['npm', ['--version']],
  ['git', ['--version']],
  ['tsc', ['--version']],
];
for (const [name, args] of tools) {
  const plain = runPlain([name, ...args]);
  const boxed = runSandboxed([name, ...args]);
  console.log(`\n[③] ${name} ${args.join(' ')}`);
  console.log('    无沙箱: exit=', plain.status, ' out=', JSON.stringify(plain.out.slice(0, 40)));
  console.log('    沙箱内: exit=', boxed.status, ' out=', JSON.stringify(boxed.out.slice(0, 40)));
  if (boxed.status !== 0 && boxed.err) {
    console.log('    err=', boxed.err.split('\n')[0].slice(0, 100));
  }
}

// ④ git status 在工作区（会写 .git/index.lock）
{
  const repoDir = path.join(ws, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const init = spawnSync('git', ['init', '-q'], { cwd: repoDir, encoding: 'utf8' });
  if (init.status === 0) {
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'x', 'utf8');
    const pol2 = path.join(tmp, 'policy2.json');
    fs.writeFileSync(pol2, JSON.stringify({ write_scope: 'workspace', workspace: repoDir }, null, 2));
    const r = spawnSync(EXE, ['--policy', pol2, '--', 'git', 'status', '--short'],
      { encoding: 'utf8', timeout: 30000, cwd: repoDir });
    console.log('\n[④] 沙箱内 git status（会写 .git/index.lock）');
    console.log('    exit=', r.status, ' out=', JSON.stringify((r.stdout || '').trim().slice(0, 60)));
    if (r.status !== 0) console.log('    err=', (r.stderr || '').split('\n')[0].slice(0, 120));
  }
}

console.log('\n=== 判读 ===');
console.log('若 [①][②] 沙箱内都 FAIL → 临时目录是真实需求，D3 是功能修复');
console.log('若 [①][②] 沙箱内都 OK   → 临时目录不是瓶颈，D3 是纵深防御');

fs.rmSync(tmp, { recursive: true, force: true });
