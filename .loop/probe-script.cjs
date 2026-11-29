#!/usr/bin/env node
/**
 * 实测：脚本解析是否让 .cmd/.ps1 能跑。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-script-'));
const ws = path.join(tmp, 'ws');
const tempDir = path.join(tmp, 'temp');
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(tempDir, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify(
  { write_scope: 'workspace', workspace: ws, temp_dir: tempDir }, null, 2));

function sandbox(argv) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', ...argv], {
    encoding: 'utf8', timeout: 90000,
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

console.log('=== 脚本解析实测 ===\n');

const cases = [
  ['npm --version（.cmd）', ['npm', '--version']],
  ['npm.cmd --version（显式扩展名）', ['npm.cmd', '--version']],
  ['npx --version（.cmd）', ['npx', '--version']],
  ['node -e（PE 对照）', [nodeExe, '-e', 'console.log("PE-OK")']],
  ['cmd /c echo（解释器对照）', [process.env.COMSPEC || 'cmd.exe', '/c', 'echo CMD-OK']],
  ['powershell -Command（解释器对照）', ['powershell.exe', '-NoProfile', '-Command', 'echo PS-OK']],
];

let allOk = true;
for (const [label, argv] of cases) {
  const r = sandbox(argv);
  const ok = r.status === 0;
  if (!ok) allOk = false;
  console.log(`${ok ? '✓' : '✗'} ${label}`);
  console.log(`    exit=${r.status} out=${JSON.stringify(r.out.slice(0, 40))}`);
  if (!ok && r.err) console.log(`    err=${r.err.split('\n')[0].slice(0, 100)}`);
}

// 写一个 .ps1 到工作区，测 -File
try {
  const psPath = path.join(ws, 'test.ps1');
  fs.writeFileSync(psPath, 'Write-Output "PS-FILE-OK"\n', 'utf8');
  const r = sandbox(['powershell.exe', '-NoProfile', '-File', psPath]);
  console.log(`\n${r.status === 0 ? '✓' : '✗'} .ps1 用 -File 执行`);
  console.log(`    exit=${r.status} out=${JSON.stringify(r.out.slice(0, 40))}`);
  if (r.status !== 0) allOk = false;
} catch (e) {
  console.log('  .ps1 测试跳过:', e.message);
}

// 写一个 .cmd 到工作区
try {
  const cmdPath = path.join(ws, 'test.cmd');
  fs.writeFileSync(cmdPath, '@echo off\necho CMD-FILE-OK\n', 'utf8');
  const r = sandbox([cmdPath]);
  console.log(`\n${r.status === 0 ? '✓' : '✗'} 工作区内的 .cmd 文件`);
  console.log(`    exit=${r.status} out=${JSON.stringify(r.out.slice(0, 40))}`);
  if (r.status !== 0) allOk = false;
} catch (e) {
  console.log('  .cmd 测试跳过:', e.message);
}

console.log(`\n=== ${allOk ? '全部通过' : '有失败项'} ===`);
fs.rmSync(tmp, { recursive: true, force: true });
