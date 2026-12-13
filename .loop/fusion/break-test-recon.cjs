const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: recon three-state distinction + lib migration (item 87)

const SRC = 'sandbox/src/recon.rs';
const LIB = 'sandbox/src/lib.rs';
const MAIN = 'sandbox/src/main.rs';
const BACKUP = '.loop/fusion/.bt-backup-recon';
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
  const r = spawnSync('cargo', ['test', '--lib', 'recon'], {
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

console.log('=== break test: recon three-state ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} processExit(); }
function processExit() { process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 is_confirmed_empty treats Unavailable as empty (the classic bug)
results.push(scenario(
  '1 Unavailable counted as confirmed empty',
  "        matches!(self, Self::Ok(v) if v.is_empty())",
  "        matches!(self, Self::Unavailable(_)) || matches!(self, Self::Ok(v) if v.is_empty())",
  true,
));

// 2 rule_count returns 0 for Unavailable
results.push(scenario(
  '2 rule_count returns 0 for Unavailable',
  "            Self::Unavailable(_) => None,",
  "            Self::Unavailable(_) => Some(0),",
  true,
));

// 3 is_unavailable inverted
results.push(scenario(
  '3 is_unavailable inverted',
  "        matches!(self, Self::Unavailable(_))",
  "        matches!(self, Self::Ok(_))",
  true,
));

// 4 list_wfp_rules pretends success
results.push(scenario(
  '4 list_wfp_rules pretends success',
  "    WfpRecon::Unavailable(\n        \"FwpmFilterEnum0 返回 0x8032xxxx（WFP 错误域，非 ACCESS_DENIED）—— \\\n         无法区分参数错误与枚举受限，未定性\"\n            .to_string(),\n    )",
  "    WfpRecon::Ok(vec![])",
  true,
));

// 5 is_confirmed_empty true for non-empty Ok
results.push(scenario(
  '5 confirmed empty for non-empty Ok',
  "        matches!(self, Self::Ok(v) if v.is_empty())",
  "        matches!(self, Self::Ok(_))",
  true,
));

// 6 harmless
results.push(scenario(
  '6 harmless comment change',
  "    pub fn is_confirmed_empty(&self) -> bool {",
  "    pub fn is_confirmed_empty(&self) -> bool { /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 迁移验证 */
const libSrc = fs.readFileSync(LIB, 'utf8');
const mainSrc = fs.readFileSync(MAIN, 'utf8');
const inLib = /pub mod recon;/.test(libSrc);
const notModInMain = !/^\s*mod recon;/m.test(mainSrc);
const usesFromLib = /use jlc_sandbox::recon;/.test(mainSrc);
console.log('[migration] in lib: ' + inLib + ', not mod in main: ' + notModInMain + ', main uses lib: ' + usesFromLib);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && inLib && notModInMain && usesFromLib;
console.log('5 caught + harmless pass + integrity + migration: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
