#!/usr/bin/env node
/**
 * 探针：.cmd / .ps1 在沙箱内为什么跑不了，以及怎样才能跑。
 *
 * ══════════════════════════════════════════════════
 * 已知
 * ══════════════════════════════════════════════════
 *
 * npm --version / tsc --version → 125，错误码 2147942402 (ERROR_BAD_EXE_FORMAT)
 * git --version → 0（git.exe 是 PE）
 *
 * ══════════════════════════════════════════════════
 * 假设
 * ══════════════════════════════════════════════════
 *
 * CreateProcessAsUserW 直接执行 .cmd 会失败 —— .cmd 是**批处理脚本**，
 * 要由 cmd.exe 解释。同理 .ps1 要 powershell.exe。
 *
 * ══════════════════════════════════════════════════
 * 怎么验证
 * ══════════════════════════════════════════════════
 *
 * ① 直接跑 npm（.cmd）→ 应 125
 * ② 绕过沙箱跑 cmd /c npm --version → 应成功（证明是路径问题不是权限）
 * ③ 确认 npm 到底是什么文件
 * ④ 确认 cmd.exe 在沙箱内能不能跑
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-cmd-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

function sandbox(argv) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', ...argv], {
    encoding: 'utf8', timeout: 60000,
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function plain(argv) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 60000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

console.log('=== .cmd/.ps1 spawn 探针 ===\n');

// ③ 先确认 npm 是什么文件
console.log('[③] npm / tsc / git 的真实文件');
for (const name of ['npm', 'tsc', 'git']) {
  const r = plain(['where', name]);
  const lines = (r.out || '').split('\n').filter((l) => l.trim());
  console.log(`    ${name}: ${lines.slice(0, 3).join(' | ') || '（未找到）'}`);
}

// ① 直接跑 npm
{
  const r = sandbox(['npm', '--version']);
  console.log('\n[①] 沙箱内直接跑 npm --version');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out.slice(0, 30)));
  console.log('    err=', (r.err || '').split('\n')[0].slice(0, 90));
}

// ② 通过 cmd.exe 跑
{
  const cmdExe = process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
  const r = sandbox([cmdExe, '/c', 'npm --version']);
  console.log('\n[②] 沙箱内跑 cmd.exe /c "npm --version"');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out.slice(0, 30)));
  console.log('    err=', (r.err || '').split('\n')[0].slice(0, 90));
}

// ④ cmd.exe 本身能不能跑
{
  const cmdExe = process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
  const r = sandbox([cmdExe, '/c', 'echo HELLO']);
  console.log('\n[④] 沙箱内跑 cmd.exe /c "echo HELLO"');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out.slice(0, 30)));
  console.log('    err=', (r.err || '').split('\n')[0].slice(0, 90));
}

// ⑤ powershell 能不能跑（.ps1 需要它）
{
  const r = sandbox(['powershell.exe', '-NoProfile', '-Command', 'echo HELLO']);
  console.log('\n[⑤] 沙箱内跑 powershell.exe -Command "echo HELLO"');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out.slice(0, 30)));
  console.log('    err=', (r.err || '').split('\n')[0].slice(0, 90));
}

// ⑥ 通过 cmd 跑 git（对照组，git 直接能跑）
{
  const cmdExe = process.env.COMSPEC || 'C:\\Windows\\System32\\cmd.exe';
  const r = sandbox([cmdExe, '/c', 'git --version']);
  console.log('\n[⑥] 沙箱内跑 cmd.exe /c "git --version"（对照组）');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out.slice(0, 40)));
}

console.log('\n=== 判读 ===');
console.log('若 ② 成功而 ① 失败 → 确认是"需要解释器"问题，D-fix 的方向是自动解析 .cmd/.ps1');
console.log('若 ② 也失败 → 问题不在解释器，要看 cmd.exe 为什么跑不了');

fs.rmSync(tmp, { recursive: true, force: true });
