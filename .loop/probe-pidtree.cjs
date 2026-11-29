#!/usr/bin/env node
/**
 * 第 14 步实测：验收 39 / 40 / 41。
 *
 *   39 宿主在 Job 内时 → 探测到并降级（输出 job-degraded，不假装有保护）
 *   40 命令结束后 → 记录的 PID 树里所有进程都不存在
 *   41 探测结果进入诊断（stderr 前缀 jlc-sandbox:）
 *
 * 〔关键用例〕agent 跑后台进程：
 *   node -e "require('child_process').spawn('node',['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'}).unref(); console.log('SPAWNED')"
 * 命令"成功"返回，但孙进程应该被清理。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-pt-'));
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

/** 某个 PID 是否还活着。 */
function alive(pid) {
  try {
    const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
      encoding: 'utf8', timeout: 15000,
    });
    return (r.stdout || '').includes(String(pid));
  } catch {
    return false;
  }
}

console.log('=== 第 14 步实测 ===\n');

// ── 验收 39：探测并降级 ──────────────────────
{
  const r = sandbox([nodeExe, '-e', 'console.log("OK")']);
  const hasDegrade = /job-degraded/.test(r.err);
  console.log('[验收 39] 启动时探测外部 Job');
  console.log('    exit=', r.status, ' out=', r.out);
  console.log('    stderr:', r.err.split('\n').filter((l) => l.includes('jlc-sandbox')).join(' | ').slice(0, 200));
  console.log('    有 job-degraded =', hasDegrade);
}

// ── 验收 40：后台进程被清理 ───────────────────
{
  /*
   * 让 node 起一个 detached 的孙进程（永久 setInterval），
   * 把它的 PID 写到文件里，然后命令正常退出。
   * 沙箱应该在命令结束后把这个孙进程杀掉。
   */
  const pidFile = path.join(ws, 'grandchild.pid');
  const code =
    `const {spawn}=require('child_process'),fs=require('fs');` +
    `const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});` +
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));` +
    `c.unref();` +
    `console.log('SPAWNED:'+c.pid);`;

  const r = sandbox([nodeExe, '-e', code]);
  console.log('\n[验收 40] 后台孙进程是否被清理');
  console.log('    exit=', r.status, ' out=', r.out);
  console.log('    stderr:', r.err.split('\n').filter((l) => l.includes('jlc-sandbox')).join(' | ').slice(0, 200));

  let grandchildPid = null;
  if (fs.existsSync(pidFile)) {
    grandchildPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  }
  console.log('    孙进程 PID =', grandchildPid);

  if (grandchildPid !== null && !Number.isNaN(grandchildPid)) {
    // 等一会儿让清理生效
    spawnSync(nodeExe, ['-e', 'setTimeout(()=>{},300)'], { timeout: 5000 });
    const stillAlive = alive(grandchildPid);
    console.log('    孙进程是否还活着 =', stillAlive);
    if (stillAlive) {
      console.log('    → 未被清理，手动收尾');
      spawnSync('taskkill', ['/PID', String(grandchildPid), '/T', '/F'], { timeout: 15000 });
    }
  } else {
    console.log('    （没拿到孙进程 PID —— 可能 spawn 就失败了）');
  }
}

// ── 验收 41：诊断前缀 ─────────────────────────
{
  const r = sandbox([nodeExe, '-e', 'console.log("OK")']);
  const hasPrefix = r.err.split('\n').some((l) => l.startsWith('jlc-sandbox:'));
  console.log('\n[验收 41] 诊断信息带 jlc-sandbox: 前缀');
  console.log('    有前缀 =', hasPrefix);
}

// ── 对照：普通命令不该被杀坏 ───────────────────
{
  const r = sandbox([nodeExe, '-e', 'setTimeout(()=>console.log("DONE"),200)']);
  console.log('\n[对照] 普通命令正常完成');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out));
}

// ── 对照：npm 仍能跑（脚本解析没被影响）───
{
  const r = sandbox(['npm', '--version']);
  console.log('\n[对照] npm --version 仍可用');
  console.log('    exit=', r.status, ' out=', JSON.stringify(r.out));
}

fs.rmSync(tmp, { recursive: true, force: true });
