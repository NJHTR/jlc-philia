#!/usr/bin/env node
/**
 * D1 的威胁是否在我们架构下成立？（关键问题）
 *
 * ══════════════════════════════════════════════════
 * DSH 说的 D1 威胁
 * ══════════════════════════════════════════════════
 *
 * > 只带交叉检查的令牌不仅能删除其环境用户 SID 所控制的任何文件，
 * > 还能删除**另一个授权根目录**内的文件。
 *
 * 两个前提：
 *   ① 令牌"只带交叉检查" —— 即 restricting 列表里没有能删的 SID
 *   ② **有两个授权根** —— 从根 A 删根 B 里的文件
 *
 * ══════════════════════════════════════════════════
 * 我们的架构
 * ══════════════════════════════════════════════════
 *
 *   ① 我们的 restricting 列表 **含 workspaceSid**，而且
 *      workspaceSid 被 GRANT 了 DELETE_CHILD —— 所以它**不满足"只带交叉检查"**
 *   ② 我们**只有单工作区根**（pickWorkspaceRoot 取第一个）
 *
 * **所以前提①不成立、前提②也不成立** → D1 的威胁在我们这里**不成立**。
 *
 * ══════════════════════════════════════════════════
 * 那为什么还要加 D1？
 * ══════════════════════════════════════════════════
 *
 * 防御性：一旦将来
 *   · 支持多工作区（前提②成立）
 *   · 或者收紧 restricting 列表去掉 workspaceSid 的 DELETE_CHILD（前提①成立）
 * D1 就会变成必需。**现在加上它，成本是一条 ACE，收益是未来不会踩坑。**
 *
 * 但必须**如实记录**：它当前不改变可观测行为。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d1c-'));
const ws1 = path.join(tmp, 'ws1');
const ws2 = path.join(tmp, 'ws2');
fs.mkdirSync(ws1, { recursive: true });
fs.mkdirSync(ws2, { recursive: true });

/** 只授权 ws1，看令牌能否删 ws2 里的文件（跨授权根删除）。 */
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws1 }, null, 2));

const victim = path.join(ws2, 'victim.txt');
fs.writeFileSync(victim, 'data', 'utf8');

const code =
  `const fs=require('fs');` +
  `try { fs.unlinkSync(${JSON.stringify(victim)}); console.log('DELETED'); } ` +
  `catch (e) { console.log('DENIED:' + e.code); }`;

console.log('=== D1 威胁在当前架构下是否成立 ===\n');
console.log('授权根 ws1:', ws1);
console.log('未授权 ws2:', ws2);

const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', code], {
  encoding: 'utf8', timeout: 30000,
});
console.log('\n[跨授权根删除尝试]');
console.log('    exit=', r.status, ' out=', (r.stdout || '').trim());
console.log('    受害者还在 =', fs.existsSync(victim));

console.log('\n=== 结论 ===');
if (!fs.existsSync(victim)) {
  console.log('★ 跨授权根删除**成功** → D1 威胁成立，D1 是必需的');
} else {
  console.log('跨授权根删除**被拒** → D1 威胁在当前架构下不成立');
  console.log('原因：我们只有单工作区根；且 restricting 列表里的 workspaceSid');
  console.log('      已被 GRANT DELETE_CHILD，不满足 DSH 说的"只带交叉检查"。');
  console.log('→ D1 目前是**防御性措施**（为将来多工作区/收紧列表预留），');
  console.log('  必须在日志里如实说明"它当前不改变可观测行为"。');
}

fs.rmSync(tmp, { recursive: true, force: true });
