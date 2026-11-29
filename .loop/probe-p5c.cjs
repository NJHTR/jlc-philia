#!/usr/bin/env node
/**
 * 探针 P5c：修正 U11 的判读错误。
 *
 * 〔上一轮错在哪〕
 * P5 里我用 `fs.openSync(pipeName)` 当"客户端连接"——那是**文件 API**，
 * 对管道名会 EPERM。所以看到 EPERM 就判成"沙箱拒绝了管道"。
 *
 * P5b 分开测后发现：`listen` 成功、只有"用文件方式打开管道名"失败。
 * **说明管道能创建**，是我测法错了。
 *
 * 本轮用 Node 的 net.connect（正确的管道客户端）重测。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p5c-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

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

/*
 * 用 net.connect 连接（Node 内部用正确的管道 API）。
 * 关键：不要用 fs.openSync 去开管道名。
 */
const code = `
const net = require('net');
const name = '\\\\\\\\.\\\\pipe\\\\jlc-p5c-' + process.pid;
const steps = [];

const server = net.createServer((sock) => { sock.end('PONG'); });
server.on('error', (e) => {
  steps.push({ step: 'listen', ok: false, code: e.code });
  console.log(JSON.stringify(steps));
  process.exit(0);
});

server.listen(name, () => {
  steps.push({ step: 'listen', ok: true });
  const client = net.connect(name);
  let data = '';
  client.on('connect', () => steps.push({ step: 'connect', ok: true }));
  client.on('data', (d) => { data += d.toString(); });
  client.on('error', (e) => {
    steps.push({ step: 'connect', ok: false, code: e.code });
    server.close(() => { console.log(JSON.stringify(steps)); process.exit(0); });
  });
  client.on('end', () => {
    steps.push({ step: 'recv', ok: data === 'PONG', got: data });
    server.close(() => { console.log(JSON.stringify(steps)); process.exit(0); });
  });
});

setTimeout(() => { console.log(JSON.stringify(steps)); process.exit(0); }, 4000);
`;

function report(label, r) {
  console.log(`--- ${label} (exit=${r.status}) ---`);
  try {
    for (const s of JSON.parse(r.out.trim())) {
      console.log('    ' + s.step.padEnd(8) + (s.ok ? 'OK' : 'FAIL ' + (s.code || ''))
        + (s.got !== undefined ? '  got=' + JSON.stringify(s.got) : ''));
    }
  } catch {
    console.log('    out=' + JSON.stringify(r.out.slice(0, 200)));
  }
}

console.log('=== 修正后的 U11：命名管道 ===\n');
const plain = runPlain(code);
const boxed = runSandboxed(code);
report('无沙箱（对照）', plain);
report('沙箱内', boxed);

// 判读
const plainFull = plain.out.includes('"step":"recv","ok":true');
const boxedFull = boxed.out.includes('"step":"recv","ok":true');

console.log('\n=== 判读 ===');
if (!plainFull) {
  console.log('INCONCLUSIVE：无沙箱时管道链路也不完整，用例不成立。');
} else if (boxedFull) {
  console.log('PASS（发现风险）：沙箱内**完整可建、可连、可收发**命名管道。');
  console.log('  → 管道不受工作区 ACL 约束。');
  console.log('  → 安全含义：agent 可在沙箱内建本地 IPC 端点，');
  console.log('    本地其他进程能连上 —— 这是绕过文件审计的通信通道。');
  console.log('  → 设计 §8.6 不变式 3「只约束文件影响」必须写明这条。');
} else {
  console.log('PASS（更强隔离）：无沙箱能跑通，沙箱内链路不完整。');
  console.log('  → 受限令牌会在某一环拒绝管道。');
  console.log('  → 需记录是"创建被拒"还是"连接被拒"（见上面的分步输出）。');
}

fs.rmSync(tmp, { recursive: true, force: true });
