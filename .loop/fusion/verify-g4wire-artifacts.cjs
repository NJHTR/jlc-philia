const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== G4-wire artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[1] build');
const build = spawnSync('cargo', ['build', '--release'], { cwd: 'sandbox', encoding: 'utf8', timeout: 600000 });
console.log('    exit:', build.status);
if (build.status !== 0) { console.log('    FAIL'); process.exit(1); }
console.log('    OK');

console.log('\n[2] artifact + runnable');
let ok = true;
const exe = path.join('sandbox', 'target', 'release', 'jlc-sandbox.exe');
console.log(`    exe: ${fs.existsSync(exe) ? 'OK' : 'MISSING'}`);
if (!fs.existsSync(exe)) ok = false;
const run = spawnSync(exe, ['--recon'], { encoding: 'utf8', timeout: 30000 });
console.log(`    --recon: exit=${run.status} -> ${run.status === 0 ? 'OK' : 'FAIL'}`);
if (run.status !== 0) ok = false;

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

console.log('\n[4] environment-variable variants');
/* ★★★★★ 四变体实测 */
function runEnv(label, envVal) {
  const env = { ...process.env };
  if (envVal === null) delete env.JLC_HELPER_SHA256;
  else env.JLC_HELPER_SHA256 = envVal;
  const r = spawnSync('cargo', ['test', '--release', '--lib', 'setup_helper'], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 600000, env,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = out.match(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/);
  const pass = !!(m && m[1] === 'ok');
  console.log(`    ${label}: ${m ? m[1] + ' ' + m[2] + ' passed' : '(none)'}`);
  return pass;
}
const v1 = runEnv('unset   -> should pass', null);
const v2 = runEnv('empty   -> should pass (falls back to UNPINNED)', '');
const v3 = runEnv('valid   -> should pass', 'a'.repeat(64));
const v4 = runEnv('len 63  -> should FAIL (format exposed)', 'a'.repeat(63));
console.log(`    * unset passes: ${v1 ? 'OK' : 'FAIL'}`);
console.log(`    * empty falls back: ${v2 ? 'OK' : 'FAIL'}`);
console.log(`    * valid passes: ${v3 ? 'OK' : 'FAIL'}`);
console.log(`    * bad length rejected: ${!v4 ? 'OK' : 'FAIL'}`);
if (!v1 || !v2 || !v3 || v4) ok = false;

console.log('\n[5] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} (既有泄漏，已记录待修)`);
/* ★ 只清理本轮两条路径的残留（其它是既有问题） */
const mine = leaks.filter((n) => n.includes('hashfmt') || n.includes('write-ace-bool'));
console.log(`    * this round's paths leaked: ${mine.length} -> ${mine.length === 0 ? 'OK' : 'FAIL'}`);
if (mine.length !== 0) ok = false;

console.log('\n[6] G4-wire checks');
const p = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8').replace(/\r\n/g, '\n');
const h = fs.readFileSync(path.join('sandbox', 'src', 'setup_helper.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['option_env injection', h.includes('option_env!("JLC_HELPER_SHA256")')],
  ['empty string falls back', h.includes('Some(v) if !v.is_empty() => v,')],
  ['no longer hardcoded UNPINNED only', !h.includes('pub fn expected_helper_sha256() -> &\'static str {\n    /*\n     * 〔★★★ 为什么是占位符而不是真实哈希〕')],
  ['spawn enforces gate', p.includes('        if self.enforce_hash_gate {')],
  ['spawn calls gate_helper_launch', p.includes('crate::setup_helper::gate_helper_launch(std::path::Path::new(&self.exe), expected)?;')],
  ['enforce_hash_gate field', p.includes('    enforce_hash_gate: bool,')],
  ['defaults to true', p.includes('            enforce_hash_gate: true,')],
  ['with_hash_pinning exists', p.includes('    pub fn with_hash_pinning(mut self, enforce: bool) -> Self {')],
  ['with_hash_pinning sets field', p.includes('        self.enforce_hash_gate = enforce;')],
  ['default-on test', p.includes('fn hash_gate_is_enabled_by_default()')],
  ['refuses test', p.includes('fn spawn_refuses_when_hash_is_unpinned()')],
  ['disabled test', p.includes('fn spawn_with_gate_disabled_reaches_spawn_helper()')],
  ['guard test exists', h.includes('impl Drop for TempGuard')],
  ['acl cleanup asserts', fs.readFileSync(path.join('sandbox', 'src', 'acl_win.rs'), 'utf8').includes('.expect("★★★ 撤销 Deny ACE 应成功（否则删不掉目录）");')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[7] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'G4-wire-implementation.md'), 'utf8');
const honestA = log.includes('INCONCLUSIVE') && log.includes('QueryFullProcessImageNameW');
const honestB = log.includes('信任链边界') && log.includes('防不了');
const honestC = log.includes('20 个残留') && log.includes('jlc-u1');
console.log(`    * honest (codex stronger method noted): ${honestA ? 'OK' : 'FAIL'}`);
console.log(`    * honest (trust-chain limits): ${honestB ? 'OK' : 'FAIL'}`);
console.log(`    * honest (pre-existing leaks recorded): ${honestC ? 'OK' : 'FAIL'}`);
if (!honestA || !honestB || !honestC) ok = false;

console.log('\n[8] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has g4w-p: ${chkSrc.includes("'.bt-backup-g4w-p'") ? 'OK' : 'FAIL'}`);
console.log(`    * has g4w-h: ${chkSrc.includes("'.bt-backup-g4w-h'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-g4w-p'") || !chkSrc.includes("'.bt-backup-g4w-h'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'G4-wire artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
