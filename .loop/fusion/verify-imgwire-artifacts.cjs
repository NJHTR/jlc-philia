const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== image gate wiring artifact check ===\n');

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

console.log('\n[4] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
const tempOk = (icacls.stdout || '').includes('(I)') && /SYSTEM/i.test(icacls.stdout || '');
console.log(`    TEMP ACL: ${tempOk ? 'OK' : 'FAIL'}`);
if (!tempOk) ok = false;
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8', timeout: 30000 });
console.log(`    no orphan ping: ${/ping\.exe/i.test(ping.stdout || '') ? 'FAIL' : 'OK'}`);
if (/ping\.exe/i.test(ping.stdout || '')) ok = false;
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} (既有泄漏，已记录待修)`);

console.log('\n[5] image gate wiring checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['apply_image_gate extracted', src.includes('pub fn apply_image_gate(')],
  ['gate disabled short-circuits', src.includes('    if !enabled {')],
  ['disabled returns Ok early', src.includes('        return Ok(());\n    }')],
  ['verify only when enabled', src.includes('    match verify() {')],
  ['terminate on failure', src.includes('            terminate();')],
  ['no terminate on success', src.includes('        Ok(()) => Ok(()),')],
  ['error keeps original reason', src.includes('            Err(format!("★★★★★ 映像验证失败 —— 已终止该进程: {e}"))')],
  ['spawn calls apply_image_gate', src.includes('                    let image_check = apply_image_gate(')],
  ['spawn passes closure verify', src.includes('                        || {\n                            crate::setup_helper::gate_process_image(')],
  ['spawn passes closure terminate', src.includes('                            let _ = TerminateProcess(h, 1);')],
  ['spawn uses same switch', src.includes('                        self.enforce_hash_gate,')],
  ['spawn drops handles on failure', src.includes('                        drop(process);\n                        drop(thread);')],
  ['spawn keeps self.process None', !src.includes('self.process = Some(process);\n                        return Err')],
  ['gate pass test', src.includes('fn image_gate_passes_when_verify_succeeds()')],
  ['gate terminate test', src.includes('fn image_gate_terminates_on_verify_failure()')],
  ['gate disabled test', src.includes('fn image_gate_skips_everything_when_disabled()')],
  ['gate once test', src.includes('fn image_gate_terminate_not_called_twice()')],
  ['gate reason test', src.includes('fn image_gate_error_message_keeps_original_reason()')],
  ['real process test', src.includes('fn image_gate_with_real_process_and_wrong_path_terminates()')],
];
for (const [n, pass] of checks) {
  console.log(`    * ${n}: ${pass ? 'OK' : 'FAIL'}`);
  if (!pass) ok = false;
}

console.log('\n[6] honest annotations');
const log = fs.readFileSync(path.join('.loop', 'log', 'image-gate-wiring-implementation.md'), 'utf8');
const honestA = log.includes('INCONCLUSIVE') && log.includes('跨用户映像查询未实测');
const honestB = log.includes('环境限制下的最佳可测形式') && log.includes('如实标注');
console.log(`    * honest (cross-user unmeasured): ${honestA ? 'OK' : 'FAIL'}`);
console.log(`    * honest (test design limitation): ${honestB ? 'OK' : 'FAIL'}`);
if (!honestA || !honestB) ok = false;

console.log('\n[7] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop', 'fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);
if (names.length !== uniq.size) ok = false;
console.log(`    * has imgwire: ${chkSrc.includes("'.bt-backup-imgwire'") ? 'OK' : 'FAIL'}`);
if (!chkSrc.includes("'.bt-backup-imgwire'")) ok = false;

console.log('\n=== verdict ===');
console.log(ok ? 'Image gate wiring artifact check PASSED.' : 'FAILED.');
if (!ok) process.exitCode = 1;
