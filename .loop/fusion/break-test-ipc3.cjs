const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: IPC-client phase 3 (cmdline quoting + process spawn)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-ipc3';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(origRaw, 'utf8');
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
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 900000, killSignal: 'SIGKILL',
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

console.log('=== break test: IPC-client phase 3 ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 embedded quote not escaped */
results.push(scenario(
  '1 embedded quote not escaped',
  "                for _ in 0..(backslashes * 2 + 1) {\n                    out.push('\\\\');\n                }\n                backslashes = 0;\n                out.push('\"');",
  "                for _ in 0..backslashes {\n                    out.push('\\\\');\n                }\n                backslashes = 0;\n                out.push('\"');",
  true,
));

/* 2 trailing backslash not doubled */
results.push(scenario(
  '2 trailing backslash not doubled',
  "    for _ in 0..(backslashes * 2) {\n        out.push('\\\\');\n    }",
  "    for _ in 0..backslashes {\n        out.push('\\\\');\n    }",
  true,
));

/* 3 empty string not quoted */
results.push(scenario(
  '3 empty string not quoted',
  "    let needs_quotes = arg.is_empty()\n        || arg.contains(' ')\n        || arg.contains('\\t')\n        || arg.contains('\"');",
  "    let needs_quotes = arg.contains(' ')\n        || arg.contains('\\t')\n        || arg.contains('\"');",
  true,
));

/* 4 pipe args omitted */
results.push(scenario(
  '4 pipe-out arg omitted',
  "        quote_windows_arg(&format!(\"{PIPE_OUT_ARG}{pipe_out}\"))",
  "        String::new()",
  true,
));

/* 5 exe not quoted */
results.push(scenario(
  '5 exe not quoted',
  "        quote_windows_arg(exe),",
  "        exe.to_string(),",
  true,
));

/* 6 domain not dot */
results.push(scenario(
  '6 credentials domain not dot',
  "        \".\"",
  "        \"\"",
  true,
));

/* 7 spawn ignores failure (returns Spawned anyway) */
results.push(scenario(
  '7 spawn failure ignored',
  "    if let Some(code) = spawn_error {\n        return SpawnOutcome::Failed {\n            win32_code: code,\n            message: format!(\"CreateProcessWithLogonW 失败: Win32 {code}\"),\n        };\n    }",
  "    /* 破坏：不检查 spawn_error（失败也当成成功） */",
  true,
));

/* 8 pid==0 not rejected */
results.push(scenario(
  '8 pid==0 not rejected',
  "    if pi.hProcess.is_invalid() || pi.dwProcessId == 0 {",
  "    if pi.hProcess.is_invalid() {",
  false, /* unobservable: CreateProcessWithLogonW never returns pid 0 on failure (it returns Err) */
));

/* 9 STARTF flag wrong */
results.push(scenario(
  '9 STARTF_FORCEOFFFEEDBACK wrong value',
  "pub const STARTF_FORCEOFFFEEDBACK: u32 = 0x0000_0080;",
  "pub const STARTF_FORCEOFFFEEDBACK: u32 = 0x0000_0040;",
  true,
));

/* 10 si.cb not set (spawn always fails) */
results.push(scenario(
  '10 si.cb not set (build_startup_info)',
  "    si.cb = std::mem::size_of::<windows::Win32::System::Threading::STARTUPINFOW>() as u32;",
  "    si.cb = 0;",
  true,
));

/* 11 harmless */
results.push(scenario(
  '11 harmless comment change',
  "pub fn spawn_helper(",
  "pub fn spawn_helper( /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen;
console.log('10 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
