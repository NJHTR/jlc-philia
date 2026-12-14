const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: exit code semantics (item 89)

const SRC = 'sandbox/src/exit_code.rs';
const MAIN = 'sandbox/src/main.rs';
const BACKUP = '.loop/fusion/.bt-backup-exitc';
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
  const r = spawnSync('cargo', ['test', '--lib', 'exit_code'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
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
  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out) || /STATUS_ACCESS_VIOLATION/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : 'compile failed/ICE', names: [] };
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
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'hang' || r.kind === 'compile_error') : r.kind === 'pass';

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

console.log('=== break test: exit code semantics ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 command exit 126 gets denied semantics (THE bug)
results.push(scenario(
  '1 command 126 marked denied',
  "        return ExitClass {\n            code: byte,\n            sandbox_fault: false,\n            denied: false,\n        };",
  "        return ExitClass {\n            code: byte,\n            sandbox_fault: false,\n            denied: byte == EXIT_SANDBOX_DENIED,\n        };",
  true,
));

// 2 sandbox 126 not denied
results.push(scenario(
  '2 sandbox 126 not denied',
  "        denied: byte == EXIT_SANDBOX_DENIED,",
  "        denied: false,",
  true,
));

// 3 sandbox 125 not fault
results.push(scenario(
  '3 sandbox 125 not fault',
  "        sandbox_fault: byte == EXIT_SANDBOX_FAILED,",
  "        sandbox_fault: false,",
  true,
));

// 4 out-of-u8 truncation (0x100 -> 0 silently)
results.push(scenario(
  '4 out-of-u8 truncates to 0',
  "    let byte = if code <= 255 { code as u8 } else { 1 };",
  "    let byte = code as u8;",
  true,
));

// 5 spawn access denied not mapped to denied
results.push(scenario(
  '5 spawn access denied not denied',
  "            denied: true,",
  "            denied: false,",
  true,
));

// 6 spawn other errors not mapped to fault
results.push(scenario(
  '6 spawn other error not fault',
  "        sandbox_fault: true,\n        denied: false,\n    }\n}",
  "        sandbox_fault: false,\n        denied: false,\n    }\n}",
  true,
));

// 7 is_command_result inverted
results.push(scenario(
  '7 is_command_result inverted',
  "        !self.sandbox_fault && !self.denied",
  "        self.sandbox_fault || self.denied",
  true,
));

// 8 harmless
results.push(scenario(
  '8 harmless comment change',
  "pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass {",
  "pub fn classify_exit(code: u32, from_sandbox: bool) -> ExitClass { /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 接线验证（只查代码，跳过注释） */
const mainSrc = fs.readFileSync(MAIN, 'utf8');
function hasCode(src, needle) {
  return src.split("\n").some((line) => {
    const s = line.trim();
    if (s.startsWith("//") || s.startsWith("*") || s.startsWith("/*")) return false;
    return line.includes(needle);
  });
}
const usesLib = hasCode(mainSrc, 'jlc_sandbox::exit_code::');
const usesClassify = hasCode(mainSrc, 'classify_exit(code?, false)');
const noLocalClass = !hasCode(mainSrc, 'pub struct ExitClass');
console.log('[wiring] uses lib: ' + usesLib + ', classify_exit(false): ' + usesClassify + ', no local ExitClass: ' + noLocalClass);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && usesLib && usesClassify && noLocalClass;
console.log('7 caught + harmless pass + integrity + wiring: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
