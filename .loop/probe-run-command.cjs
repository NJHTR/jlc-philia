const path = require('path');
const fs = require('fs');
const os = require('os');

const { ToolRegistry, executeTool } = require('../local/dist/src/tools.js');
const { runCommandTool } = require('../local/dist/src/tools-run.js');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
const ws = path.join(tmp, 'ws');
const tempDir = path.join(tmp, 'temp');
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(tempDir, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify(
  { write_scope: 'workspace', workspace: ws, temp_dir: tempDir }, null, 2));

/** confine 的简化实现：包成沙箱命令。 */
function confine(argv) {
  return {
    program: EXE,
    args: ['--policy', policyPath, '--', ...argv],
    cwd: ws,
    env: { PATH: process.env.PATH || '' },
    backend: 'windows-restricted-token',
    enforcement: 'partial',
    pidTreeCleanup: 'pid-tree',
    mode: 'workspace-write',
    tempDir,
  };
}

const reg = new ToolRegistry();
reg.register(runCommandTool({ backend: 'windows-restricted-token', confine, tempDir }));
if (typeof reg.allow === 'function') reg.allow('a-code', 'run_command');

const ctx = { agentId: 'a-code', signal: new AbortController().signal, workspaceRoot: ws };

async function run(program, args) {
  const r = await executeTool(
    reg, 'a-code', 'run_command',
    { program, args },
    ctx,
    { preExecute: () => ({ kind: 'allow' }) },
  );
  return r;
}

(async () => {
  console.log('=== run_command 实测 ===\n');

  // ① 成功
  const a = await run(nodeExe, ['-e', 'console.log("HELLO-FROM-SANDBOX")']);
  console.log('[①] 成功命令: ok=' + a.ok + ' code=' + a.code);
  console.log('    content=', JSON.stringify(a.content.slice(0, 120)));

  // ② 命令失败
  const b = await run(nodeExe, ['-e', 'process.exit(9)']);
  console.log('\n[②] 退出码 9: ok=' + b.ok + ' code=' + b.code);
  console.log('    content=', JSON.stringify(b.content.slice(0, 160)));

  // ③ 被沙箱拒绝（写工作区外）
  const outside = path.join(tmp, 'outside.txt');
  const c = await run(nodeExe, ['-e', `require('fs').writeFileSync(${JSON.stringify(outside)}, 'x')`]);
  console.log('\n[③] 写工作区外: ok=' + c.ok + ' code=' + c.code);
  console.log('    实际写入=', fs.existsSync(outside));
  console.log('    content=', JSON.stringify(c.content.slice(0, 200)));

  // ④ 临时目录可写（D3 生效）
  const tmpFile = path.join(tempDir, 'ok.txt');
  const d = await run(nodeExe, ['-e', `require('fs').writeFileSync(${JSON.stringify(tmpFile)}, 'x')`]);
  console.log('\n[④] 写私有临时目录: ok=' + d.ok);
  console.log('    实际写入=', fs.existsSync(tmpFile));

  // ⑤ 凭证不泄漏
  const env = { ...process.env, ANT_API_TOKEN: 'sk-secret-xyz' };
  const e = await run(nodeExe, ['-e', 'console.log(String(process.env.ANT_API_TOKEN ?? "NOT-VISIBLE"))']);
  console.log('\n[⑤] 凭证泄漏检查: content=', JSON.stringify(e.content.slice(0, 120)));

  fs.rmSync(tmp, { recursive: true, force: true });
})();
