const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: codex acl.rs:918-920 semantics (write returns bool)

const SRC_D = 'sandbox/src/deny_ace.rs';
const SRC_A = 'sandbox/src/acl_win.rs';
const BACKUP_D = '.loop/fusion/.bt-backup-ace916-d';
const BACKUP_A = '.loop/fusion/.bt-backup-ace916-a';
const MARKER = '.loop/fusion/.bt-backup-ace916.active';

for (const [b, s] of [[BACKUP_D, SRC_D], [BACKUP_A, SRC_A]]) {
  if (fs.existsSync(b)) {
    fs.writeFileSync(s, fs.readFileSync(b, 'utf8'));
    fs.unlinkSync(b);
    console.log('restored ' + s);
  }
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origDRaw = fs.readFileSync(SRC_D, 'utf8');
const origDLen0 = Buffer.byteLength(origDRaw, 'utf8');
const origDCrlf = (origDRaw.match(/\r\n/g) || []).length > (origDRaw.match(/(?<!\r)\n/g) || []).length;
const origD = origDRaw.replace(/\r\n/g, '\n');
const origA = fs.readFileSync(SRC_A, 'utf8');
fs.writeFileSync(BACKUP_D, origD);
fs.writeFileSync(BACKUP_A, origA);

const dCrlf = (origD.match(/\r\n/g) || []).length > (origD.match(/(?<!\r)\n/g) || []).length;
const aCrlf = (origA.match(/\r\n/g) || []).length > (origA.match(/(?<!\r)\n/g) || []).length;
const normD = origD.replace(/\r\n/g, '\n');
const normA = origA.replace(/\r\n/g, '\n');
console.log('CRLF: deny_ace=' + dCrlf + ' acl_win=' + aCrlf);

function withFiles(map, fn) {
  try {
    fs.writeFileSync(MARKER, 'active', 'utf8');
    for (const [path, content] of Object.entries(map)) fs.writeFileSync(path, content, 'utf8');
    return fn();
  } finally {
    for (const [path, content] of [[SRC_D, origD], [SRC_A, origA]]) fs.writeFileSync(path, content, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib'], {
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

function scenario(label, edits, expectFail) {
  const map = {};
  for (const [path, from, to] of edits) {
    const orig = path === SRC_D ? origD : origA;
    const norm = path === SRC_D ? normD : normA;
    const crlf = path === SRC_D ? dCrlf : aCrlf;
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

console.log('=== break test: acl.rs:918-920 semantics ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { for (const b of [BACKUP_D, BACKUP_A]) { try { fs.unlinkSync(b); } catch (e) {} } process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 add_deny_ace_persisted ignores the bool (always Added) */
results.push(scenario(
  '1 persisted ignores the bool (always Added)',
  [[SRC_D, '    let added = backend.write_deny_ace(path, sid, kind)?;\n\n    Ok(if added {\n        DenyOutcome::Added\n    } else {\n        DenyOutcome::AlreadyPresent\n    })', '    let _added = backend.write_deny_ace(path, sid, kind)?;\n\n    Ok(DenyOutcome::Added)']],
  true,
));

/* 2 write_ace_with returns true when already present (inverted) */
results.push(scenario(
  '2 write_ace_with inverts the early return',
  [[SRC_A, '        return Ok(false);', '        return Ok(true);']],
  true,
));

/* 3 write_ace_with returns false at the end (inverted) */
results.push(scenario(
  '3 write_ace_with inverts the success return',
  [[SRC_A, '    Ok(true) /* ★ 真的加了 */', '    Ok(false) /* ★ 真的加了 */']],
  true,
));

/* 4 harmless */
results.push(scenario(
  '4 harmless comment change',
  [[SRC_D, 'pub fn add_deny_ace_persisted(', 'pub fn add_deny_ace_persisted( /* harmless */']],
  false,
));

const final = runTests();
const okD = fs.readFileSync(SRC_D, 'utf8') === origD;
const okA = fs.readFileSync(SRC_A, 'utf8') === origA;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] deny_ace=' + okD + ' acl_win=' + okA);

for (const b of [BACKUP_D, BACKUP_A]) { try { fs.unlinkSync(b); } catch (e) {} }
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && okD && okA;
console.log('3 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
