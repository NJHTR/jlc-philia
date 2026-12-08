const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G13-read 构建产物检查 ===\n');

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

/* 探针应已删除 */
const probes = ['probe_mapgeneric.rs', 'probe_generic_write.rs'];
let probesGone = true;
for (const p of probes) {
  if (fs.existsSync(path.join('sandbox', 'src', 'bin', p))) { console.log(`    ❌ 探针未删: ${p}`); probesGone = false; }
}
console.log(`    ✅ 临时探针已删除: ${probesGone ? '✅' : '❌'}`);
if (!probesGone) ok = false;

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

console.log('\n[5] 系统完整性 + ★ G13-read 特有检查');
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
    try { spawnSync('icacls', [path.join(process.env.TEMP, d), '/reset'], { timeout: 30000 }); } catch (e) {}
    try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {}
  }
  console.log('    → 已清理');
}

/* ★ G13-read 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'acl_win.rs'), 'utf8');
const code = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 dacl_has_deny_mask 通用内核', code.includes('unsafe fn dacl_has_deny_mask(')],
  ['有 DenyAceScope 枚举', code.includes('pub enum DenyAceScope')],
  ['有 DenyAceScope::Any 分支', code.includes('DenyAceScope::Any')],
  ['有 dacl_has_read_deny_for_sid', code.includes('pub unsafe fn dacl_has_read_deny_for_sid')],
  ['read 检测用 Read.mask()', code.includes('crate::deny_ace::DenyAceKind::Read.mask(),')],
  ['有 MapGenericMask 调用', code.includes('MapGenericMask')],
  ['有 GENERIC_MAPPING', code.includes('GENERIC_MAPPING')],
  ['用 mask | denied_mask（保留原始位）', code.includes('((mask | denied_mask) & deny_mask)')],
  ['has_deny_ace 的 Read 走真实检测', code.includes('dacl_has_read_deny_for_sid(info.dacl')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 写入 D2 仍明确报错（诚实的不实现） */
const writeRejection = code.includes('DenyAceKind::Read 的**写入**未实现');
console.log(`    ★ 写入 D2 明确报错（诚实不实现）: ${writeRejection ? '✅' : '❌'}`);
if (!writeRejection) ok = false;

/* ★ 常量值正确 */
const deny = fs.readFileSync(path.join('sandbox', 'src', 'deny_ace.rs'), 'utf8');
const consts = [
  ['FILE_GENERIC_EXECUTE = 0x0012_0020', deny.includes('pub const FILE_GENERIC_EXECUTE: u32 = 0x0012_0020;')],
  ['FILE_ALL_ACCESS = 0x001F_01FF', deny.includes('pub const FILE_ALL_ACCESS: u32 = 0x001F_01FF;')],
];
for (const [n, pass] of consts) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G13-read 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
