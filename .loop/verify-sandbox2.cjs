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

// ⑧ ★ D1：父目录删除拒绝（防御性，实测不改变可观察行为）
{
  const { spawnSync: sp } = require('child_process');
  const ws3 = path.join(tmp, 'ws3');
  fs.mkdirSync(ws3, { recursive: true });
  const pol3 = path.join(tmp, 'p3.json');
  fs.writeFileSync(pol3, JSON.stringify({ write_scope: 'workspace', workspace: ws3 }, null, 2));

  /** 跑一次让沙箱施加 ACL，然后 dump DACL。 */
  function dumpDacl(env) {
    sp(EXE, ['--policy', pol3, '--', nodeExe, '-e', '1'], {
      encoding: 'utf8', timeout: 30000, env: { ...process.env, ...(env || {}) },
    });
    const r = sp('icacls', [ws3], { encoding: 'utf8' });
    return r.stdout || '';
  }

  /*
   * 〔为什么用两个独立目录〕
   * DACL 是**持久的**：跑一次写入的 ACE 不会因为下次关掉钩子而消失。
   * 同目录跑两次会让"关掉后的 DACL"仍然带着上次的 DENY ——
   * 那不是钩子失效，是测试设计错。
   *
   * 目录 A：只在 D1 生效时跑一次 → 应有 DENY
   * 目录 B：只在关掉 D1 时跑一次 → 不应有 DENY
   */
  const wsA = path.join(tmp, 'ws3-a');
  const wsB = path.join(tmp, 'ws3-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });

  function dumpFor(dir, env) {
    const pol = path.join(tmp, `pol-${path.basename(dir)}.json`);
    fs.writeFileSync(pol, JSON.stringify({ write_scope: 'workspace', workspace: dir }, null, 2));
    sp(EXE, ['--policy', pol, '--', nodeExe, '-e', '1'], {
      encoding: 'utf8', timeout: 30000, env: { ...process.env, ...(env || {}) },
    });
    const r = sp('icacls', [dir], { encoding: 'utf8' });
    return r.stdout || '';
  }

  const withD1 = dumpFor(wsA, {});
  const withoutD1 = dumpFor(wsB, { JLC_SB_DROP: 'd1' });

  // Everyone:(DENY)(DE) —— DE 包含 Delete child
  const hasWorldDenyDeleteChild = /Everyone:\(DENY\)\((?:[A-Z]*,)*DE(?:,[A-Z]*)*\)/.test(withD1)
    || /Everyone:\(DENY\)\(DE\)/.test(withD1);

  check('★ D1：DACL 里有 Everyone 的 DENY(DELETE_CHILD)', hasWorldDenyDeleteChild,
    'withD1 片段：' + withD1.split('\n').filter((l) => l.includes('Everyone')).join(' | ').slice(0, 160));

  check('★ D1：关掉后那条 DENY 不在（证明钩子有效）',
    !/Everyone:\(DENY\)\(DE\)/.test(withoutD1),
    'withoutD1 片段：' + withoutD1.split('\n').filter((l) => l.includes('Everyone')).join(' | ').slice(0, 160));
}

// ⑨ ★ D1 的威胁在当前架构下不成立（跨授权根删除被拒）
{
  const wsA = path.join(tmp, 'ws-a');
  const wsB = path.join(tmp, 'ws-b');
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  const polA = path.join(tmp, 'pa.json');
  fs.writeFileSync(polA, JSON.stringify({ write_scope: 'workspace', workspace: wsA }, null, 2));

  const victim = path.join(wsB, 'victim.txt');
  fs.writeFileSync(victim, 'data', 'utf8');

  const code =
    `const fs=require('fs');` +
    `try { fs.unlinkSync(${JSON.stringify(victim)}); console.log('DELETED'); }` +
    `catch (e) { console.log('DENIED:' + e.code); }`;

  spawnSync(EXE, ['--policy', polA, '--', nodeExe, '-e', code], { encoding: 'utf8', timeout: 30000 });
  check('★★ 跨授权根删除被拒（D1 威胁不成立）', fs.existsSync(victim),
    '受害者被删掉了 —— 那 D1 就是可利用漏洞，必须重新评估');
}

// ⑩ ★ D2：Low 完整性（默认关闭，实测证明当前实现会破坏功能）
{
  const { spawnSync: sp } = require('child_process');

  function setupD2() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-d2-'));
    const w = path.join(dir, 'ws');
    fs.mkdirSync(w, { recursive: true });
    const pol = path.join(dir, 'p.json');
    fs.writeFileSync(pol, JSON.stringify({ write_scope: 'workspace', workspace: w }, null, 2));
    return { dir, w, pol };
  }

  const writeInsideCode = (target) =>
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); }` +
    `catch (e) { console.log('DENIED:' + e.code); }`;

  // ① 默认（D2 关）：工作区内可写
  {
    const { dir, w, pol } = setupD2();
    const target = path.join(w, 'a.txt');
    sp(EXE, ['--policy', pol, '--', nodeExe, '-e', writeInsideCode(target)],
      { encoding: 'utf8', timeout: 30000 });
    check('★ D2 默认关闭：工作区内可写（功能正常）', fs.existsSync(target),
      '工作区写不了了 —— D2 默认关闭没生效');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ② FORCE_D2=1：工作区内写不了（当前实现的缺陷，断言真实行为）
  {
    const { dir, w, pol } = setupD2();
    const target = path.join(w, 'b.txt');
    const r = sp(EXE, ['--policy', pol, '--', nodeExe, '-e', writeInsideCode(target)], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, JLC_SB_FORCE_D2: '1' },
    });
    check('★★ D2 强制打开会破坏工作区写（当前实现的已知缺陷）', !fs.existsSync(target),
      '打开 D2 后工作区仍可写 —— 说明 ACE 类型已修正，应更新这条断言为"可写"');
    check('★ D2 强制打开时 stderr 说明已应用',
      (r.stderr || '').includes('D2 已应用'),
      'stderr: ' + (r.stderr || '').split('\n').slice(0, 2).join(' | '));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ③ 默认（D2 关）：工作区外仍不可写
  {
    const { dir, w, pol } = setupD2();
    const outside = path.join(dir, 'out.txt');
    sp(EXE, ['--policy', pol, '--', nodeExe, '-e', writeInsideCode(outside)],
      { encoding: 'utf8', timeout: 30000 });
    check('★ D2 默认关闭：工作区外仍不可写（ACL 仍在挡）', !fs.existsSync(outside),
      '关掉 D2 后工作区外可写了 —— ACL 防护有问题');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ⑪ ★★ D3：双 SID（workspace + temp）—— 真实功能修复
{
  const { spawnSync: sp } = require('child_process');

  function setupD3() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-d3-'));
    const w = path.join(dir, 'ws');
    const td = path.join(dir, 'temp');
    fs.mkdirSync(w, { recursive: true });
    fs.mkdirSync(td, { recursive: true });
    const polNoTemp = path.join(dir, 'p1.json');
    fs.writeFileSync(polNoTemp, JSON.stringify({ write_scope: 'workspace', workspace: w }, null, 2));
    const polTemp = path.join(dir, 'p2.json');
    fs.writeFileSync(polTemp, JSON.stringify(
      { write_scope: 'workspace', workspace: w, temp_dir: td }, null, 2));
    return { dir, w, td, polNoTemp, polTemp };
  }

  const writeCode = (target) =>
    `const fs=require('fs');` +
    `try { fs.writeFileSync(${JSON.stringify(target)}, 'x'); console.log('WROTE'); }` +
    `catch (e) { console.log('DENIED:' + e.code); }`;

  // ① 不传 temp_dir：temp 写不了（原行为）
  {
    const s = setupD3();
    const target = path.join(s.td, 'a.txt');
    sp(EXE, ['--policy', s.polNoTemp, '--', nodeExe, '-e', writeCode(target)],
      { encoding: 'utf8', timeout: 30000 });
    check('★ D3：不传 temp_dir 时临时目录不可写（原行为）', !fs.existsSync(target), '');
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ② ★★ 传 temp_dir：temp 能写（D3 的核心收益）
  {
    const s = setupD3();
    const target = path.join(s.td, 'b.txt');
    sp(EXE, ['--policy', s.polTemp, '--', nodeExe, '-e', writeCode(target)],
      { encoding: 'utf8', timeout: 30000 });
    check('★★ D3：传 temp_dir 后临时目录可写（功能修复）', fs.existsSync(target),
      '临时目录仍写不了 —— D3 没生效');
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ③ 剥离 temp SID → 又写不了（证明 SID 必需，不只是"多授了个目录"）
  {
    const s = setupD3();
    const target = path.join(s.td, 'c.txt');
    sp(EXE, ['--policy', s.polTemp, '--', nodeExe, '-e', writeCode(target)], {
      encoding: 'utf8', timeout: 30000,
      env: { ...process.env, JLC_SB_DROP: 'temp' },
    });
    check('★★ D3：剥离 temp SID 后临时目录不可写（SID 必需）', !fs.existsSync(target),
      '剥离 SID 仍能写 —— 说明授权来自别处，D3 的 SID 不是必需');
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ④ 工作区仍能写（D3 没破坏工作区）
  {
    const s = setupD3();
    const target = path.join(s.w, 'd.txt');
    sp(EXE, ['--policy', s.polTemp, '--', nodeExe, '-e', writeCode(target)],
      { encoding: 'utf8', timeout: 30000 });
    check('★ D3：传 temp_dir 后工作区仍可写', fs.existsSync(target), '');
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ⑤ 工作区外仍不可写（D3 没放宽别处）
  {
    const s = setupD3();
    const target = path.join(s.dir, 'outside.txt');
    sp(EXE, ['--policy', s.polTemp, '--', nodeExe, '-e', writeCode(target)],
      { encoding: 'utf8', timeout: 30000 });
    check('★ D3：传 temp_dir 后工作区外仍不可写（没放宽别处）', !fs.existsSync(target), '');
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ⑥ temp_dir == workspace 被拒（防权限发散：同一目录拿到两个 SID）
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-d3c-'));
    const w = path.join(dir, 'ws');
    fs.mkdirSync(w, { recursive: true });
    const pol = path.join(dir, 'p.json');
    fs.writeFileSync(pol, JSON.stringify(
      { write_scope: 'workspace', workspace: w, temp_dir: w }, null, 2));
    const r = sp(EXE, ['--policy', pol, '--', nodeExe, '-e', '1'],
      { encoding: 'utf8', timeout: 30000 });
    check('★★ D3：temp_dir == workspace 被拒（125）', r.status === 125,
      'exit=' + r.status + ' err=' + (r.stderr || '').split('\n')[0].slice(0, 80));
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ⑦ temp_dir 不存在被拒（fail-closed，不静默跳过）
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-d3d-'));
    const w = path.join(dir, 'ws');
    fs.mkdirSync(w, { recursive: true });
    const pol = path.join(dir, 'p.json');
    fs.writeFileSync(pol, JSON.stringify(
      { write_scope: 'workspace', workspace: w, temp_dir: path.join(dir, 'nope') }, null, 2));
    const r = sp(EXE, ['--policy', pol, '--', nodeExe, '-e', '1'],
      { encoding: 'utf8', timeout: 30000 });
    check('★ D3：temp_dir 不存在被拒（125）', r.status === 125,
      'exit=' + r.status);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ⑫ ★★ 脚本解析：.cmd/.bat/.ps1 必须由解释器执行
{
  const { spawnSync: sp } = require('child_process');

  function setupS() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-script-'));
    const w = path.join(dir, 'ws');
    const td = path.join(dir, 'temp');
    fs.mkdirSync(w, { recursive: true });
    fs.mkdirSync(td, { recursive: true });
    const pol = path.join(dir, 'p.json');
    fs.writeFileSync(pol, JSON.stringify(
      { write_scope: 'workspace', workspace: w, temp_dir: td }, null, 2));
    return { dir, w, td, pol };
  }

  function runIn(pol, argv, env) {
    const r = sp(EXE, ['--policy', pol, '--', ...argv], {
      encoding: 'utf8', timeout: 90000,
      env: { ...process.env, ...(env || {}) },
    });
    return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  }

  // ① ★★ npm --version（无扩展名，靠 PATHEXT 解析到 npm.cmd）
  {
    const s = setupS();
    const r = runIn(s.pol, ['npm', '--version']);
    check('★★ 脚本解析：npm --version 在沙箱内可跑（无扩展名 → PATHEXT）',
      r.status === 0 && /^\d+\./.test(r.out),
      'exit=' + r.status + ' out=' + r.out.slice(0, 30) + ' err=' + r.err.split('\n')[0].slice(0, 80));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ② npm.cmd 显式扩展名
  {
    const s = setupS();
    const r = runIn(s.pol, ['npm.cmd', '--version']);
    check('★ 脚本解析：npm.cmd 显式扩展名可跑', r.status === 0 && /^\d+\./.test(r.out),
      'exit=' + r.status);
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ③ PE 不被改写（node 仍是 Native）
  {
    const s = setupS();
    const r = runIn(s.pol, [nodeExe, '-e', 'console.log("PE-OK")']);
    check('★ 脚本解析：PE 不被改写（node -e 正常）',
      r.status === 0 && r.out === 'PE-OK', 'exit=' + r.status + ' out=' + r.out.slice(0, 30));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ④ 工作区内的 .cmd 文件
  {
    const s = setupS();
    const cmdPath = path.join(s.w, 'test.cmd');
    fs.writeFileSync(cmdPath, '@echo off\necho CMD-FILE-OK\n', 'utf8');
    const r = runIn(s.pol, [cmdPath]);
    check('★ 脚本解析：工作区内 .cmd 可跑', r.status === 0 && r.out.includes('CMD-FILE-OK'),
      'exit=' + r.status + ' out=' + r.out.slice(0, 30));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ⑤ .ps1 用 -File（不是 -Command）
  {
    const s = setupS();
    const psPath = path.join(s.w, 'test.ps1');
    fs.writeFileSync(psPath, 'Write-Output "PS-FILE-OK"\n', 'utf8');
    const r = runIn(s.pol, ['powershell.exe', '-NoProfile', '-File', psPath]);
    check('★ 脚本解析：.ps1 用 -File 可跑', r.status === 0 && r.out.includes('PS-FILE-OK'),
      'exit=' + r.status + ' out=' + r.out.slice(0, 30));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // ⑥ 不存在的命令仍然失败（不是"什么都放过"）
  {
    const s = setupS();
    const r = runIn(s.pol, ['definitely-not-a-real-command-xyz', '--version']);
    check('★★ 脚本解析：不存在的命令仍然失败（没有变成"什么都放过"）',
      r.status !== 0, 'exit=' + r.status + '（不该是 0）');
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
}

// ⑬ ★★ 第 14 步：PID 树清理（验收 39/40/41）
{
  const { spawnSync: sp } = require('child_process');

  function setupPT() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-pt-'));
    const w = path.join(dir, 'ws');
    const td = path.join(dir, 'temp');
    fs.mkdirSync(w, { recursive: true });
    fs.mkdirSync(td, { recursive: true });
    const pol = path.join(dir, 'p.json');
    fs.writeFileSync(pol, JSON.stringify(
      { write_scope: 'workspace', workspace: w, temp_dir: td }, null, 2));
    return { dir, w, pol };
  }

  function runPT(pol, argv) {
    const r = sp(EXE, ['--policy', pol, '--', ...argv], {
      encoding: 'utf8', timeout: 90000,
    });
    return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
  }

  function alive(pid) {
    const r = sp('tasklist', ['/FI', 'PID eq ' + pid, '/NH', '/FO', 'CSV'], {
      encoding: 'utf8', timeout: 15000,
    });
    return (r.stdout || '').includes(String(pid));
  }

  // 验收 39：探测到外部 Job 并如实降级
  {
    const s = setupPT();
    const r = runPT(s.pol, [nodeExe, '-e', 'console.log("OK")']);
    check('★★ 验收 39：探测到外部 Job 并输出 job-degraded（不假装有保护）',
      /job-degraded/.test(r.err),
      'stderr=' + r.err.split('\n').filter((l) => l.includes('jlc-sandbox')).join(' | ').slice(0, 160));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // 验收 40：后台孙进程被清理
  {
    const s = setupPT();
    const pidFile = path.join(s.w, 'gc.pid');
    const code =
      'const {spawn}=require("child_process"),fs=require("fs");' +
      'const c=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{detached:true,stdio:"ignore"});' +
      'fs.writeFileSync(' + JSON.stringify(pidFile) + ', String(c.pid));' +
      'c.unref();' +
      'console.log("SPAWNED");';

    const r = runPT(s.pol, [nodeExe, '-e', code]);
    let gcPid = null;
    if (fs.existsSync(pidFile)) gcPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);

    if (gcPid !== null && !Number.isNaN(gcPid)) {
      sp(nodeExe, ['-e', 'setTimeout(()=>{},300)'], { timeout: 5000 });
      const stillAlive = alive(gcPid);
      check('★★ 验收 40：后台孙进程在命令结束后被清理', !stillAlive,
        '孙进程 ' + gcPid + ' 还活着 —— PID 树兜底失效');
      if (stillAlive) sp('taskkill', ['/PID', String(gcPid), '/T', '/F'], { timeout: 15000 });
    } else {
      check('★★ 验收 40：后台孙进程在命令结束后被清理', false,
        '没拿到孙进程 PID（spawn 可能失败）；stderr=' + r.err.slice(0, 120));
    }
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // 验收 41：诊断带 jlc-sandbox-note: 前缀（第 19 步修正）
  {
    const s = setupPT();
    const r = runPT(s.pol, [nodeExe, '-e', 'console.log("OK")']);
    /*
     * 〔第 19 步修正〕诊断信息现在是 jlc-sandbox-note: 前缀。
     * 沿用故障前缀会让"每一次成功都被判成沙箱失败"（这是本步修的 bug）。
     */
    const lines = r.err.split('\n').filter((l) => l.trim() !== '');
    check('★ 验收 41：诊断信息带 jlc-sandbox-note: 前缀',
      lines.length > 0 && lines.every((l) => l.startsWith('jlc-sandbox-note:')),
      'stderr 行：' + lines.join(' | ').slice(0, 160));
    check('★★ 诊断信息不用故障前缀（否则成功会被误判为 sandbox-failed）',
      !lines.some((l) => l.startsWith('jlc-sandbox:')),
      '出现了故障前缀：' + lines.filter((l) => l.startsWith('jlc-sandbox:')).join(' | '));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // 对照：普通命令不被杀坏
  {
    const s = setupPT();
    const r = runPT(s.pol, [nodeExe, '-e', 'setTimeout(()=>console.log("DONE"),200)']);
    check('★ PID 树清理：普通命令仍正常完成（没杀坏自己）',
      r.status === 0 && r.out === 'DONE', 'exit=' + r.status + ' out=' + r.out.slice(0, 30));
    fs.rmSync(s.dir, { recursive: true, force: true });
  }

  // 对照：npm 仍可用（清理没影响脚本解析）
  {
    const s = setupPT();
    const r = runPT(s.pol, ['npm', '--version']);
    check('★ PID 树清理：npm --version 仍可用', r.status === 0 && /^\d+\./.test(r.out),
      'exit=' + r.status);
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
}

console.log('\n================');
console.log(failed === 0 ? '沙箱 S1 回归验收通过' : failed + ' 条未通过');
process.exit(failed === 0 ? 0 : 1);
