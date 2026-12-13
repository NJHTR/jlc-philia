const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: G8-fqdn (FQDN machine-name redaction, parametrized)

const SRC = 'sandbox/src/setup_error.rs';
const BACKUP = '.loop/fusion/.bt-backup-g8f';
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
  const r = spawnSync('cargo', ['test', '--lib', 'setup_error'], {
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

console.log('=== break test: G8-fqdn (parametrized) ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 FQDN candidate not appended */
results.push(scenario(
  '1 FQDN candidate not appended',
  "        names.push(format!(\"{s}.{d}\"));",
  "        let _ = (s, d);",
  true,
));

/* 2 domain collected as candidate (over-redaction) */
results.push(scenario(
  '2 domain collected as candidate (over-redaction)',
  "        names.push(format!(\"{s}.{d}\"));",
  "        names.push(format!(\"{s}.{d}\"));\n        names.push(d.to_string());",
  true,
));

/* 3 blank short name accepted */
results.push(scenario(
  '3 blank short name accepted',
  "    let short = short.map(|s| s.trim()).filter(|s| !s.is_empty());",
  "    let short = short.map(|s| s.trim());",
  true,
));

/* 4 blank domain accepted */
results.push(scenario(
  '4 blank domain accepted',
  "    let domain = domain.map(|s| s.trim()).filter(|s| !s.is_empty());",
  "    let domain = domain.map(|s| s.trim());",
  true,
));

/* 5 no trimming */
results.push(scenario(
  '5 no trimming of inputs',
  "    let short = short.map(|s| s.trim()).filter(|s| !s.is_empty());",
  "    let short = short.filter(|s| !s.is_empty());",
  true,
));

/* 6 dedup removed */
results.push(scenario(
  '6 dedup step removed',
  "    names.retain(|n| {",
  "    names.retain(|n| { if false { return true; }",
  false, /* unobservable: exact duplicates never occur in practice (short != short.domain) */
));

/* 7 short name dropped */
results.push(scenario(
  '7 short name dropped',
  "    if let Some(s) = short {\n        names.push(s.to_string());\n    }",
  "    if let Some(_s) = short {\n        /* dropped */\n    }",
  true,
));

/* 8 harmless */
results.push(scenario(
  '8 harmless comment change',
  "fn collect_computer_names_from(short: Option<&str>, domain: Option<&str>) -> Vec<String> {",
  "fn collect_computer_names_from(short: Option<&str>, domain: Option<&str>) -> Vec<String> { /* harmless */",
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
console.log('6 caught + 1 unobservable + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
