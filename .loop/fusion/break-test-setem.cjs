const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: SetErrorMode + capture order (item 81)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-setem';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

const orig = fs.readFileSync(SRC, 'utf8');
const origLen = Buffer.byteLength(orig, 'utf8');
fs.writeFileSync(BACKUP, orig);

const usesCrlf = (orig.match(/\r\n/g) || []).length > (orig.match(/(?<!\r)\n/g) || []).length;
const norm = orig.replace(/\r\n/g, '\n');
console.log('CRLF mode:', usesCrlf);

function withFile(content, fn) {
  try {
    fs.writeFileSync(MARKER, SRC, 'utf8');
    fs.writeFileSync(SRC, content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, orig, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'ipc_pipe'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 600000, killSignal: 'SIGKILL',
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
  for (let a = 0; a < 2; a++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, from, to, expectFail) {
  if (from === to) { console.log("  X [" + label + "] from===to"); return false; }
  const modified = norm.replace(from, to);
  if (modified === norm) { console.log('  X [' + label + '] anchor mismatch'); return false; }
  const writeBack = usesCrlf ? modified.replace(/\n/g, '\r\n') : modified;

  const r = withFile(writeBack, () => runTests());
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

console.log('=== break test: SetErrorMode ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 SEM constant wrong
results.push(scenario(
  '1 SEM_FAILCRITICALERRORS wrong',
  "pub const SEM_FAILCRITICALERRORS_VALUE: u32 = 0x0001;",
  "pub const SEM_FAILCRITICALERRORS_VALUE: u32 = 0x0010;",
  true,
));

// 2 SEM_NOGPFAULTERRORBOX wrong
results.push(scenario(
  '2 SEM_NOGPFAULTERRORBOX wrong',
  "pub const SEM_NOGPFAULTERRORBOX_VALUE: u32 = 0x0002;",
  "pub const SEM_NOGPFAULTERRORBOX_VALUE: u32 = 0x0020;",
  true,
));

// 3 HELPER_ERROR_MODE uses OR wrongly
results.push(scenario(
  '3 HELPER_ERROR_MODE uses wrong combination',
  "pub const HELPER_ERROR_MODE: u32 = SEM_FAILCRITICALERRORS_VALUE | SEM_NOGPFAULTERRORBOX_VALUE;",
  "pub const HELPER_ERROR_MODE: u32 = SEM_FAILCRITICALERRORS_VALUE;",
  true,
));

// 4 restore BEFORE read (the classic bug)
results.push(scenario(
  '4 restore before read (wrong order)',
  "    let code = read_last_error(); /* ★ 先在恢复之前读 */\n    restore();                   /* ★ 再恢复 */",
  "    restore();                   /* 破坏：先恢复 */\n    let code = read_last_error();",
  true,
));

// 5 no restore on success path
results.push(scenario(
  '5 no restore on success path',
  "    if !is_failure {\n        /* 〔★★ 成功也要恢复错误模式 —— 否则污染后续启动〕 */\n        restore();\n        return None;\n    }",
  "    if !is_failure {\n        return None;\n    }",
  true,
));

// 6 restore called twice on failure
// 6 success path also reads the error code (wasted read + may overwrite semantics)
results.push(scenario(
  '6 success path also reads error code',
  "    if !is_failure {\n        /* 〔★★ 成功也要恢复错误模式 —— 否则污染后续启动〕 */\n        restore();\n        return None;\n    }",
  "    if !is_failure {\n        let _ = read_last_error();   /* 破坏：成功路径也读 */\n        restore();\n        return None;\n    }",
  true,
));

// 7 harmless
results.push(scenario(
  '7 harmless comment change',
  "pub fn capture_spawn_error(",
  "pub fn capture_spawn_error( /* harmless */",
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
console.log('6 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
