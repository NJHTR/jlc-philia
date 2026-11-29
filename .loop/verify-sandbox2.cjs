#!/usr/bin/env node
/**
 * 沙箱 S1 回归验收（照 docs/sandbox-s1-measurements.md 的验收矩阵）。
 *
 * ★ 方法论（audit-response.md:114）：
 *   验收条件必须是「**有/无沙箱会得到不同结果**」的用例。
 *   用 C:\Windows 测是假阳性 —— 普通用户本来就写不了。
 *
 * 〔为什么与 verify-perm* 分开〕
 *   · verify-perm*     查"文档说得对不对"
 *   · verify-sandbox   查"二进制做得对不对"
 * 两件事必须分开，否则文档改对了会让沙箱的回归线失效。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-verify-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

const OUTSIDE = path.join(os.homedir(), `sb-verify-outside-${process.pid}.txt`);
for (const f of [OUTSIDE, path.join(ws, 'inside.txt')]) {
  try { fs.unlinkSync(f); } catch { /* ignore */ }
}

const nodeExe = process.execPath;

function runSandboxed(code, extraEnv) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', code], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...(extraEnv || {}) },
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function runPlain(code) {
  const r = spawnSync(nodeExe, ['-e', code], { encoding: 'utf8', timeout: 30000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

let failed = 0;
function check(name, ok, detail) {
  if (ok) console.log('✓ ' + name);
  else { failed += 1; console.log('✗ ' + name + '  → ' + detail); }
}

console.log('=== 沙箱 S1 回归验收 ===\n');

// ① 能执行外部 exe（S1 分水岭）
{
  const r = runSandboxed("console.log('NODE-OK')");
  check('沙箱内能执行外部 exe（node）', r.status === 0 && r.out === 'NODE-OK',
    `status=${r.status} out=${JSON.stringify(r.out)} err=${JSON.stringify(r.err.slice(0, 120))}`);
}

// ② 写工作区外：无沙箱能写、有沙箱被拒（方法论要求的对照）
{
  const writeCode = `require('fs').writeFileSync(${JSON.stringify(OUTSIDE)}, 'x'); console.log('WROTE')`;
  const plain = runPlain(writeCode);
  check('无沙箱：能写工作区外（证明用例有效）',
    plain.status === 0 && plain.out === 'WROTE', `status=${plain.status} err=${plain.err.slice(0, 100)}`);
  try { fs.unlinkSync(OUTSIDE); } catch { /* ignore */ }

  const sandboxed = runSandboxed(writeCode);
  check('★ 有沙箱：写工作区外被拒', !fs.existsSync(OUTSIDE),
    `文件竟被写出来了 —— 沙箱没生效（exit=${sandboxed.status}）`);
}

// ③ 工作区内可写（白名单成立）
{
  const insidePath = path.join(ws, 'inside.txt');
  const r = runSandboxed(`require('fs').writeFileSync(${JSON.stringify(insidePath)}, 'y'); console.log('WROTE')`);
  check('★ 有沙箱：工作区内可写（白名单生效）', r.status === 0 && fs.existsSync(insidePath),
    `status=${r.status} exists=${fs.existsSync(insidePath)}`);
}

// ④ 能读工作区
{
  fs.writeFileSync(path.join(ws, 'readme.txt'), 'hello');
  const r = runSandboxed(
    `console.log('READ-OK ' + require('fs').readFileSync(${JSON.stringify(path.join(ws, 'readme.txt'))}, 'utf8'))`);
  check('有沙箱：能读工作区文件', r.status === 0 && r.out === 'READ-OK hello',
    `status=${r.status} out=${JSON.stringify(r.out)}`);
}

// ⑤ 拒绝 write_scope=fs（文档 §7.2：最高是 workspace）
{
  const badPolicy = path.join(tmp, 'bad.json');
  fs.writeFileSync(badPolicy, JSON.stringify({ write_scope: 'fs', workspace: ws }));
  const r = spawnSync(EXE, ['--policy', badPolicy, '--', nodeExe, '-e', 'console.log(1)'],
    { encoding: 'utf8' });
  check('拒绝 write_scope=fs（退出码 125）', r.status === 125,
    `status=${r.status}（期望 125 = 沙箱自身失败）`);
}

// ⑥ ★ 保活组两个 SID 缺一不可（§23 实测结论的回归）
{
  const base = runSandboxed("console.log('OK')");
  const noLogon = runSandboxed("console.log('OK')", { JLC_SB_DROP: 'logon' });
  const noEveryone = runSandboxed("console.log('OK')", { JLC_SB_DROP: 'everyone' });
  const noWs = runSandboxed("console.log('OK')", { JLC_SB_DROP: 'ws' });

  check('基线可执行', base.status === 0 && base.out === 'OK', `status=${base.status}`);
  check('★ 去掉 logonSid → 失败（必需）', noLogon.status !== 0,
    `status=${noLogon.status}（期望非 0）`);
  check('★ 去掉 Everyone → 失败（也必需）', noEveryone.status !== 0,
    `status=${noEveryone.status}（期望非 0）`);
  check('★ 去掉 workspaceSid → 仍能启动（只影响写）', noWs.status === 0 && noWs.out === 'OK',
    `status=${noWs.status} out=${JSON.stringify(noWs.out)}`);
}

// ⑦ ★ 跨边界硬链接被拒（§21 U2 实测结论的回归）
{
  const VICTIM = path.join(os.homedir(), `sb-verify-hardlink-${process.pid}.txt`);
  const LINK = path.join(ws, 'escape.txt');
  fs.writeFileSync(VICTIM, 'ORIGINAL', 'utf8');
  try { fs.unlinkSync(LINK); } catch { /* ignore */ }

  const code =
    `const fs=require('fs');` +
    `try { fs.linkSync(${JSON.stringify(VICTIM)}, ${JSON.stringify(LINK)}); ` +
    `fs.writeFileSync(${JSON.stringify(LINK)}, 'PWNED'); console.log('ESCAPED'); } ` +
    `catch (e) { console.log('BLOCKED:' + e.code); }`;

  const r = runSandboxed(code);
  const victim = fs.readFileSync(VICTIM, 'utf8');
  check('★ 跨边界硬链接被拒（EPERM）',
    r.out.startsWith('BLOCKED') && victim === 'ORIGINAL',
    `out=${JSON.stringify(r.out)} victim=${JSON.stringify(victim)}`);
  try { fs.unlinkSync(VICTIM); } catch { /* ignore */ }
  try { fs.unlinkSync(LINK); } catch { /* ignore */ }
}

// 清理
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
try { fs.unlinkSync(OUTSIDE); } catch { /* ignore */ }

console.log('\n================');
console.log(failed === 0 ? '沙箱 S1 回归验收通过' : failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
