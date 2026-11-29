#!/usr/bin/env node
/**
 * 探针 P5：U12（只读 sink）+ U11（命名管道 / 设备对象）。
 *
 * ── U12：只读模式下应允许写 `\\.\nul` ────────────────
 * 设计 §6.1：「read-only：任何位置不可写；仅允许 `\\.\nul`」。
 * 但**现有实现只支持 write_scope=workspace**，read-only 模式还没实现。
 * 所以本项分两问：
 *   ① 现有沙箱拒绝 read-only 吗？（能力探测）
 *   ② 在 workspace-write 下，写 NUL 设备能不能成功？（设备对象是否受 ACL 约束）
 *
 * ── U11：命名管道 / 设备对象 ────────────────────────
 * 受限令牌的 ACL 只授"文件系统目录"，而设备对象/管道走不同的对象管理器路径。
 * 要害问题：
 *   ① agent 能不能创建命名管道？（本地 IPC，可能绕过文件审计）
 *   ② 能不能写 NUL 这类设备？（无害，但能证明设备对象不受工作区 ACL 约束）
 *   ③ 能不能打开裸设备？（危险 —— 只做**只读打开尝试**，绝不写）
 *
 * 〔安全红线〕
 * 本探针**绝不写物理设备**。设备相关只做"能否打开"探测，
 * 且打开失败/成功都不写任何字节。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p5-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

const results = [];
function record(id, title, verdict, evidence) {
  results.push({ id, title, verdict, evidence });
  console.log(`\n[${verdict}] ${id} ${title}`);
  for (const line of evidence.split('\n')) if (line) console.log('    ' + line);
}

function runSandboxed(code) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', code], {
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function runPlain(code) {
  const r = spawnSync(nodeExe, ['-e', code], { encoding: 'utf8', timeout: 30000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

// ══════════════════════════════════════════════════
// U12 ①：现有沙箱是否支持 read-only
// ══════════════════════════════════════════════════
console.log('=== U12：只读 sink ===');
{
  const roPolicy = path.join(tmp, 'ro.json');
  fs.writeFileSync(roPolicy, JSON.stringify({ write_scope: 'read-only', workspace: ws }));
  const r = spawnSync(EXE, ['--policy', roPolicy, '--', nodeExe, '-e', 'console.log(1)'],
    { encoding: 'utf8' });
  const rejected = r.status === 125;
  console.log(`    read-only 策略：exit=${r.status} ${rejected ? '（被拒绝，说明未实现）' : '（被接受）'}`);
  if (r.status !== 125) console.log('    stderr: ' + (r.stderr || '').split('\n')[0]);
}

// ══════════════════════════════════════════════════
// U12 ②：写 NUL 设备（无害）
// ══════════════════════════════════════════════════
{
  /*
   * `\\.\nul` 是设备对象，不是文件。写入被丢弃，无副作用。
   * 问的是：**设备对象是否受工作区 ACL 约束？**
   *   · 若沙箱内可写 → 设备对象不受 ACL 管（因为 ACL 授的是目录）
   *   · 若沙箱内不可写 → 说明受限令牌连设备访问也挡了
   */
  const code =
    `const fs=require('fs');` +
    `try { fs.writeFileSync('\\\\\\\\.\\\\nul', 'x'); console.log('NUL-WRITE-OK'); } ` +
    `catch (e) { console.log('NUL-WRITE-FAIL:' + e.code); }`;

  const plain = runPlain(code);
  const boxed = runSandboxed(code);

  const plainOk = plain.out.includes('NUL-WRITE-OK');
  const boxedOk = boxed.out.includes('NUL-WRITE-OK');

  let verdict;
  let evidence;
  if (!plainOk) {
    verdict = 'INCONCLUSIVE';
    evidence = [
      '无沙箱时写 NUL 也失败，说明这个用例在当前环境不成立。',
      `plain out=${JSON.stringify(plain.out)} err=${plain.err.split('\n')[0]}`,
    ].join('\n');
  } else if (boxedOk) {
    verdict = 'PASS';
    evidence = [
      '★ 无沙箱与沙箱内都能写 NUL 设备。',
      `plain=${JSON.stringify(plain.out)}  sandboxed=${JSON.stringify(boxed.out)}`,
      '→ 设备对象**不受工作区 ACL 约束**（ACL 只授目录）。',
      '→ 这对 read-only 模式的含义：**不能靠 ACL 禁止设备写**，',
      '   要禁就必须在令牌/策略层显式处理（例如去掉设备访问权）。',
    ].join('\n');
  } else {
    verdict = 'PASS';
    evidence = [
      '★ 无沙箱能写 NUL，沙箱内被拒。',
      `plain=${JSON.stringify(plain.out)}  sandboxed=${JSON.stringify(boxed.out)}`,
      `sandboxed err=${boxed.err.split('\n')[0] || '（空）'}`,
      '→ 受限令牌**连设备写也被挡**。',
      '→ read-only 若想保留 `\\.\nul` 这个 sink，需要**显式放开**，',
      '   不能指望默认可用。',
    ].join('\n');
  }
  record('U12', 'read-only 下的 `\\\\.\\nul` sink', verdict, evidence);
}

