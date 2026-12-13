const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: verify_process_image (codex app_package.rs:125-139)

const SRC = 'sandbox/src/setup_helper.rs';
const BACKUP = '.loop/fusion/.bt-backup-img';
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
  const r = spawnSync('cargo', ['test', '--lib', 'setup_helper'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000, killSignal: 'SIGKILL',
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

console.log('=== break test: verify_process_image ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 comparison always matches (impersonation undetected) */
results.push(scenario(
  '1 comparison always matches',
  "    if actual.as_os_str().eq_ignore_ascii_case(expected_canon.as_os_str()) {",
  "    if true {",
  true,
));

/* 2 comparison always mismatches */
results.push(scenario(
  '2 comparison always mismatches',
  "    if actual.as_os_str().eq_ignore_ascii_case(expected_canon.as_os_str()) {",
  "    if false {",
  true,
));

/* 3 query error treated as Match (fail-open) */
results.push(scenario(
  '3 query error treated as Match (fail-open)',
  "        return Ok(ImageVerdict::Unavailable {\n            reason: format!(\"QueryFullProcessImageNameW 失败: Win32 {}\", e.0),\n        });",
  "        return Ok(ImageVerdict::Match);",
  true,
));

/* 4 is_trusted true for Unavailable */
results.push(scenario(
  '4 is_trusted true for Unavailable',
  "        matches!(self, Self::Match)",
  "        !matches!(self, Self::Mismatch { .. })",
  true,
));

/* 5 use PROCESS_NAME_NATIVE instead of WIN32 */
results.push(scenario(
  '5 PROCESS_NAME_NATIVE instead of WIN32',
  "            PROCESS_NAME_WIN32,",
  "            windows::Win32::System::Threading::PROCESS_NAME_NATIVE,",
  true,
));

/* 6 gate_process_image never rejects */
results.push(scenario(
  '6 gate_process_image never rejects',
  "    if verdict.is_trusted() {\n        Ok(())\n    } else {\n        Err(verdict.explain())\n    }",
  "    Ok(())",
  true,
));

/* 7 harmless */
results.push(scenario(
  '7 harmless comment change',
  "pub fn gate_process_image(",
  "pub fn gate_process_image( /* harmless */",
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
