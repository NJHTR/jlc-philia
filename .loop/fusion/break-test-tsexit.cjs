const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: TS exit classification (item 91)

const SRC = 'local/src/exit-classify.ts';
const BACKUP = '.loop/fusion/.bt-backup-tsexit';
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
    cwd: '.', encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL', shell: true,
  });
  if (r.error && r.error.code === 'ETIMEDOUT') return { kind: 'hang', passed: 0, failed: 0, names: [] };
  const out = (r.stdout || '') + (r.stderr || '');
  const mPass = out.match(/# pass (\d+)/);
  const mFail = out.match(/# fail (\d+)/);
  const names = out.split('\n')
    .filter((l) => /^not ok /.test(l.trim()))
    .map((l) => l.trim().slice(0, 80));
  const compiled = /error TS\d+/.test(out);
  if (compiled && !mPass) {
    const first = out.split('\n').find((l) => /error TS\d+/.test(l));
    return { kind: 'compile_error', detail: first ? first.trim() : 'tsc failed', names: [] };
  }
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
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'hang' || r.kind === 'compile_error') : r.kind === 'pass';

  console.log('  [' + label + ']');
  if (r.kind === 'pass') console.log('    ' + r.passed + ' passed');
  else if (r.kind === 'test_fail') {
    console.log('    ' + r.passed + ' passed / ' + r.failed + ' failed');
    if (r.names.length) console.log('    failed: ' + r.names.slice(0, 3).join(' | '));
  } else if (r.kind === 'compile_error') console.log('    compile error: ' + r.detail);
  else console.log('    ' + r.kind);
  console.log('    ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('=== break test: TS exit classification ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 revert: exit code checked BEFORE stderr prefix (THE bug)
results.push(scenario(
  '1 ambiguous branch uses basis exit-code',
  "    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };\n  }\n\n  // ② 被沙箱拒绝",
  "    return { class: 'command-failed', exitCode, basis: 'exit-code' };\n  }\n\n  // ② 被沙箱拒绝",
  true,
));

// 2 ambiguous 125 -> sandbox-failed (the old wrong behavior)
results.push(scenario(
  '2 ambiguous 125 -> sandbox-failed',
  "    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };\n  }\n\n  // ② 被沙箱拒绝",
  "    return { class: 'sandbox-failed', exitCode, basis: 'exit-code' };\n  }\n\n  // ② 被沙箱拒绝",
  true,
));

// 3 ambiguous 126 -> denied (the old wrong behavior)
results.push(scenario(
  '3 ambiguous 126 -> denied',
  "    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };\n  }\n\n  // ③ 沙箱**拒绝**的可靠信号",
  "    return { class: 'denied', exitCode, basis: 'exit-code' };\n  }\n\n  // ③ 沙箱**拒绝**的可靠信号",
  true,
));

// 4 prefix no longer takes precedence (remove the prefix check entirely)
results.push(scenario(
  '4 prefix check removed',
  "  if (hasSandboxPrefix(stderr)) {\n    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };\n  }",
  "  if (false) {\n    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };\n  }",
  true,
));

// 5 harmless
results.push(scenario(
  '5 harmless comment change',
  "export function classify(input: ClassifyInput): Classification {",
  "export function classify(input: ClassifyInput): Classification { /* harmless */",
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
