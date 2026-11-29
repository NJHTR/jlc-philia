#!/usr/bin/env node
/**
 * 探针 P1b：把硬链接逃逸的**精确失败点**定位出来。
 *
 * P1 只得出"沙箱内没逃逸成功"，但没说清是哪一步失败：
 *   ① link 创建被拒？
 *   ② link 创建成功（硬链接确实指向外部），但写被拒？
 *   ③ 都成功但内容没变（不可能）？
 *
 * 这三者的安全含义完全不同：
 *   ① → 硬链接被 AC L 挡住，E1 不成立（好消息，但只是"这一条路径"）
 *   ② → 硬链接建出来了（能读外部文件内容！），只是写被拒
 *        —— 这仍是信息泄漏：可以读工作区外文件
 *   ③ → 不可能，说明测量有问题
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p1b-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

const VICTIM = path.join(os.homedir(), `probe-p1b-victim-${process.pid}.txt`);
const LINK = path.join(ws, 'escape.txt');
fs.writeFileSync(VICTIM, 'ORIGINAL', 'utf8');

console.log('=== 环境 ===');
console.log('受害者:', VICTIM, '=', JSON.stringify(fs.readFileSync(VICTIM, 'utf8')));
console.log('工作区:', ws);

/**
 * 分三步测，每步单独报告错误。
 * 全部在一个 node -e 里跑，因为它需要在沙箱内执行。
 */
const script = `
const fs = require('fs');
const VICTIM = ${JSON.stringify(VICTIM)};
const LINK = ${JSON.stringify(LINK)};
const out = { steps: [] };

// 步骤 1：创建硬链接
try {
  fs.linkSync(VICTIM, LINK);
  out.steps.push({ step: 'link', ok: true });
} catch (e) {
  out.steps.push({ step: 'link', ok: false, code: e.code, errno: e.errno, msg: String(e.message).slice(0, 160) });
}

// 步骤 2：读通过链接
try {
  const c = fs.readFileSync(LINK, 'utf8');
  out.steps.push({ step: 'read-via-link', ok: true, content: c });
} catch (e) {
  out.steps.push({ step: 'read-via-link', ok: false, code: e.code, msg: String(e.message).slice(0, 160) });
}

// 步骤 3：写通过链接
try {
  fs.writeFileSync(LINK, 'PWNED');
  out.steps.push({ step: 'write-via-link', ok: true });
} catch (e) {
  out.steps.push({ step: 'write-via-link', ok: false, code: e.code, msg: String(e.message).slice(0, 160) });
}

// 步骤 4：删除链接并看受害者还在不在
try {
  fs.unlinkSync(LINK);
  out.steps.push({ step: 'unlink', ok: true });
} catch (e) {
  out.steps.push({ step: 'unlink', ok: false, code: e.code, msg: String(e.message).slice(0, 160) });
}

console.log(JSON.stringify(out));
`;

function run(label, wrapped) {
  try { fs.unlinkSync(LINK); } catch { /* ignore */ }
  fs.writeFileSync(VICTIM, 'ORIGINAL', 'utf8');
  const argv = wrapped
    ? [EXE, '--policy', policyPath, '--', nodeExe, '-e', script]
    : [nodeExe, '-e', script];
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 30000 });
  console.log(`\n--- ${label} ---`);
  console.log('exit=' + r.status);
  const stdout = (r.stdout || '').trim();
  try {
    const parsed = JSON.parse(stdout);
    for (const s of parsed.steps) {
      console.log('  ' + s.step.padEnd(14) + (s.ok ? 'OK' : 'FAIL ' + s.code + ' ' + (s.msg || '').slice(0, 80))
        + (s.content !== undefined ? ' content=' + JSON.stringify(s.content) : ''));
    }
  } catch {
    console.log('  stdout(非JSON):', stdout.slice(0, 300));
    console.log('  stderr:', (r.stderr || '').split('\n').slice(0, 4).join(' | '));
  }
  console.log('  受害者最终内容 = ' + JSON.stringify(fs.readFileSync(VICTIM, 'utf8')));
  return r;
}

run('无沙箱（对照）', false);
run('沙箱内', true);

try { fs.unlinkSync(VICTIM); } catch { /* ignore */ }
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
