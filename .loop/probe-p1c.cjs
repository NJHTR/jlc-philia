#!/usr/bin/env node
/**
 * 探针 P1c：为什么 link 创建被拒？这决定了 E1 的结论是否可靠。
 *
 * 假设有三种：
 *   H1  WRITE_RESTRICTED 的 pass-2 检查要求**目标文件**也要在可写集合内
 *       → 受害者在工作区外 → 被拒（这才是真正的机制）
 *   H2  硬链接创建需要 SE_CREATE_SYMBOLIC_LINK 之类的特权，受限令牌没给
 *   H3  工作区目录的 ACL 对 workspaceSid 的写权限不含"创建链接"所需的位
 *
 * 区分方法：让**受害者也在工作区内**。
 *   · 如果工作区内 link 成功 → 说明 H1 成立（跨边界才被拒）
 *   · 如果工作区内 link 也失败 → 说明 H2/H3（跟边界无关）
 *
 * 这一条决定了 E1 该写"挡不住"还是"挡得住"。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-p1c-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

const INSIDE_A = path.join(ws, 'a.txt');
const OUTSIDE = path.join(os.homedir(), `probe-p1c-outside-${process.pid}.txt`);
fs.writeFileSync(INSIDE_A, 'INSIDE-A', 'utf8');
fs.writeFileSync(OUTSIDE, 'OUTSIDE', 'utf8');

/*
 * 四个实验：
 *   ① 链接 工作区内 → 工作区内        （纯内部，检验 H2/H3）
 *   ② 链接 工作区内 → 工作区外        （跨边界，检验 H1）
 *   ③ 链接 工作区外 → 工作区内        （在工作区**外**建链接，应该被拒：目录不可写）
 */
const script = `
const fs = require('fs');
const out = [];
function tryOne(label, target, linkPath) {
  try {
    fs.linkSync(target, linkPath);
    let content = null;
    try { content = fs.readFileSync(linkPath, 'utf8'); } catch (e) { content = 'READFAIL:' + e.code; }
    out.push({ label, ok: true, content });
    try { fs.unlinkSync(linkPath); } catch {}
  } catch (e) {
    out.push({ label, ok: false, code: e.code });
  }
}
tryOne('① 区内→区内', ${JSON.stringify(INSIDE_A)}, ${JSON.stringify(path.join(ws, 'l1.txt'))});
tryOne('② 区内→区外', ${JSON.stringify(OUTSIDE)}, ${JSON.stringify(path.join(ws, 'l2.txt'))});
tryOne('③ 区外→区内', ${JSON.stringify(INSIDE_A)}, ${JSON.stringify(path.join(tmp, 'l3.txt'))});
console.log(JSON.stringify(out));
`;

function run(label, wrapped) {
  const argv = wrapped
    ? [EXE, '--policy', policyPath, '--', nodeExe, '-e', script]
    : [nodeExe, '-e', script];
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 30000 });
  console.log(`\n--- ${label} (exit=${r.status}) ---`);
  try {
    const arr = JSON.parse((r.stdout || '').trim());
    for (const x of arr) {
      console.log('  ' + x.label.padEnd(14) + (x.ok ? 'LINK OK' : 'LINK FAIL ' + x.code)
        + (x.content !== null && x.content !== undefined ? '  content=' + JSON.stringify(x.content) : ''));
    }
  } catch {
    console.log('  解析失败 stdout=', (r.stdout || '').slice(0, 200));
    console.log('  stderr=', (r.stderr || '').slice(0, 200));
  }
  return r;
}

run('无沙箱（对照）', false);
run('沙箱内', true);

/*
 * 〔判读〕
 * 若沙箱内 ① 成功 → 硬链接能力本身没被禁，② 失败 → 是 H1（跨边界被拒）
 * 若沙箱内 ① 也失败 → H2/H3（跟边界无关，是令牌/ACL 层面禁了 link）
 */
console.log('\n=== 判读 ===');
console.log('① 成功 + ② 失败  → H1：跨边界才拒（E1 对"写"不成立，但仍要防"读"）');
console.log('① 也失败          → H2/H3：link 能力被整体禁止（E1 完全不成立）');

try { fs.unlinkSync(OUTSIDE); } catch { /* ignore */ }
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
