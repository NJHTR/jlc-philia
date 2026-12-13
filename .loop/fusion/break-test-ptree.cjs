const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: process tree + script kind (item 95)

const SRC = 'sandbox/src/process_tree.rs';
const MAIN = 'sandbox/src/main.rs';
const BACKUP = '.loop/fusion/.bt-backup-ptree';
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
  const r = spawnSync('cargo', ['test', '--lib', 'process_tree'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 900000, killSignal: 'SIGKILL',
  });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  const names = out.split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));
  const ce = /error\[E\d+\]/.test(out) || /STATUS_ACCESS_VIOLATION/.test(out);
  if (ce && !found) return { kind: 'compile_error', passed: 0, failed: 0, names: [] };
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: [] };
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function scenario(label, from, to, expectFail) {
  if (from === to) { console.log("  X [" + label + "] from===to"); return false; }
  const modified = norm.replace(from, to);
  if (modified === norm) { console.log('  X [' + label + '] anchor mismatch'); return false; }
  const writeBack = usesCrlf ? modified.replace(/\n/g, '\r\n') : modified;

  const r = withFile(writeBack, () => runTestsOnce());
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

console.log('=== break test: process tree + script kind ===');

const base = runTestsOnce();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 reverse removed (shallow->deep = wrong kill order)
results.push(scenario(
  '1 reverse removed (shallow->deep)',
  "    ordered.reverse();\n    ordered",
  "    ordered",
  true,
));

// 2 root included
results.push(scenario(
  '2 root included in descendants',
  "        if cur != root {\n            ordered.push(cur);\n        }",
  "        ordered.push(cur);",
  true,
));

// 3 cycle guard removed (infinite loop)
results.push(scenario(
  '3 cycle guard removed',
  "        if !visited.insert(cur) {\n            continue;\n        }",
  "        visited.insert(cur);",
  true,
));

// 4 classify_script not lowercased
results.push(scenario(
  '4 classify not lowercased',
  "    let lower = program.to_ascii_lowercase();",
  "    let lower = program.to_string();",
  true,
));

// 5 classify uses contains instead of ends_with
results.push(scenario(
  '5 classify uses contains',
  "    if lower.ends_with(\".cmd\") || lower.ends_with(\".bat\") {",
  "    if lower.contains(\".cmd\") || lower.contains(\".bat\") {",
  true,
));

// 6 harmless
results.push(scenario(
  '6 harmless comment change',
  "pub fn classify_script(program: &str) -> ScriptKind {",
  "pub fn classify_script(program: &str) -> ScriptKind { /* harmless */",
  false,
));

const final = runTestsOnce();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 接线验证：main.rs 是否真的用库 */
const mainSrc = fs.readFileSync(MAIN, 'utf8');
const usesImport = mainSrc.includes('use jlc_sandbox::process_tree::');
const usesDesc = mainSrc.includes('descendants_from_snapshot(&snapshot_processes(), root)');
const noLocalEnum = !/^enum ScriptKind \{/m.test(mainSrc);
const noLocalCls = !/^fn classify_script/m.test(mainSrc);
console.log('[wiring] import: ' + usesImport + ', desc: ' + usesDesc + ', no local enum: ' + noLocalEnum + ', no local classify: ' + noLocalCls);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && usesImport && usesDesc && noLocalEnum && noLocalCls;
console.log('5 caught + harmless pass + integrity + wiring: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
