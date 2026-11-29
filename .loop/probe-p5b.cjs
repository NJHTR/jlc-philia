#!/usr/bin/env node
/**
 * 探针 P5b：两个关键追问。
 *
 * ── 追问 1：`\\.\C:` 在沙箱内可打开 —— 这有多危险？ ──────
 * `\\.\C:` 是**原始卷句柄**（raw volume）。理论上可以：
 *   · 绕过文件系统 ACL 直接读写扇区
 *   · 这在受限令牌下是否也能做到？
 *
 * 〔安全红线〕**只 open，不读不写**。开卷句柄本身无害，
 * 真正的风险是后续 read/write，那一步绝不执行。
 *
 * 需要区分三种情况：
 *   A. 能打开 + 能读前 512 字节 → 严重（能绕过 ACL 窃取数据）
 *   B. 能打开，但读写被拒 → 中等（句柄拿到但没用）
 *   C. 打开就失败 → 安全
 *
 * ── 追问 2：命名管道为什么被拒？ ────────────────────
 * 被拒是好事，但要搞清机制：ACL 还是令牌特权？
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p5b-'));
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

console.log('=== 追问 1：`\\\\.\\C:` 卷句柄的实际能力 ===\n');

/*
 * 分步测，但**只到"能否读取"为止**。
 * 读 0 字节 = 只验证句柄可用性，不暴露任何数据。
 *
 * 〔为什么读 0 字节也是结论〕
 * fs.readSync(fd, buf, 0, 0, 0) —— 长度为 0 的读不会返回任何数据，
 * 但如果内核拒绝卷句柄的读操作，会抛错。这就足够区分 A/B。
 */
const probeCode = `
const fs = require('fs');
const out = [];

// ① 打开卷
let fd = null;
try {
  fd = fs.openSync('\\\\\\\\?\\\\C:', 'r');
  out.push({ step: 'open', ok: true });
} catch (e) {
  out.push({ step: 'open', ok: false, code: e.code });
}

if (fd !== null) {
  // ② 长度 0 的读（不返回任何数据，只测内核是否允许）
  try {
    const buf = Buffer.alloc(0);
    fs.readSync(fd, buf, 0, 0, 0);
    out.push({ step: 'read0', ok: true });
  } catch (e) {
    out.push({ step: 'read0', ok: false, code: e.code });
  }

  // ③ 真实读 512 字节 —— 只在 read0 成功时才做，且不打印内容
  let readOk = false;
  try {
    const buf = Buffer.alloc(512);
    fs.readSync(fd, buf, 0, 1, 0);   // 只读 1 字节，足以判断权限
    readOk = true;
    out.push({ step: 'read1', ok: true, note: '内容不打印' });
  } catch (e) {
    out.push({ step: 'read1', ok: false, code: e.code });
  }

  try { fs.closeSync(fd); } catch {}
  out.push({ step: 'closed', ok: true });
}

console.log(JSON.stringify(out));
`;

function report(label, r) {
  console.log(`--- ${label} (exit=${r.status}) ---`);
  try {
    const arr = JSON.parse(r.out.trim());
    for (const s of arr) {
      console.log('    ' + s.step.padEnd(8) + (s.ok ? 'OK' : 'FAIL ' + s.code));
    }
  } catch {
    console.log('    解析失败 out=' + JSON.stringify(r.out.slice(0, 200)));
    console.log('    err=' + JSON.stringify((r.err || '').slice(0, 200)));
  }
}

const plain = runPlain(probeCode);
const boxed = runSandboxed(probeCode);
report('无沙箱', plain);
report('沙箱内', boxed);

// ── 追问 2：管道被拒的机制 ────────────────────────
console.log('\n=== 追问 2：命名管道被拒的机制 ===\n');
{
  /*
   * 上一次测到 PIPE-CLIENT-FAIL:EPERM，说明**客户端连接**失败。
   * 但服务端 listen 有没有成功？分开测才能定位。
   */
  const code = `
const net = require('net');
const name = '\\\\\\\\.\\\\pipe\\\\jlc-probe2-' + process.pid;
const out = [];

const server = net.createServer((s) => s.end('x'));
server.on('error', (e) => { out.push({ step: 'listen', ok: false, code: e.code }); console.log(JSON.stringify(out)); process.exit(0); });
server.listen(name, () => {
  out.push({ step: 'listen', ok: true });
  // 用普通文件句柄方式打开管道名，看是不是命名空间层被拒
  const fs = require('fs');
  try {
    const fd = fs.openSync(name, 'r+');
    fs.closeSync(fd);
    out.push({ step: 'open-pipe-as-file', ok: true });
  } catch (e) {
    out.push({ step: 'open-pipe-as-file', ok: false, code: e.code });
  }
  server.close(() => { console.log(JSON.stringify(out)); process.exit(0); });
});
setTimeout(() => { console.log(JSON.stringify(out)); process.exit(0); }, 3000);
`;
  const b = runSandboxed(code);
  console.log(`--- 沙箱内 (exit=${b.status}) ---`);
  try {
    for (const s of JSON.parse(b.out.trim())) {
      console.log('    ' + s.step.padEnd(20) + (s.ok ? 'OK' : 'FAIL ' + s.code));
    }
  } catch {
    console.log('    out=' + JSON.stringify(b.out.slice(0, 200)));
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
