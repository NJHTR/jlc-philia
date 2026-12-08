const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G8 构建产物检查 ===\n');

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
const thisRound = ['probe_user_query', 'probe_g3', 'probe_generic', 'probe_mapgeneric', 'probe_revoke'];
const probes = bins.filter((b) => thisRound.some((pre) => b.startsWith(pre)));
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

console.log('\n[5] 系统完整性 + ★ G8 特有检查');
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

/* ★ G8 特有 */
const src = fs.readFileSync(path.join('sandbox', 'src', 'setup_error.rs'), 'utf8');
const code = src.split('\n').filter((l) => {
  const s = l.trim();
  return !s.startsWith('//') && !s.startsWith('*') && !s.startsWith('/*');
}).join('\n');

const checks = [
  ['有 collect_computer_names', code.includes('fn collect_computer_names() -> Vec<String> {')],
  ['读 COMPUTERNAME', code.includes('std::env::var("COMPUTERNAME")')],
  ['有 redact_computer_names', code.includes('pub fn redact_computer_names(')],
  ['按词边界脱敏', code.includes('fn is_word_continuation(ch: char) -> bool {')],
  ['有 redact_unc_host', code.includes('pub fn redact_unc_host(')],
  ['有 redact_all', code.includes('pub fn redact_all(value: &str) -> String {')],
  ['redact_all 先 UNC 首段', code.includes('let after_host = redact_unc_host(&value, &computers);')],
  ['redact_all 再用户名', code.includes('redact_username_segments(&after_host, &usernames)')],
  ['写入用 redact_all', code.includes('message: redact_all(&report.message),')],
  ['UNC 只处理双反斜杠', code.includes("chars[i] == '\\\\' && i + 1 < chars.len() && chars[i + 1] == '\\\\'")],
  ['大小写不敏感', code.includes('slice.eq_ignore_ascii_case(name)')],
  ['空名检查', code.includes('.any(|name| !name.is_empty() && segment.eq_ignore_ascii_case(name));')],
  ['输出 <host>', code.includes('"\\\\\\\\<host>"')],
];
for (const [n, pass] of checks) {
  console.log(`    ★ ${n}: ${pass ? '✅' : '❌'}`);
  if (!pass) ok = false;
}

/* ★ 确认「用户名与机器名相同」这个实测前提被记录 */
const hasSameNameNote = src.includes('COMPUTERNAME = "NJHTR"') || src.includes('完全相同');
console.log(`    ★ 记录了「用户名与机器名相同」的实测发现: ${hasSameNameNote ? '✅' : '❌'}`);
if (!hasSameNameNote) ok = false;

console.log('\n=== 判读 ===');
console.log(ok ? '✅ G8 构建产物检查通过。' : '❌ 有检查项失败。');
if (!ok) process.exitCode = 1;
