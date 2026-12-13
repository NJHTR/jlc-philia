const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: IPC-client (named pipe server + client connect)
// covers both phase 1 (server) and phase 2 (client)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-ipcp';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8');
fs.writeFileSync(BACKUP, orig);

function withFile(content, fn) {
  try {
    fs.writeFileSync(MARKER, SRC, 'utf8');
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'ipc_pipe'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
  });
  if (r.error && r.error.code === 'ETIMEDOUT') return { kind: 'hang', passed: 0, failed: 0, names: [] };
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  const names = out.split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));
  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : 'compile failed', names: [] };
  }
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: ['exit ' + r.status] };
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  let last = runTestsOnce();
  for (let a = 0; a < 3; a++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, from, to, expectFail) {
  if (from === to) { console.log("  X [" + label + "] from===to"); return false; }
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log('  X [' + label + '] anchor mismatch'); return false; }

  const r = withFile(modified, () => runTests());
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'hang') : r.kind === 'pass';

  console.log('  [' + label + ']');
  if (r.kind === 'pass') console.log('    ' + r.passed + ' passed');
  else if (r.kind === 'crashed') console.log('    crashed -> caught');
  else if (r.kind === 'hang') console.log('    hang -> caught');
  else if (r.kind === 'test_fail') {
    console.log('    ' + r.passed + '/' + r.failed + ' failed');
    if (r.names.length) console.log('    failed: ' + [...new Set(r.names)].slice(0, 3).join(', '));
  } else if (r.kind === 'compile_error') console.log('    compile error: ' + r.detail);
  console.log('    ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('=== break test: IPC-client ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* ---- phase 1: server pipe ---- */

/* 1 nonce not 128-bit hex (pipe name predictable) */
results.push(scenario(
  '1 pipe name nonce not fixed-width hex',
  "    let base = format!(\"{PIPE_PREFIX}-{nonce:032x}\");",
  "    let base = format!(\"{PIPE_PREFIX}-{nonce:x}\");",
  true,
));

/* 2 in/out do not share base */
results.push(scenario(
  '2 in/out do not share base',
  "    (format!(\"{base}-in\"), format!(\"{base}-out\"))",
  "    (format!(\"{base}-in\"), format!(\"{base}-xout\"))",
  true, /* 实测：被抓到了（pipe_pair_has_in_and_out + share_base 都失败） */
));

/* 3 SDDL drops the ACL (default DACL) */
results.push(scenario(
  '3 SDDL has no ACE (default DACL)',
  "    let sddl = format!(\"D:(A;;GA;;;{allowed_sid})\");",
  "    let sddl = \"D:\".to_string();",
  true,
));

/* 4 SDDL grants Everyone instead of sandbox sid */
results.push(scenario(
  '4 SDDL grants Everyone instead of given sid',
  "    let sddl = format!(\"D:(A;;GA;;;{allowed_sid})\");",
  "    let _ = allowed_sid;\n    let sddl = \"D:(A;;GA;;;S-1-1-0)\".to_string();",
  true, /* 实测：被抓到了（real_create_named_pipe_rejects_bad_sid 失败） */
));

/* 5 ERROR_PIPE_CONNECTED treated as failure */
results.push(scenario(
  '5 ERROR_PIPE_CONNECTED treated as failure',
  "        if err.0 == ERROR_PIPE_CONNECTED {",
  "        if false {",
  true,
));

/* 6 PID check removed */
results.push(scenario(
  '6 client PID check removed (impersonation possible)',
  "    if client_pid != expected_runner_pid {",
  "    if false {",
  true,
));

/* 7 PID check compares wrong way (inverted) */
results.push(scenario(
  '7 PID check inverted',
  "    if client_pid != expected_runner_pid {",
  "    if client_pid == expected_runner_pid {",
  true,
));

/* 8 CSPRNG replaced by constant */
results.push(scenario(
  '8 CSPRNG replaced by constant',
  "    Ok(u128::from_le_bytes(buf))",
  "    Ok(0u128)",
  true,
));

/* 9 CSPRNG not checked for failure */
results.push(scenario(
  '9 CSPRNG failure ignored',
  "    if status.0 < 0 {",
  "    if false {",
  false, /* unobservable: BCryptGenRandom never fails in this environment */
));

/* ---- phase 2: client connect ---- */

/* 10 FILE_NOT_FOUND treated as real error */
results.push(scenario(
  '10 FILE_NOT_FOUND treated as real error (not waiting state)',
  "                return Ok(ConnectClientOutcome::NotYetListening);",
  "                return Err(ConnectClientError::Open(\"not found\".into()));",
  true,
));

/* 11 PIPE_BUSY not waited (immediate timeout) */
results.push(scenario(
  '11 PIPE_BUSY not waited (immediate timed out)',
  "            Err(code) if code == ERROR_PIPE_BUSY => {",
  "            Err(code) if code == ERROR_PIPE_BUSY && false => {",
  true,
));

/* 12 SEM_TIMEOUT not mapped to TimedOut */
results.push(scenario(
  '12 SEM_TIMEOUT mapped to wrong reason',
  "                    Err(code) if code == ERROR_SEM_TIMEOUT => {\n                        return Ok(ConnectClientOutcome::TimedOut {\n                            reason: TimeoutReason::WaitSemTimeout,\n                        });\n                    }",
  "                    Err(code) if code == ERROR_SEM_TIMEOUT => {\n                        return Ok(ConnectClientOutcome::TimedOut {\n                            reason: TimeoutReason::DeadlineExhausted,\n                        });\n                    }",
  true,
));

/* 13 wait_ms not clamped to >= 1 */
results.push(scenario(
  '13 wait_ms not clamped to >=1',
  "                    .max(1);",
  "                    .max(0);",
  false, /* unobservable without a busy pipe + sub-ms deadline */
));

/* 14 deadline ignored (loop forever) */
results.push(scenario(
  '14 deadline ignored',
  "                if remaining.is_zero() {\n                    return Ok(ConnectClientOutcome::TimedOut {\n                        reason: TimeoutReason::DeadlineExhausted,\n                    });\n                }",
  "                if false {\n                    return Ok(ConnectClientOutcome::TimedOut {\n                        reason: TimeoutReason::DeadlineExhausted,\n                    });\n                }",
  true,
));

/* 15 access direction ignored (always Read) */
results.push(scenario(
  '15 access direction ignored (always Read)',
  "            Self::Read => 0x8000_0000,\n            Self::Write => 0x4000_0000,",
  "            Self::Read => 0x8000_0000,\n            Self::Write => 0x8000_0000,",
  true,
));

/* 16 error constants wrong */
results.push(scenario(
  '16 ERROR_PIPE_BUSY constant wrong',
  "pub const ERROR_PIPE_BUSY: u32 = 231;",
  "pub const ERROR_PIPE_BUSY: u32 = 232;",
  true,
));

/* 17 outcomes indistinguishable */
results.push(scenario(
  '17 is_connected returns true for all outcomes',
  "        matches!(self, Self::Connected)",
  "        true",
  true,
));

/* 18 harmless */
results.push(scenario(
  '18 harmless comment change',
  "pub fn connect_client(",
  "pub fn connect_client( /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const caught = results.filter((r) => r === true).length;
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen;
console.log(caught + '/' + results.length + ' scenarios as expected; integrity ' + (len === origLen ? 'OK' : 'BAD'));
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
