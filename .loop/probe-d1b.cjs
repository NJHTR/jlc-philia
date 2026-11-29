#!/usr/bin/env node
/**
 * D1 验证 v2：直接读 DACL，确认那条 DENY 真的写进去了。
 *
 * 上一轮的问题是：**行为没变化**，所以无法判断 D1 是"生效但无差别"
 * 还是"根本没写进去"。
 *
 * 这轮直接查 DACL。
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXE = path.join(__dirname, '..', 'sandbox', 'target', 'release', 'jlc-sandbox.exe');
const nodeExe = process.execPath;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-d1b-'));
const ws = path.join(tmp, 'ws');
fs.mkdirSync(ws, { recursive: true });

const policyPath = path.join(tmp, 'policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ write_scope: 'workspace', workspace: ws }, null, 2));

/** 跑一次沙箱（让它施加 ACL），然后 dump 工作区根的 DACL。 */
function runAndDump(env) {
  const r = spawnSync(EXE, ['--policy', policyPath, '--', nodeExe, '-e', 'console.log(1)'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, ...(env || {}) },
  });
  const icacls = spawnSync('icacls', [ws], { encoding: 'utf8' });
  return { exit: r.status, dacl: icacls.stdout || '', daclErr: icacls.stderr || '' };
}

console.log('=== D1 验证 v2：直接看 DACL ===\n');

// ① 基线（D1 生效）
const a = runAndDump({});
console.log('[①] D1 生效时的 DACL：');
for (const line of a.dacl.split('\n')) if (line.trim()) console.log('    ' + line.trim());

// ② 关掉 D1
const b = runAndDump({ JLC_SB_DROP: 'd1' });
console.log('\n[②] JLC_SB_DROP=d1（关掉 D1）时的 DACL：');
for (const line of b.dacl.split('\n')) if (line.trim()) console.log('    ' + line.trim());

// ③ 判读
console.log('\n=== 判读 ===');
const hasEveryoneDeny = (dacl) => /Everyone:.*\(DENY\)|\(DENY\).*Everyone/i.test(dacl);
/*
 * icacls 的格式是 `TRUSTEE:(perm)`
 * DENY 条目显示为 `Everyone:(DENY)(D)` 之类。
 * 具体位名：D = Delete，DC = Delete child。
 */
const hasDC = (dacl) => /\(DC\)|Delete child/i.test(dacl.replace(/\s+/g, ' '));

console.log('① 含 Everyone DENY =', hasEveryoneDeny(a.dacl));
console.log('① 含 DC（Delete child） =', hasDC(a.dacl));
console.log('② 含 Everyone DENY =', hasEveryoneDeny(b.dacl));
console.log('② 含 DC =', hasDC(b.dacl));
console.log('');
console.log('〔判读规则〕');
console.log('若 ① 有 DENY/DC 而 ② 没有 → D1 确实写进 DACL');
console.log('若两者都没有 → D1 没生效，需要排查');

fs.rmSync(tmp, { recursive: true, force: true });
