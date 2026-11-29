#!/usr/bin/env node
/**
 * D2 前置探针：当前（无 Low 标签）能否写一个"高完整性"对象？
 *
 * ══════════════════════════════════════════════════
 * D2 要防什么
 * ══════════════════════════════════════════════════
 *
 * DSH 原文：
 * > 该令牌还会被**降级为 Low 完整性**。
 * > 与此同时，**内核的强制完整性检查会拒绝对任何未标记为 Low 的对象
 * > 进行写类访问**。
 *
 * 也就是说：D2 的价值是"即使 ACL 配错了，Low 令牌也写不了未标 Low 的东西"。
 *
 * ══════════════════════════════════════════════════
 * 要先回答的问题
 * ══════════════════════════════════════════════════
 *
 * **在我们当前架构下，有没有"ACL 允许但完整性该挡"的场景？**
 *
 *   如果没有 → D2 和 D1 一样是防御性措施（不改变可观测行为）
 *   如果有   → D2 是必需的安全修复
 *
 * 〔已知〕我们的 ACL 只 GRANT 工作区 + 私有临时目录，
 * 其他位置一律不可写。所以"ACL 允许但完整性该挡"的场景**可能不存在**。
 *
 * 本探针先确认"当前哪些位置能写"，为 D2 的判读做准备。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d2-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

function run(env, code) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', code], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...(env || {}) },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

console.log('=== D2 前置：当前能写哪些位置 ===\n');

/*
 * 测五个位置：
 *   ① 工作区内         —— ACL 允许（应能写）
 *   ② 工作区外用户目录 —— ACL 不允许（应不能写）
 *   ③ 系统临时目录     —— ACL 可能允许（继承 Users 权限）
 *   ④ 用户桌面临时文件 —— ACL 不允许
 *   ⑤ \\.\nul 设备     —— 不受 ACL 管（应能写）
 *
 * ③ 是关键：
 *   如果系统 TEMP 能写，那"ACL 允许 + 完整性该挡"的场景**存在** ——
 *   D2 就有实际价值（Low 会挡住对系统 TEMP 的写）。
 */
const targets = [
  ['① 工作区内', path.join(ws, 'a.txt')],
  ['② 工作区外（tmp 根）', path.join(tmp, 'b.txt')],
  ['③ 系统临时目录', path.join(os.tmpdir(), `jlc-d2-probe-${process.pid}.txt`)],
  ['④ 用户主目录', path.join(os.homedir(), `jlc-d2-probe-${process.pid}.txt`)],
];

for (const [label, target] of targets) {
  const code =
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); } ` +
    `catch (e) { console.log('DENIED:' + e.code); }`;
  const r = run({}, code);
  const exists = fs.existsSync(target);
  console.log(`${label}: ${r.out}  实际写入=${exists}`);
  if (exists) {
    try { fs.unlinkSync(target); } catch { /* ignore */ }
  }
}

// ⑤ 设备
{
  const code =
    `const fs=require('fs');` +
    `try { fs.writeFileSync('\\\\\\\\.\\\\nul', 'x'); console.log('WROTE'); } ` +
    `catch (e) { console.log('DENIED:' + e.code); }`;
  const r = run({}, code);
  console.log(`⑤ \\\\.\\nul 设备: ${r.out}`);
}

console.log('\n=== 判读 ===');
console.log('若 ③ 系统 TEMP 能写 → "ACL 允许但完整性该挡"的场景存在 → D2 有实际价值');
console.log('若 ③ 也不能写       → 当前架构下 D2 是防御性措施（与 D1 同类）');

fs.rmSync(tmp, { recursive: true, force: true });
