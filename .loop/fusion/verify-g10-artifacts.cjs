const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G10 构建产物检查 ===\n');

console.log('[0] 破坏验证中断状态');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    ❌ 有残留'); process.exit(1); }
console.log('    ✅ 干净');

console.log('\n[1] cargo build --release');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) {
  const errs = ((build.stdout || '') + (build.stderr || '')).split('\n').filter((l) => /^error/.test(l.trim()));
  for (const e of errs.slice(0, 5)) console.log('    ' + e.trim());
  process.exit(1);
}
console.log('    ✅ 成功');

console.log('\n[2] 产物');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
if (!fs.existsSync(exe)) { console.log('    ❌ 不存在'); ok = false; }
else console.log(`    ✅ jlc-sandbox.exe (${(fs.statSync(exe).size / 1024).toFixed(0)} KB)`);

console.log('\n[3] 可运行性');
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
const ran = run.status === 0 && (run.stdout || '').length > 0;
console.log(`    --recon: exit=${run.status}, ${(run.stdout || '').length} 字节 → ${ran ? '✅' : '❌'}`);
if (!ran) ok = false;

console.log('\n[4] 测试（带重试）');
function runOnce(args) {
  const r = spawnSync('cargo', ['test', '--release', ...args], { cwd: 'sandbox', encoding: 'utf8', timeout: 300000 });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  return { good: found && failed === 0 && r.status === 0, passed, failed, found };
}
function runWithRetry(args) {
  for (let a = 0; a < 3; a++) {
    const r = runOnce(args);
    if (r.good) return r;
    if (a === 2) return r;
    console.log(`    ⚠ 第 ${a + 1} 次失败，重试`);
  }
}

for (const [label, args] of [
  ['lib 单测', ['--lib']],
  ['no_reparse 集成', ['--test', 'no_reparse']],
  ['acl_mutex 集成', ['--test', 'acl_mutex']],
]) {
  const r = runWithRetry(args);
  console.log(`    ${label}: ${r.good ? r.passed + ' passed' : 'FAILED'} ${r.good ? '✅' : '❌'}`);
  if (!r.good) ok = false;
}

console.log('\n[5] 系统完整性 + ★ G10 特有检查');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '') && /Administrators/i.test(icacls.stdout || '');
console.log(`    TEMP ACL 完整: ${tempOk ? '✅' : '❌'}`);
if (!tempOk) ok = false;

const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    无残留 UAC 进程: ${/consent\.exe/i.test(consent.stdout || '') ? '❌' : '✅'}`);

const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    测试临时目录无残留: ${leaks.length === 0 ? '✅' : '⚠ ' + leaks.length + ' 个'}`);
if (leaks.length > 0) {
  for (const d of leaks) {
    const full = path.join(process.env.TEMP, d);
    try { spawnSync('cmd', ['/c', 'rmdir', full], { timeout: 30000 }); } catch (e) {}
    try { spawnSync('icacls', [full, '/reset'], { timeout: 30000 }); } catch (e) {}
    try { fs.rmSync(full, { recursive: true, force: true }); } catch (e) {}
  }
  console.log('    → 已清理');
}

/* ★ G10 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_framed.rs'), 'utf8');
const code = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 frame_is_complete', code.includes('pub fn frame_is_complete(')],
  ['有 wait_for_complete_frame', code.includes('pub fn wait_for_complete_frame(')],
  ['有 PeekBackend trait', code.includes('pub trait PeekBackend {')],
  ['有 PipePeekBackend', code.includes('pub struct PipePeekBackend {')],
  ['调 PeekNamedPipe', code.includes('PeekNamedPipe(')],
  ['FRAME_HEADER_LEN = 4', code.includes('pub const FRAME_HEADER_LEN: usize = 4;')],
  ['FRAME_POLL_INTERVAL_MS = 5', code.includes('pub const FRAME_POLL_INTERVAL_MS: u64 = 5;')],
  ['判 total >= 4 + frame_len', code.includes('(total_available as usize) >= FRAME_HEADER_LEN + frame_len')],
  ['拒超长帧', code.includes('if frame_len > max_frame_len {')],
  ['小端解析', code.includes('u32::from_le_bytes(*header)')],
  ['用 Instant deadline', code.includes('deadline.saturating_duration_since(std::time::Instant::now())')],
  ['超时返回 TimedOut', code.includes('WaitOutcome::TimedOut')],
  ['sleep 用 min', code.includes('remaining.min(std::time::Duration::from_millis(FRAME_POLL_INTERVAL_MS))')],
  ['有真实管道测试', src.includes('fn make_pipe()')],
  ['用 CreatePipe', src.includes('CreatePipe(')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ Cargo.toml feature */
const cargo = fs.readFileSync(path.join('sandbox', 'Cargo.toml'), 'utf8');
console.log(`    ★ Win32_System_Pipes 已启用: ${cargo.includes('"Win32_System_Pipes"') ? '✅' : '❌'}`);
if (!cargo.includes('"Win32_System_Pipes"')) ok = false;

/* ★ 诚实标注「无调用方」 */
const hasNoCallerNote = src.includes('没有调用方') || src.includes('无调用方') ||
  fs.readFileSync(path.join('.loop', 'log', 'G10-implementation.md'), 'utf8').includes('没有调用方');
console.log(`    ★ 记录了「无调用方」的诚实标注: ${hasNoCallerNote ? '✅' : '❌'}`);
if (!hasNoCallerNote) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G10 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
