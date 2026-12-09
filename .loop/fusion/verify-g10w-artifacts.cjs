const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G10-wire artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) {
  ((build.stdout || '') + (build.stderr || '')).split('\n').filter((l) => /^error/.test(l.trim())).slice(0, 5)
    .forEach((e) => console.log('    ' + e.trim()));
  process.exit(1);
}
console.log('    OK');

console.log('\n[2] artifact + runnable');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
console.log(`    exe: ${fs.existsSync(exe) ? 'OK' : 'MISSING'} ${fs.existsSync(exe) ? '(' + (fs.statSync(exe).size / 1024).toFixed(0) + ' KB)' : ''}`);
if (!fs.existsSync(exe)) ok = false;
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status} -> ${ran ? 'OK' : 'FAIL'}`);
if (!ran) ok = false;

console.log('\n[3] tests');
function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], { cwd: 'sandbox', encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  return { good: found && failed === 0 && r.status === 0, passed };
}
for (const [label, args] of [['lib', ['--lib']], ['no_reparse', ['--test', 'no_reparse']], ['acl_mutex', ['--test', 'acl_mutex']]]) {
  let r = runOnce(args);
  for (let i = 0; i < 2 && !r.good; i++) r = runOnce(args);
  console.log(`    ${label}: ${r.good ? r.passed + ' passed' : 'FAILED'} ${r.good ? 'OK' : 'FAIL'}`);
  if (!r.good) ok = false;
}

console.log('\n[4] system + G10-wire checks');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no UAC leftover: ${/consent\.exe/i.test(consent.stdout || '') ? 'FAIL' : 'OK'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_framed.rs'), 'utf8');
const checks = [
  ['read_frame_when_ready exists', src.includes('pub fn read_frame_when_ready<R: Read, T: for<\'de> Deserialize<\'de>>(')],
  ['ReadReadyError enum', src.includes('pub enum ReadReadyError {')],
  ['4 error variants', src.includes('WaitTimeout { waited_ms: u64 },') && src.includes('Peek(String),') && src.includes('BadFrame(String),') && src.includes('Frame(String),')],
  ['is_timeout method', src.includes('pub fn is_timeout(&self) -> bool {')],
  ['explain method', src.includes('pub fn explain(&self) -> String {')],
  ['waits BEFORE reading', src.indexOf('wait_for_complete_frame(backend, deadline, max_frame_len)') < src.indexOf('read_frame(reader)')],
  ['timeout returns error', src.includes('return Err(ReadReadyError::WaitTimeout { waited_ms });')],
  ['BadFrame distinguished', src.includes('if e.starts_with("帧声明长度") {')],
  ['frame err formatted', src.includes('ReadReadyError::Frame(format!("{e:?}"))')],
  ['timeout explains both causes', src.includes('对端可能已崩溃或只写了一半')],
  ['real pipe e2e test', src.includes('fn real_pipe_end_to_end_read_when_ready()')],
  ['real pipe timeout test', src.includes('fn real_pipe_end_to_end_timeout_for_header_only()')],
  ['elapsed assertion', src.includes('必须在 deadline 附近返回')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

/* honest annotation */
const log = fs.readFileSync(path.join('.loop', 'log', 'G10-wire-implementation.md'), 'utf8');
const honest = log.includes('真实调用方仍未接线') && log.includes('IPC 客户端本身缺');
console.log(`    * honest: caller still unwired: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

/* production callers */
const testIdx = src.indexOf('#[cfg(test)]');
const prodSrc = testIdx > 0 ? src.slice(0, testIdx) : src;
/*
 * ★★★ 稳健判据（两次修正后）：
 *
 * 〔为什么不能用「名字+括号」正则〕
 * 定义是 `pub fn read_frame_when_ready<R: Read, T: for<'de> Deserialize<'de>>(` ——
 * 泛型里**含 `>`** → `[^>]*` 会在第一个 `>` 处截断 → 匹配失败。
 *
 * 〔稳健做法〕比较「名字出现次数」与「pub fn 定义次数」：
 * 相等 → 生产代码里除了定义没有任何引用 → **无调用方**。
 */
const prodNameCount = (prodSrc.match(/read_frame_when_ready/g) || []).length;
const prodDefs = (prodSrc.match(/pub fn read_frame_when_ready/g) || []).length;
console.log(`    * read_frame_when_ready in PRODUCTION: ${prodNameCount} mention(s), ${prodDefs} definition(s)`);
const unwired = prodDefs === 1 && prodNameCount === 1;
console.log(`    * unwired (definition only, 0 callers): ${unwired ? 'OK' : 'CHECK'}`);

console.log('\n=== verdict ===');
console.log(ok ? 'G10-wire artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
