const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: note prefix exclusion (item 93)

const SRC = 'local/src/exit-classify.ts';
const BACKUP = '.loop/fusion/.bt-backup-notep';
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
  const r = spawnSync('npm', ['run', 'local:test'], {
    cwd: '.', encoding: 'utf8', timeout: 1800000, killSignal: 'SIGKILL', shell: true,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const mPass = out.match(/# pass (\d+)/);
  const mFail = out.match(/# fail (\d+)/);
  const names = out.split('\n')
    .filter((l) => /^not ok /.test(l.trim()))
    .map((l) => l.trim().slice(0, 70));
  const compiled = /error TS\d+/.test(out);
  if (compiled && !mPass) return { kind: 'compile_error', passed: 0, failed: 0, names: [] };
  if (!mPass) return { kind: 'crashed', passed: 0, failed: 0, names: [] };
  const passed = Number(mPass[1]);
  const failed = mFail ? Number(mFail[1]) : 0;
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
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'compile_error') : r.kind === 'pass';

  console.log('  [' + label + ']');
  if (r.kind === 'pass') console.log('    ' + r.passed + ' passed');
  else if (r.kind === 'test_fail') {
    console.log('    ' + r.passed + ' passed / ' + r.failed + ' failed');
    if (r.names.length) console.log('    failed: ' + r.names.slice(0, 3).join(' | '));
  } else console.log('    ' + r.kind);
  console.log('    ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('=== break test: note prefix exclusion ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 note exclusion removed from hasSandboxPrefix (the historical bug)
results.push(scenario(
  '1 note line treated as failure (historical bug)',
  "    if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;\n    if (line.startsWith(SANDBOX_STDERR_PREFIX)) return true;",
  "    if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) return true;\n    if (line.startsWith(SANDBOX_STDERR_PREFIX)) return true;",
  true,
));

// 2 failed prefix loses its colon (swallows note)
results.push(scenario(
  '2 failed prefix loses colon',
  "export const SANDBOX_STDERR_PREFIX = 'jlc-sandbox:';",
  "export const SANDBOX_STDERR_PREFIX = 'jlc-sandbox';",
  true,
));

// 3 note prefix value wrong
results.push(scenario(
  '3 note prefix value wrong',
  "export const SANDBOX_STDERR_NOTE_PREFIX = 'jlc-sandbox-note:';",
  "export const SANDBOX_STDERR_NOTE_PREFIX = 'jlc-sandbox:';",
  true,
));

// 4 denied prefix swallows note
results.push(scenario(
  '4 denied prefix swallows note',
  "export const SANDBOX_DENIED_PREFIX = 'jlc-sandbox-denied:';",
  "export const SANDBOX_DENIED_PREFIX = 'jlc-sandbox';",
  true,
));

// 5 harmless
results.push(scenario(
  '5 harmless comment change',
  "export function hasDeniedPrefix(stderr: string): boolean {",
  "export function hasDeniedPrefix(stderr: string): boolean { /* harmless */",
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
console.log('4 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
