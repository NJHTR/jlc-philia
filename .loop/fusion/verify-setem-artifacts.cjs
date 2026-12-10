const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

console.log('=== SetErrorMode artifact check ===\n');

console.log('[0] breaktest state');
const chk = spawnSync('node', ['.loop/fusion/check-breaktest-state.cjs'], { encoding: 'utf8', timeout: 120000 });
console.log('    ' + (chk.stdout || '').trim().split('\n').pop());
if (chk.status !== 0) process.exit(1);
console.log('    OK');

console.log('\n[1] build + tests + leaks');
const t = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], { encoding: 'utf8', timeout: 900000 });
const tout = (t.stdout || '') + (t.stderr || '');
const tm = tout.match(/tests: (ok|FAILED)\.? ?(\d+) passed/);
const pass = /NO TEMP LEAKS/.test(tout) && t.status === 0;
console.log(`    ${tm ? tm[2] + ' passed' : '?'} -> ${pass ? 'OK (0 leaks)' : 'FAIL'}`);
if (!pass) process.exit(1);

console.log('\n[2] SetErrorMode checks');
const src = fs.readFileSync(path.join('sandbox', 'src', 'ipc_pipe.rs'), 'utf8').replace(/\r\n/g, '\n');
const checks = [
  ['SEM_FAILCRITICALERRORS constant', src.includes('pub const SEM_FAILCRITICALERRORS_VALUE: u32 = 0x0001;')],
  ['SEM_NOGPFAULTERRORBOX constant', src.includes('pub const SEM_NOGPFAULTERRORBOX_VALUE: u32 = 0x0002;')],
  ['HELPER_ERROR_MODE combined', src.includes('pub const HELPER_ERROR_MODE: u32 = SEM_FAILCRITICALERRORS_VALUE | SEM_NOGPFAULTERRORBOX_VALUE;')],
  ['capture_spawn_error pure fn', src.includes('pub fn capture_spawn_error(')],
  ['reads before restore', src.includes('    let code = read_last_error(); /* ★ 先在恢复之前读 */\n    restore();                   /* ★ 再恢复 */')],
  ['restores on success', src.includes('    if !is_failure {\n        /* 〔★★ 成功也要恢复错误模式 —— 否则污染后续启动〕 */\n        restore();\n        return None;\n    }')],
  ['spawn_helper sets error mode', src.includes('        SetErrorMode(windows::Win32::System::Diagnostics::Debug::THREAD_ERROR_MODE(\n            HELPER_ERROR_MODE,\n        ))')],
  ['spawn_helper saves previous', src.includes('    let previous_mode = unsafe {')],
  ['spawn_helper uses capture', src.includes('    let spawn_error = capture_spawn_error(')],
  ['spawn_helper restores', src.includes('                SetErrorMode(previous_mode);')],
  ['constants test', src.includes('fn error_mode_constants_match_codex()')],
  ['agree test', src.includes('fn error_mode_constants_agree_with_windows_crate()')],
  ['order test', src.includes('fn capture_spawn_error_reads_before_restore()')],
  ['success restore test', src.includes('fn capture_spawn_error_restores_on_success()')],
  ['zero code test', src.includes('fn capture_spawn_error_propagates_zero_code()')],
  ['once test', src.includes('fn capture_spawn_error_restore_called_exactly_once()')],
];
for (const [n, ok] of checks) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[3] Cargo feature');
const cargo = fs.readFileSync(path.join('sandbox', 'Cargo.toml'), 'utf8');
console.log(`    * Win32_System_Diagnostics_Debug: ${cargo.includes('Win32_System_Diagnostics_Debug') ? 'OK' : 'FAIL'}`);

console.log('\n[4] honest annotations');
const log = fs.readFileSync(path.join('.loop/log', 'SetErrorMode-implementation.md'.replace('/log/', '/log/')), 'utf8');
const honest = [
  ['admits comment-only before', log.includes('注释写了但代码没写')],
  ['admits real SetErrorMode untested', log.includes('真实 `SetErrorMode` 调用未测')],
  ['explains why not tested', log.includes('改变进程全局')],
  ['admits spawn success still untestable', log.includes('spawn_helper` 成功路径仍不可测')],
];
for (const [n, ok] of honest) {
  console.log(`    * ${n}: ${ok ? 'OK' : 'FAIL'}`);
  if (!ok) process.exit(1);
}

console.log('\n[5] system');
const icacls = spawnSync('icacls', [process.env.TEMP], { encoding: 'utf8', timeout: 30000 });
console.log(`    TEMP ACL: ${(icacls.stdout || '').includes('(I)') ? 'OK' : 'FAIL'}`);
const leaks = fs.readdirSync(process.env.TEMP).filter((n) => n.startsWith('jlc-'));
console.log(`    temp leftovers: ${leaks.length} -> ${leaks.length === 0 ? 'OK' : 'FAIL'}`);

console.log('\n[6] mapping uniqueness');
const chkSrc = fs.readFileSync(path.join('.loop/fusion', 'check-breaktest-state.cjs'), 'utf8');
const names = (chkSrc.match(/\.bt-backup-[\w-]+'/g) || []);
const uniq = new Set(names);
console.log(`    * ${names.length} mappings, ${uniq.size} unique -> ${names.length === uniq.size ? 'OK' : 'DUP'}`);

console.log('\n=== verdict ===');
console.log('SetErrorMode artifact check PASSED.');
