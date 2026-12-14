const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: G4-wire (hash gate wired into RealSpawner::spawn)

const SRC_P = 'sandbox/src/ipc_pipe.rs';
const SRC_H = 'sandbox/src/setup_helper.rs';
const BACKUP_P = '.loop/fusion/.bt-backup-g4w-p';
const BACKUP_H = '.loop/fusion/.bt-backup-g4w-h';
const MARKER = '.loop/fusion/.bt-backup-g4w.active';

for (const [b, s] of [[BACKUP_P, SRC_P], [BACKUP_H, SRC_H]]) {
  if (fs.existsSync(b)) {
    fs.writeFileSync(s, fs.readFileSync(b, 'utf8'));
    fs.unlinkSync(b);
    console.log('restored ' + s);
  }
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origPRaw = fs.readFileSync(SRC_P, 'utf8');
const origPLen0 = Buffer.byteLength(origPRaw, 'utf8');
const origPCrlf = (origPRaw.match(/\r\n/g) || []).length > (origPRaw.match(/(?<!\r)\n/g) || []).length;
const origP = origPRaw.replace(/\r\n/g, '\n');
const origH = fs.readFileSync(SRC_H, 'utf8');
fs.writeFileSync(BACKUP_P, origP);
fs.writeFileSync(BACKUP_H, origH);

const pCrlf = (origP.match(/\r\n/g) || []).length > (origP.match(/(?<!\r)\n/g) || []).length;
const hCrlf = (origH.match(/\r\n/g) || []).length > (origH.match(/(?<!\r)\n/g) || []).length;
const normP = origP.replace(/\r\n/g, '\n');
const normH = origH.replace(/\r\n/g, '\n');
console.log('CRLF: ipc_pipe=' + pCrlf + ' setup_helper=' + hCrlf);

function withFiles(map, fn) {
  try {
    fs.writeFileSync(MARKER, 'active', 'utf8');
    for (const [path, content] of Object.entries(map)) fs.writeFileSync(path, content, 'utf8');
    return fn();
  } finally {
    for (const [path, content] of [[SRC_P, origP], [SRC_H, origH]]) fs.writeFileSync(path, content, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib'], {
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

function scenario(label, edits, expectFail) {
  const map = {};
  for (const [path, from, to] of edits) {
    const norm = path === SRC_P ? normP : normH;
    const crlf = path === SRC_P ? pCrlf : hCrlf;
    const modified = norm.replace(from, to);
    if (modified === norm) { console.log('  X [' + label + '] anchor mismatch: ' + path); return false; }
    map[path] = crlf ? modified.replace(/\n/g, '\r\n') : modified;
  }

  const r = withFiles(map, () => runTests());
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

console.log('=== break test: G4-wire ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { for (const b of [BACKUP_P, BACKUP_H]) { try { fs.unlinkSync(b); } catch (e) {} } process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 gate disabled by default (opt-out instead of opt-in) */
results.push(scenario(
  '1 hash gate defaults to disabled',
  [[SRC_P, '            enforce_hash_gate: true,', '            enforce_hash_gate: false,']],
  true,
));

/* 2 spawn ignores the gate */
results.push(scenario(
  '2 spawn ignores the gate',
  [[SRC_P, '        if self.enforce_hash_gate {', '        if false {']],
  true,
));

/* 3 with_hash_pinning inverted */
results.push(scenario(
  '3 with_hash_pinning inverted',
  [[SRC_P, '        self.enforce_hash_gate = enforce;', '        self.enforce_hash_gate = !enforce;']],
  true,
));

/* 4 option_env ignored (always UNPINNED) */
results.push(scenario(
  '4 option_env ignored (always UNPINNED)',
  [[SRC_H, '        Some(v) if !v.is_empty() => v,\n        _ => "UNPINNED",', '        _ => "UNPINNED",']],
  false, /* unobservable in a build without JLC_HELPER_SHA256; would need an injected build */
));

/* 5 empty string not treated as unpinned */
results.push(scenario(
  '5 empty string not treated as unpinned',
  [[SRC_H, '        Some(v) if !v.is_empty() => v,', '        Some(v) => v,']],
  false, /* unobservable without an empty-but-set env var at compile time */
));

/* 6 harmless */
results.push(scenario(
  '6 harmless comment change',
  [[SRC_P, '    pub fn with_hash_pinning(mut self, enforce: bool) -> Self {', '    pub fn with_hash_pinning(mut self, enforce: bool) -> Self { /* harmless */']],
  false,
));

const final = runTests();
const okP = fs.readFileSync(SRC_P, 'utf8') === origP;
const okH = fs.readFileSync(SRC_H, 'utf8') === origH;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ipc_pipe=' + okP + ' setup_helper=' + okH);

for (const b of [BACKUP_P, BACKUP_H]) { try { fs.unlinkSync(b); } catch (e) {} }
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && okP && okH;
console.log('3 caught + 2 unobservable + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
