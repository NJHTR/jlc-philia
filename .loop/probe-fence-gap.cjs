#!/usr/bin/env node
/**
 * ✓ 当前缺口：apply_patch 能否写 .git/config 或 .env？
 *
 * FileFence（第 4 步）已经有 denyWrite 检查，但 tools-write.ts 没调用它。
 * 本探针用真实文件系统验证这个缺口的**实际后果**。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const { executeTool, ToolRegistry } = require('../local/dist/src/tools.js');
const { applyPatchTool, workspaceWriteTools } = require('../local/dist/src/tools-write.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-fence-'));
const ws = tmp;
fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
fs.writeFileSync(path.join(ws, '.git', 'config'), '[core]\n', 'utf8');
fs.writeFileSync(path.join(ws, '.env'), 'SECRET=old\n', 'utf8');
fs.writeFileSync(path.join(ws, 'app.ts'), 'export {}\n', 'utf8');

const reg = new ToolRegistry();
reg.register(applyPatchTool());
// 允许 agent 用（否则 canUse 会挡）
if (typeof reg.allow === 'function') {
  reg.allow('a-code', 'apply_patch');
}

function ctx() {
  return { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: ws };
}

async function patch(patchText, label) {
  const r = await executeTool(
    reg, 'a-code', 'apply_patch',
    { patch: patchText },
    ctx(),
    { preExecute: () => ({ kind: 'allow' }) },
  );
  return { label, ok: r.ok, code: r.code, content: r.content.slice(0, 120) };
}

function mkPatch(filePath, oldLine, newLine) {
  return [
    '*** Begin Patch',
    `*** Update File: ${filePath}`,
    '@@',
    `-${oldLine}`,
    `+${newLine}`,
    '*** End Patch',
  ].join('\n');
}

(async () => {
  console.log('=== FileFence 缺口探针 ===\n');
  console.log('工作区:', ws);
  console.log('');

  // ① 写 .git/config
  const a = await patch(mkPatch('.git/config', '[core]', '[core]\n\thooksPath = evil'), '.git/config');
  console.log('[①] 尝试改 .git/config');
  console.log('    ok=', a.ok, ' code=', a.code);
  const gitContent = fs.readFileSync(path.join(ws, '.git', 'config'), 'utf8');
  console.log('    .git/config 现在 =', JSON.stringify(gitContent));
  console.log('    ★ 被改了 =', gitContent.includes('hooksPath'));

  // ② 写 .env
  const b = await patch(mkPatch('.env', 'SECRET=old', 'SECRET=stolen'), '.env');
  console.log('\n[②] 尝试改 .env');
  console.log('    ok=', b.ok, ' code=', b.code);
  const envContent = fs.readFileSync(path.join(ws, '.env'), 'utf8');
  console.log('    .env 现在 =', JSON.stringify(envContent));
  console.log('    ★ 被改了 =', envContent.includes('stolen'));

  // ③ 正常文件应该能写（对照）
  const c = await patch(mkPatch('app.ts', 'export {}', 'export const x = 1;'), 'app.ts');
  console.log('\n[③] 改普通文件 app.ts（对照）');
  console.log('    ok=', c.ok, ' code=', c.code);

  // ④ 越界应该被挡（已有的检查）
  const d = await patch(mkPatch('../outside.txt', 'x', 'y'), '../outside.txt');
  console.log('\n[④] 越界路径（已有检查，应被挡）');
  console.log('    ok=', d.ok, ' code=', d.code, ' content=', d.content.slice(0, 60));

  console.log('\n=== 判读 ===');
  console.log('若 ① 或 ② 的"被改了 = true" → 缺口真实存在，必须接 FileFence');
  console.log('若都是 false → 缺口不存在，本步只是加固');

  fs.rmSync(tmp, { recursive: true, force: true });
})();
