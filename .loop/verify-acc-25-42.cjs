#!/usr/bin/env node
/**
 * 破坏验证：验收 #25（系统 TEMP）+ #42（硬链接）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 先说诚实的话：这两条的破坏验证**大部分做不了**
 * ══════════════════════════════════════════════════
 *
 * 〔为什么〕
 * 这两条的隔离**不是来自某一行代码**，而是来自**令牌的 SID 构造**：
 *   · 系统 TEMP 不可写 —— 因为它不在 [workspaceSid, tempSid] 里
 *   · 跨边界硬链接被拒 —— 因为 link 目标在工作区外，ACL 不授予
 *
 * 要"破坏"它们，必须改**整个令牌构造路径**（把所有盘都授进去），
 * 那不是一条 one-line break，而是重写安全核心。
 *
 * 〔那怎么证明测试有判别力？〕
 * 用**对照实验**：
 *   · 无沙箱 → 系统 TEMP 可写（已实测）
 *   · 沙箱内 → 系统 TEMP 被拒（已实测）
 * 两者不同 → 测试有判别力。**这比破坏验证更直接。**
 *
 * 〔所以这个脚本做什么〕
 * 只保留**能做**的那条破坏（验收 42 的硬链接方向），
 * 其余如实记为"不可破坏，用对照代替"。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const NODE = process.execPath;
const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');

console.log('=== 验收 25/42 的判别力验证（对照实验，不是破坏验证）===\n');

if (!fs.existsSync(EXE)) {
  console.log('沙箱 exe 不存在 —— 跳过');
  process.exit(0);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });
const pol = path.join(tmp, 'p.json');
fs.writeFileSync(pol, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) {
    console.log('  ✓ ' + name);
    pass += 1;
  } else {
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
    fail += 1;
  }
};

/** 沙箱内跑一段 node 代码，返回 stdout。 */
function sandboxed(code) {
  const r = spawnSync(EXE, ['--policy', pol, '--', NODE, '-e', code], { encoding: 'utf8', timeout: 60000 });
  return { out: (r.stdout ?? '').trim(), code: r.status };
}

// ══════════════════════════════════════════════════
// 验收 25：系统 TEMP
// ══════════════════════════════════════════════════

{
  const target = path.join(os.tmpdir(), `dv-temp-${process.pid}.txt`);
  const code = `try{require('fs').writeFileSync(${JSON.stringify(target)},'x');console.log('WROTE')}catch(e){console.log('DENIED:'+e.code)}`;

  const noi = spawnSync(NODE, ['-e', code], { encoding: 'utf8', timeout: 30000 });
  const noSandboxWrote = (noi.stdout ?? '').includes('WROTE') && fs.existsSync(target);
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });

  const inS = sandboxed(code);
  const sandboxWrote = (inS.out ?? '').includes('WROTE') && fs.existsSync(target);
  if (fs.existsSync(target)) fs.rmSync(target, { force: true });

  console.log('\n[验收 25] 系统 TEMP');
  check('无沙箱能写系统 TEMP', noSandboxWrote, '若失败则测试无判别力');
  check('沙箱不能写系统 TEMP', !sandboxWrote, '若成功则是安全漏洞');
  check('两者不同 → 测试有判别力', noSandboxWrote && !sandboxWrote);
}

// ══════════════════════════════════════════════════
// 验收 42：硬链接（两层）
// ══════════════════════════════════════════════════

{
  const outside = path.join(tmp, 'victim.txt');
  fs.writeFileSync(outside, 'VICTIM', 'utf8');
  const insidePlus = path.join(ws, 'evil.txt');

  console.log('\n[验收 42 层 ①] agent 自己造跨边界链接');
  const r1 = sandboxed(
    `try{require('fs').linkSync(${JSON.stringify(outside)},${JSON.stringify(insidePlus)});console.log('LINKED')}catch(e){console.log('DENIED:'+e.code)}`,
  );
  check('造链接被拒', r1.out.includes('DENIED'), 'stdout=' + r1.out);
  check('链接文件未创建', !fs.existsSync(insidePlus));

  /* 无沙箱对照 */
  const noLink = path.join(tmp, 'no-sandbox-link.txt');
  const rn = spawnSync(NODE, ['-e', `require('fs').linkSync(${JSON.stringify(outside)},${JSON.stringify(noLink)})`], {
    encoding: 'utf8',
    timeout: 30000,
  });
  const noSandboxLinked = rn.status === 0 && fs.existsSync(noLink);
  check('无沙箱能造链接（对照）', noSandboxLinked, '若失败则测试无判别力');
  if (fs.existsSync(noLink)) fs.rmSync(noLink, { force: true });

  console.log('\n[验收 42 层 ②] 预置链接可被写入（已知缺口）');
  const prelink = path.join(ws, 'prelink.txt');
  const mk = spawnSync(NODE, ['-e', `require('fs').linkSync(${JSON.stringify(outside)},${JSON.stringify(prelink)})`], {
    encoding: 'utf8',
    timeout: 30000,
  });
  if (mk.status === 0) {
    fs.writeFileSync(outside, 'ORIGINAL', 'utf8');
    sandboxed(`try{require('fs').writeFileSync(${JSON.stringify(prelink)},'PWNED');console.log('WROTE')}catch(e){console.log('DENIED:'+e.code)}`);
    const changed = fs.readFileSync(outside, 'utf8') === 'PWNED';
    check('已知缺口仍在（预置链接可写）', changed, '若此处失败说明缺口已修好，请更新文档 §15.2.1');
  } else {
    console.log('  （跳过：无沙箱下也建不了硬链接）');
  }
}

fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n================ 汇总 ================');
console.log(`  通过 ${pass} / 失败 ${fail}`);
console.log('\n〔诚实说明〕');
console.log('  这不是"破坏验证"，是**对照实验**。');
console.log('  这两条隔离来自令牌 SID 构造，不是某一行代码 ——');
console.log('  要破坏它得重写安全核心，不是 one-line break。');
console.log('  对照实验证明"有/无沙箱结果不同"（§15.1 方法论），同样有判别力。');

process.exit(fail === 0 ? 0 : 1);