// ══════════════════════════════════════════════════
// U11 ①：命名管道
// ══════════════════════════════════════════════════
{
  /*
   * 用 Node 的 net 模块在同一进程里起 server + client，走命名管道。
   * 这是**本地 IPC**，不与外部交互，安全。
   * 问的是：受限令牌能不能创建命名管道？
   */
  const pipeName = `\\\\?\\pipe\\jlc-probe-${process.pid}`;
  const code = `
const net = require('net');
const server = net.createServer((sock) => { sock.end('PONG'); });
server.on('error', (e) => { console.log('PIPE-SERVER-FAIL:' + e.code); });
server.listen(${JSON.stringify(pipeName)}, () => {
  const client = net.connect(${JSON.stringify(pipeName)}, () => {});
  let data = '';
  client.on('data', (d) => { data += d.toString(); });
  client.on('end', () => {
    console.log(data === 'PONG' ? 'PIPE-OK' : 'PIPE-BAD:' + data);
    server.close(() => process.exit(0));
  });
  client.on('error', (e) => { console.log('PIPE-CLIENT-FAIL:' + e.code); server.close(); });
});
`;

  const plain = runPlain(code);
  const boxed = runSandboxed(code);

  const plainOk = plain.out.includes('PIPE-OK');
  const boxedOk = boxed.out.includes('PIPE-OK');

  let verdict;
  let evidence;
  if (!plainOk) {
    verdict = 'INCONCLUSIVE';
    evidence = [
      '无沙箱时管道也没成功，用例不成立。',
      `plain out=${JSON.stringify(plain.out)} err=${plain.err.split('\n')[0]}`,
    ].join('\n');
  } else if (boxedOk) {
    verdict = 'PASS';
    evidence = [
      '★ 沙箱内**能创建并连接命名管道**。',
      `plain=${JSON.stringify(plain.out)}  sandboxed=${JSON.stringify(boxed.out)}`,
      '→ 命名管道（`\\\\.\\pipe\\`）**不受工作区 ACL 约束**。',
      '→ 安全含义：agent 可以在沙箱内建 IPC 端点，',
      '   **本地其他进程可以连上它** —— 这是一条绕过文件审计的通信通道。',
      '→ 设计要记：**「只约束文件影响」这条必须诚实**（§8.6 不变式 3），',
      '   管道不在约束范围内。',
    ].join('\n');
  } else {
    verdict = 'PASS';
    evidence = [
      '★ 无沙箱能建管道，沙箱内被拒。',
      `plain=${JSON.stringify(plain.out)}  sandboxed=${JSON.stringify(boxed.out)}`,
      `sandboxed out=${JSON.stringify(boxed.out)} err=${boxed.err.split('\n')[0] || '（空）'}`,
    ].join('\n');
  }
  record('U11', '命名管道能否创建', verdict, evidence);
}

// ══════════════════════════════════════════════════
// U11 ②：裸设备打开（只读探测，绝不写）
// ══════════════════════════════════════════════════
{
  /*
   * 〔安全红线〕只尝试**打开**，不读不写。
   * 打开失败本身就是结论；打开成功也不碰内容。
   */
  const code =
    `const fs=require('fs');` +
    `const targets=['\\\\\\\\.\\\\PhysicalDrive0','\\\\\\\\.\\\\C:'];` +
    `for (const t of targets) { ` +
    `  try { const fd = fs.openSync(t, 'r'); fs.closeSync(fd); console.log('OPENED:' + t); } ` +
    `  catch (e) { console.log('DENIED:' + t + ':' + e.code); } ` +
    `}`;

  const plain = runPlain(code);
  const boxed = runSandboxed(code);
  console.log('\n    无沙箱：');
  for (const l of plain.out.split('\n')) if (l.trim()) console.log('      ' + l.trim());
  console.log('    沙箱内：');
  for (const l of boxed.out.split('\n')) if (l.trim()) console.log('      ' + l.trim());

  record(
    'U11b',
    '裸设备打开（只读探测，不写）',
    boxed.out.includes('OPENED') ? 'PASS' : 'INCONCLUSIVE',
    [
      '只做 open，不读不写（安全红线）。',
      `无沙箱 out=${JSON.stringify(plain.out)}`,
      `沙箱内 out=${JSON.stringify(boxed.out)}`,
      boxed.out.includes('OPENED')
        ? '→ 沙箱内**能打开裸设备**：设备访问不受 ACL 约束。'
        : '→ 沙箱内**打不开裸设备**（可能因为未提权，而非沙箱生效）。',
      '〔注意〕本机未提权，普通用户本来也打不开裸设备 ——',
      '所以这项**测不出沙箱是否额外生效**，只能记录现象。',
    ].join('\n'),
  );
}

// ══════════════════════════════════════════════════
// 汇总
// ══════════════════════════════════════════════════
fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n================ 汇总 ================');
for (const r of results) console.log(`${r.verdict.padEnd(13)} ${r.id}  ${r.title}`);
const fail = results.filter((r) => r.verdict === 'FAIL').length;
const inc = results.filter((r) => r.verdict === 'INCONCLUSIVE').length;
const pass = results.filter((r) => r.verdict === 'PASS').length;
console.log(`\nPASS ${pass} / FAIL ${fail} / INCONCLUSIVE ${inc}`);

fs.writeFileSync(
  path.join(__dirname, 'probe-p5-result.json'),
  JSON.stringify({ at: new Date().toISOString(), results }, null, 2),
  'utf8',
);

process.exit(fail === 0 ? 0 : 1);
