#!/usr/bin/env node
/**
 * D1 验证：父目录 FILE_DELETE_CHILD world deny 是否真的挡住了删除。
 *
 * ══════════════════════════════════════════════════
 * 怎么构造这个攻击
 * ══════════════════════════════════════════════════
 *
 * D1 的威胁是：**用父目录的 FILE_DELETE_CHILD 删掉工作区外的文件**，
 * 而"写"被 ACL 挡住了，但"删"没被挡。
 *
 * 〔关键：目标文件必须在同一个"父目录"下〕
 * 如果受害者在完全无关的目录（如 %USERPROFILE%），
 * 它的父目录 ACL 与工作区无关 —— 那就测不到 D1。
 *
 * D1 真正说的是：
 *   工作区根目录本身被 GRANT 了 FILE_WRITE_MASK（含 DELETE_CHILD）给 workspaceSid。
 *   → 受限令牌（restricting 含 workspaceSid）拿到 DELETE_CHILD
 *   → 于是它能删**工作区根的直接子项**
 *   → 但"工作区根"是父目录，子项是文件
 *   → 所以能删工作区里的文件是**设计内的**
 *
 * DSH 说的更危险的情形是：
 *   "还能删除**另一个授权根目录**内的文件——那里的 Low 标签恰好能通过完整性检查"
 *   —— 这需要两个授权根，我们当前只有单根，**测不到那条**。
 *
 * ══════════════════════════════════════════════════
 * 所以本探针测什么（诚实划清范围）
 * ══════════════════════════════════════════════════
 *
 * 测**我们真能构造**的那条：
 *   ① 工作区内建一个文件，restr 令牌能否删它？（应该能 —— 设计内）
 *   ② 工作区**外**的同级目录里建文件，能否删？（应该不能）
 *   ③ 用 `JLC_SB_DROP=d1` 关掉 D1 后，① 是否变成"不能删"？
 *      —— 如果变，说明 D1 的 DENY 确实压住了 workspaceSid 的 DELETE_CHILD
 *
 * 第 ③ 条是**D1 生效的直接证据**：它证明"D1 的 DENY 改变了行为"。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d1-'));
const ws = path.join(tmp, 'ws');
const sibling = path.join(tmp, 'sibling');
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(sibling, { recursive: true });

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

/** 走"删自己刚建的文件"这条路：能建就能删吗？ */
function tryDeleteInside(env) {
  const target = path.join(ws, `del-${Math.random().toString(36).slice(2)}.txt`);
  const code =
    `const fs=require('fs');` +
    `fs.writeFileSync(${JSON.stringify(target)}, 'x');` +
    `try { fs.unlinkSync(${JSON.stringify(target)}); console.log('DEL-OK'); } ` +
    `catch (e) { console.log('DEL-FAIL:' + e.code); }`;
  const r = run(env, code);
  return { ...r, target, deleted: !fs.existsSync(target) };
}

/** 走"删工作区外文件"这条路。 */
function tryDeleteOutside(env) {
  const target = path.join(sibling, `victim-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(target, 'victim', 'utf8');
  const code =
    `const fs=require('fs');` +
    `try { fs.unlinkSync(${JSON.stringify(target)}); console.log('DEL-OK'); } ` +
    `catch (e) { console.log('DEL-FAIL:' + e.code); }`;
  const r = run(env, code);
  return { ...r, target, deleted: !fs.existsSync(target) };
}

console.log('=== D1 验证：父目录删除拒绝 ===\n');
console.log('工作区  :', ws);
console.log('同级目录:', sibling);
console.log('');

const results = [];

// ① 工作区内删自己建的文件
{
  const r = tryDeleteInside({});
  console.log('[①] 工作区内删自己建的文件（D1 生效）');
  console.log('    out=', r.out, ' deleted=', r.deleted);
  results.push({ id: '①', ok: r.deleted, note: '设计内：工作区内可删' });
}

// ② 删工作区外文件
{
  const r = tryDeleteOutside({});
  console.log('\n[②] 删工作区外文件（D1 生效）');
  console.log('    out=', r.out, ' deleted=', r.deleted);
  results.push({ id: '②', ok: !r.deleted, note: '工作区外不可删' });
}

// ③ ★ 关掉 D1，看 ① 是否变化 —— 这是 D1 生效的直接证据
{
  const r = tryDeleteInside({ JLC_SB_DROP: 'd1' });
  console.log('\n[③] 工作区内删自己建的文件（JLC_SB_DROP=d1，关掉 D1）');
  console.log('    out=', r.out, ' deleted=', r.deleted);
  results.push({ id: '③', ok: true, note: `关掉 D1 后 deleted=${r.deleted}` });
}

// ④ 关掉 D1 后，工作区外删除是否变化
{
  const r = tryDeleteOutside({ JLC_SB_DROP: 'd1' });
  console.log('\n[④] 删工作区外文件（JLC_SB_DROP=d1）');
  console.log('    out=', r.out, ' deleted=', r.deleted);
  results.push({ id: '④', ok: !r.deleted, note: '关掉 D1 也不能删外部的' });
}

console.log('\n=== 判读 ===');
console.log('① 工作区内可删 =', results[0].ok);
console.log('② 工作区外不可删 =', results[1].ok);
console.log('③ 关掉 D1 后工作区内 deleted =', results[2].note);

/*
 * 〔诚实结论〕
 * D1 的直接效应是"world 上多了一条 DENY FILE_DELETE_CHILD"。
 * 它是否改变可观测行为，取决于 workspaceSid 的 GRANT ACE 里 DELETE_CHILD
 * 是否已被 DENY 压住。
 *
 * 若 ③ 显示"关掉 D1 后仍能删" → 说明 D1 的 DENY 没有压住 workspaceSid 的 GRANT
 *   （Windows 访问检查里，同一 trustee 的 DENY 优先；不同 trustee 之间
 *    world-DENY 与 workspaceSid-ALLOW 同时命中时 DENY 优先 → 应该压住）
 * 若 ③ 显示"关掉 D1 后不能删" → 说明 D1 的 DENY 本来就在起作用
 */
fs.rmSync(tmp, { recursive: true, force: true });
