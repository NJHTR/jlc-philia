#!/usr/bin/env node
/**
 * D3 实测：双 SID 是否真的让临时目录可写。
 *
 * 关键对照：
 *   ① 不传 temp_dir → 临时目录写不了（当前行为）
 *   ② 传 temp_dir    → 临时目录能写（D3 生效）
 *   ③ JLC_SB_DROP=temp → 传了 temp_dir 但剥离 SID → 又写不了（证明 SID 必需）
 *   ④ 工作区仍能写（D3 没破坏工作区）
 *   ⑤ 工作区外仍不能写（D3 没放宽别处）
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

function setup(withTemp) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d3b-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const tempDir = path.join(tmp, 'temp');
  if (withTemp) fs.mkdirSync(tempDir, { recursive: true });
  const policy = { write_scope: 'workspace', workspace: ws };
  if (withTemp) policy.temp_dir = tempDir;
  const policyPath = path.join(tmp, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2));
  return { tmp, ws, tempDir, policyPath, withTemp };
}

function run(policyPath, env, code) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', code], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...(env || {}) },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** 写指定文件的代码。 */
function writeCode(target) {
  return (
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); } ` +
    `catch (e) { console.log('DENIED:' + e.code); }`
  );
}

console.log('=== D3 实测：双 SID ===\n');

// ① 不传 temp_dir
{
  const s = setup(false);
  const target = path.join(s.tempDir, 'a.txt');
  fs.mkdirSync(s.tempDir, { recursive: true });
  const r = run(s.policyPath, {}, writeCode(target));
  console.log('[①] 不传 temp_dir，写 temp 目录');
  console.log('    out=', r.out, ' 实际写入=', fs.existsSync(target));
  fs.rmSync(s.tmp, { recursive: true, force: true });
}

// ② 传 temp_dir
{
  const s = setup(true);
  const target = path.join(s.tempDir, 'b.txt');
  const r = run(s.policyPath, {}, writeCode(target));
  console.log('\n[②] 传 temp_dir，写 temp 目录');
  console.log('    out=', r.out, ' 实际写入=', fs.existsSync(target));
  fs.rmSync(s.tmp, { recursive: true, force: true });
}

// ③ 传 temp_dir 但剥离 temp SID
{
  const s = setup(true);
  const target = path.join(s.tempDir, 'c.txt');
  const r = run(s.policyPath, { JLC_SB_DROP: 'temp' }, writeCode(target));
  console.log('\n[③] JLC_SB_DROP=temp（剥离 temp SID），写 temp 目录');
  console.log('    out=', r.out, ' 实际写入=', fs.existsSync(target));
  console.log('    stderr=', (r.err || '').split('\n')[0]);
  fs.rmSync(s.tmp, { recursive: true, force: true });
}

// ④ 工作区仍能写
{
  const s = setup(true);
  const target = path.join(s.ws, 'd.txt');
  const r = run(s.policyPath, {}, writeCode(target));
  console.log('\n[④] 传 temp_dir，写工作区');
  console.log('    out=', r.out, ' 实际写入=', fs.existsSync(target));
  fs.rmSync(s.tmp, { recursive: true, force: true });
}

// ⑤ 工作区外仍不能写
{
  const s = setup(true);
  const target = path.join(s.tmp, 'outside.txt');
  const r = run(s.policyPath, {}, writeCode(target));
  console.log('\n[⑤] 传 temp_dir，写工作区外');
  console.log('    out=', r.out, ' 实际写入=', fs.existsSync(target));
  fs.rmSync(s.tmp, { recursive: true, force: true });
}

// ⑥ temp_dir == workspace 应被拒
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d3c-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const policyPath = path.join(tmp, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify(
    { write_scope: 'workspace', workspace: ws, temp_dir: ws }, null, 2));
  const r = run(policyPath, {}, "console.log('OK')");
  console.log('\n[⑥] temp_dir == workspace 应被拒');
  console.log('    exit=', r.status, ' stderr=', (r.err || '').split('\n')[0].slice(0, 90));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ⑦ temp_dir 不存在应被拒
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d3d-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const policyPath = path.join(tmp, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify(
    { write_scope: 'workspace', workspace: ws, temp_dir: path.join(tmp, 'nope') }, null, 2));
  const r = run(policyPath, {}, "console.log('OK')");
  console.log('\n[⑦] temp_dir 不存在应被拒');
  console.log('    exit=', r.status, ' stderr=', (r.err || '').split('\n')[0].slice(0, 90));
  fs.rmSync(tmp, { recursive: true, force: true });
}
