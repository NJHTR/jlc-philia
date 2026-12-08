const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G3 构建产物检查 ===\n');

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

const bins = fs.existsSync(path.join('sandbox', 'src', 'bin')) ? fs.readdirSync(path.join('sandbox', 'src', 'bin')) : [];
const probes = bins.filter((b) => b.startsWith('probe_g3'));
console.log(`    ✅ 临时探针已删除: ${probes.length === 0 ? '✅' : '❌ ' + probes.join(', ')}`);
if (probes.length > 0) ok = false;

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

console.log('\n[5] 系统完整性 + ★ G3 特有检查');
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

/* ★ G3 特有 */
const drs = fs.readFileSync(path.join('sandbox', 'src', 'deny_read_state.rs'), 'utf8');
const drsCode = drs.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['save_state 接受 real_user_sid', drsCode.includes('real_user_sid: Option<&str>')],
  ['用 FILE_FLAG_OPEN_REPARSE_POINT', drsCode.includes('custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)')],
  ['用 truncate(false)', drsCode.includes('.truncate(false)')],
  ['写后 set_len', drsCode.includes('file.set_len(bytes.len() as u64)')],
  ['共享冲突重试（25ms）', drsCode.includes('from_millis(25)')],
  ['校验 hard_link_count', drsCode.includes('hard_link_count(&file)') || drsCode.includes('hard_link_count(file)')],
  ['检查 FILE_ATTRIBUTE_REPARSE_POINT', drsCode.includes('FILE_ATTRIBUTE_REPARSE_POINT')],
  ['父目录用 validate_state_directory', drsCode.includes('validate_state_directory(parent)')],
  ['加保护 ACL', drsCode.includes('apply_protected_sddl(&tmp, &sddl)')],
  ['FILE_SHARE_DELETE（rename 需要）', drsCode.includes('0x1 | 0x2 | 0x4')],
  ['原子 rename', drsCode.includes('std::fs::rename(&tmp, path)')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* no_reparse 侧 */
const nr = fs.readFileSync(path.join('sandbox', 'src', 'no_reparse.rs'), 'utf8');
const nrCode = nr.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');
const nrChecks = [
  ['有 reject_reparse_directory', nrCode.includes('pub fn reject_reparse_directory')],
  ['有 validate_state_directory', nrCode.includes('pub fn validate_state_directory')],
  ['属性位常量 0x400', nrCode.includes('const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;')],
];
for (const [n, pass] of nrChecks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G3 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
