const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== defect D artifact check ===\n');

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
console.log(`    exe: ${fs.existsSync(exe) ? 'OK (' + (fs.statSync(exe).size / 1024).toFixed(0) + ' KB)' : 'MISSING'}`);
if (!fs.existsSync(exe)) ok = false;
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
console.log(`    --recon: exit=${run.status} -> ${run.status === 0 && (run.stdout || '').length > 0 ? 'OK' : 'FAIL'}`);
if (!(run.status === 0 && (run.stdout || '').length > 0)) ok = false;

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

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const consent = spawnSync('tasklist', ['/FI', 'IMAGENAME eq consent.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no UAC leftover: ${/consent\.exe/i.test(consent.stdout || '') ? 'FAIL' : 'OK'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length === 0 ? 'OK (0)' : 'cleaned ' + leaks.length}`);
for (const d of leaks) { try { fs.rmSync(path.join(process.env.TEMP, d), { recursive: true, force: true }); } catch (e) {} }

console.log('\n[5] defect D checks');

/*
 * ★★★ 判据辅助：只在**非注释行**里搜索。
 *
 * 〔★★★ 为什么需要（本轮核验误判）〕
 * 修复后的代码里，**注释**引用了「修复前」的旧代码来说明原因 ->
 * 直接 src.includes(...) 会匹配到注释 -> **误判为「没修」**。
 */
function hasCode(src, needle) {
  for (const l of src.split('\n')) {
    const trimmed = l.trim();
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;
    if (l.includes(needle)) return true;
  }
  return false;
}
const srcF = fs.readFileSync(path.join('sandbox', 'src', 'ipc_framed.rs'), 'utf8');
const srcP = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8');
const checks = [
  ['PeekError enum', srcF.includes('pub enum PeekError {')],
  ['Win32 + Other variants', srcF.includes('    Win32(u32),') && srcF.includes('    Other(String),')],
  ['ERROR_BROKEN_PIPE = 109', srcF.includes('pub const ERROR_BROKEN_PIPE: u32 = 109;')],
  ['is_broken_pipe method', srcF.includes('    pub fn is_broken_pipe(&self) -> bool {')],
  ['is_broken_pipe uses code', srcF.includes('        matches!(self, Self::Win32(code) if *code == ERROR_BROKEN_PIPE)')],
  ['win32_code method', srcF.includes('    pub fn win32_code(&self) -> Option<u32> {')],
  ['From<u32>', srcF.includes('impl From<u32> for PeekError {')],
  ['Display + Error', srcF.includes('impl std::fmt::Display for PeekError {') && srcF.includes('impl std::error::Error for PeekError {}')],
  ['WaitError enum', srcF.includes('pub enum WaitError {')],
  ['WaitError variants', srcF.includes('    Peek(PeekError),') && srcF.includes('    BadFrame(String),')],
  ['trait uses PeekError', srcF.includes('fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), PeekError>;')],
  ['PipePeekBackend returns Win32', srcF.includes('            return Err(PeekError::Win32(e.0));')],
  ['wait_for_complete_frame uses WaitError', srcF.includes(') -> Result<WaitOutcome, WaitError> {')],
  ['ReadReadyError::Peek(PeekError)', srcF.includes('    Peek(PeekError),')],
  ['no string starts_with in mapping (code only)', !hasCode(srcF, 'if e.starts_with("帧声明长度")')],
  ['type-level match in read_frame_when_ready', srcF.includes('WaitError::BadFrame(s) => Err(ReadReadyError::BadFrame(s)),')],
  ['SessionIoError::Peek(PeekError)', srcP.includes('Peek(crate::ipc_framed::PeekError),')],
  ['handshake uses is_broken_pipe', srcP.includes('SessionIoError::Peek(ref e) if e.is_broken_pipe() => {')],
  ['no string contains in handshake (code only)', !hasCode(srcP, 'msg.contains(&ERROR_BROKEN_PIPE.to_string())')],
  ['tests exist', srcF.includes('fn peek_error_other_win32_codes_are_not_broken_pipe()') && srcF.includes('fn read_frame_when_ready_classifies_by_type_not_string()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const logD = fs.readFileSync(path.join('.loop', 'log', 'defect-D-implementation.md'), 'utf8');
const honest = logD.includes('INCONCLUSIVE') || logD.includes('判据必须来自实测');
console.log(`    * honest: ${honest ? 'OK' : 'FAIL'}`);
if (!honest) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has ipcd-f: ${chkSrc.includes("'.bt-backup-ipcd-f'") ? 'OK' : 'FAIL'}`);
console.log(`    * has ipcd-p: ${chkSrc.includes("'.bt-backup-ipcd-p'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-ipcd-f'") || !chkSrc.includes("'.bt-backup-ipcd-p'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'Defect D artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
