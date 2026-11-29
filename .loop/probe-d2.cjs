#!/usr/bin/env node
/**
 * D2 实测：Low 完整性到底有没有生效、有没有改变行为。
 *
 * ══════════════════════════════════════════════════
 * 三个问题
 * ══════════════════════════════════════════════════
 *
 * ① **能不能标 Low？**（SACL 权限问题）
 *    看沙箱 stderr 里那句 "D2 已应用" 还是 "D2 未应用"。
 *
 * ② **如果标成功了，工作区还能写吗？**
 *    这是最要紧的：标 Low 但目录没标上 → 降级后写不了 → 功能坏掉。
 *
 * ③ **关掉 D2 后工作区还能写吗？**（对照）
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d2b-'));
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  const policyPath = path.join(tmp, 'policy.json');
  fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));
  return { tmp, ws, policyPath };
}

function run(policyPath, env, code) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', code], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...(env || {}) },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

console.log('=== D2 实测 ===\n');

// ── ① 能否标 Low ──────────────────────────────
{
  const { tmp, ws, policyPath } = setup();
  const r = run(policyPath, { JLC_SB_FORCE_D2: '1' }, "console.log('OK')");
  console.log('[①] JLC_SB_FORCE_D2=1（强制打开 D2）');
  console.log('    exit=', r.status, ' out=', r.out);
  const d2Line = r.err.split('\n').filter((l) => l.includes('D2')).join(' | ');
  console.log('    stderr D2 行:', d2Line || '（无）');
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── ② D2 生效时工作区能否写 ────────────────────
{
  const { tmp, ws, policyPath } = setup();
  const target = path.join(ws, 'w.txt');
  const code =
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); } ` +
    `catch (e) { console.log('DENIED:' + e.code); }`;
  const r = run(policyPath, { JLC_SB_FORCE_D2: '1' }, code);
  console.log('\n[②] JLC_SB_FORCE_D2=1（强制打开 D2）时，工作区内写');
  console.log('    exit=', r.status, ' out=', r.out, ' 实际写入=', fs.existsSync(target));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── ③ 默认（D2 关闭）作对照 ─────────────────────
{
  const { tmp, ws, policyPath } = setup();
  const target = path.join(ws, 'w.txt');
  const code =
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); } ` +
    `catch (e) { console.log('DENIED:' + e.code); }`;
  const r = run(policyPath, {}, code);
  console.log('\n[③] 默认（D2 关闭）时，工作区内写');
  console.log('    exit=', r.status, ' out=', r.out, ' 实际写入=', fs.existsSync(target));
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── ④ 默认关闭 D2 时能否写工作区外 ─────────────
{
  const { tmp, ws, policyPath } = setup();
  const outside = path.join(tmp, 'out.txt');
  const code =
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(outside)}, 'x'); console.log('WROTE'); } ` +
    `catch (e) { console.log('DENIED:' + e.code); }`;
  const r = run(policyPath, {}, code);
  console.log('\n[④] 默认（D2 关闭）时，写工作区外');
  console.log('    exit=', r.status, ' out=', r.out, ' 实际写入=', fs.existsSync(outside));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n=== 判读 ===');
console.log('[①] 强制打开时 stderr 应说 "D2 已应用" —— 说明 SACL 确实写得进去（未提权也能写）');
console.log('[②] 打开 D2 后工作区写不写得动：');
console.log('    写不动 → **当前实现弄坏了功能**（标 Low 的 ACE 类型用错），必须默认关闭');
console.log('[③] 默认关闭时必须能写 —— 这是"功能没被破坏"的证据');
