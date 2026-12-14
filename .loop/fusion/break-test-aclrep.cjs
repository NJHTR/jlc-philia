const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: acl_repair pure logic + lib migration (item 86)

const SRC = 'sandbox/src/acl_repair.rs';
const LIB = 'sandbox/src/lib.rs';
const MAIN = 'sandbox/src/main.rs';
const BACKUP = '.loop/fusion/.bt-backup-aclrep';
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
  const r = spawnSync('cargo', ['test', '--lib', 'acl_repair'], {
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

console.log('=== break test: acl_repair pure logic ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 prefix too wide (S-1-15- would also catch capability SIDs)
results.push(scenario(
  '1 prefix too wide (matches capability SIDs)',
  "    txt.starts_with(\"S-1-15-2-\")",
  "    txt.starts_with(\"S-1-15-\")",
  true,
));

// 2 prefix too narrow (drops the package RID)
results.push(scenario(
  '2 prefix too narrow',
  "    txt.starts_with(\"S-1-15-2-\")",
  "    txt.starts_with(\"S-1-15-2-1-\")",
  true,
));

// 3 contains instead of starts_with
results.push(scenario(
  '3 contains instead of starts_with',
  "    txt.starts_with(\"S-1-15-2-\")",
  "    txt.contains(\"S-1-15-2-\")",
  true,
));

// 4 refused reports completed=true (silent failure)
results.push(scenario(
  '4 refused reports completed',
  "    fn refused(ace_before: Option<u32>) -> Self {\n        Self {\n            completed: false,\n            verified: false,",
  "    fn refused(ace_before: Option<u32>) -> Self {\n        Self {\n            completed: true,\n            verified: false,",
  true,
));

// 5 grant_failed reports verified=true
results.push(scenario(
  '5 grant_failed reports verified',
  "    fn grant_failed(ace_before: Option<u32>) -> Self {\n        Self {\n            completed: false,\n            verified: false,",
  "    fn grant_failed(ace_before: Option<u32>) -> Self {\n        Self {\n            completed: false,\n            verified: true,",
  true,
));

// 6 failure variants merged (Refused == GrantFailed)
results.push(scenario(
  '6 failure variants merged',
  "    /// 授权失败（API 返回错误）。\n    GrantFailed,",
  "    /// 授权失败（API 返回错误）。\n    GrantFailed,\n    #[doc(hidden)]\n    _Merged,",
  false,
));

// 7 harmless
results.push(scenario(
  '7 harmless comment change',
  "pub fn is_foreign_package_sid_text(txt: &str) -> bool {",
  "pub fn is_foreign_package_sid_text(txt: &str) -> bool { /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 验证迁移：acl_repair 现在在库里 */
const libSrc = fs.readFileSync(LIB, 'utf8');
const mainSrc = fs.readFileSync(MAIN, 'utf8');
const inLib = /pub mod acl_repair;/.test(libSrc);
const notModInMain = !/^\s*mod acl_repair;/.test(mainSrc.split('\n').find((l) => l.trim() === 'mod acl_repair;') || '');
const usesFromLib = /use jlc_sandbox::acl_repair;/.test(mainSrc);
console.log('[migration] in lib: ' + inLib + ', not mod in main: ' + notModInMain + ', main uses lib: ' + usesFromLib);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && inLib && usesFromLib;
console.log('5 caught + harmless pass + integrity + migration: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
