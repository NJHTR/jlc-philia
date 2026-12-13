const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: denied prefix separation (item 92)

const RUST = 'sandbox/src/exit_code.rs';
const RMAIN = 'sandbox/src/main.rs';
const TS = 'local/src/exit-classify.ts';
const BACKUP = '.loop/fusion/.bt-backup-deniedp';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(RUST, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

const orig = fs.readFileSync(RUST, 'utf8');
const origLen = Buffer.byteLength(orig, 'utf8');
fs.writeFileSync(BACKUP, orig);

const usesCrlf = (orig.match(/\r\n/g) || []).length > (orig.match(/(?<!\r)\n/g) || []).length;
const norm = orig.replace(/\r\n/g, '\n');
console.log('CRLF mode:', usesCrlf);

function withFile(content, fn) {
  try {
    fs.writeFileSync(MARKER, RUST, 'utf8');
    fs.writeFileSync(RUST, content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(RUST, orig, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runRust() {
  const r = spawnSync('cargo', ['test', '--lib', 'exit_code'], {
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

  const r = withFile(writeBack, () => runRust());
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

console.log('=== break test: denied prefix separation ===');

const base = runRust();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 denied prefix equals failed prefix (prefixes not distinct)
results.push(scenario(
  '1 denied prefix = failed prefix',
  "pub const SANDBOX_DENIED_PREFIX: &str = \"jlc-sandbox-denied: \";",
  "pub const SANDBOX_DENIED_PREFIX: &str = \"jlc-sandbox: \";",
  true,
));

// 2 stderr_says_denied also matches failed prefix
results.push(scenario(
  '2 denied matches failed prefix',
  "        line.trim_start().starts_with(SANDBOX_DENIED_PREFIX)",
  "        line.trim_start().starts_with(SANDBOX_FAILED_PREFIX)",
  true,
));

// 3 stderr_says_failed also matches denied prefix
results.push(scenario(
  '3 failed matches denied prefix',
  "        s.starts_with(SANDBOX_FAILED_PREFIX) && !s.starts_with(SANDBOX_DENIED_PREFIX)",
  "        s.starts_with(SANDBOX_FAILED_PREFIX) || s.starts_with(SANDBOX_DENIED_PREFIX)",
  true,
));

// 4 note prefix treated as failed
results.push(scenario(
  '4 note prefix treated as failed',
  "pub const SANDBOX_FAILED_PREFIX: &str = \"jlc-sandbox: \";",
  "pub const SANDBOX_FAILED_PREFIX: &str = \"jlc-sandbox\";",
  true,
));

// 5 harmless
results.push(scenario(
  '5 harmless comment change',
  "pub fn stderr_says_denied(stderr: &str) -> bool {",
  "pub fn stderr_says_denied(stderr: &str) -> bool { /* harmless */",
  false,
));

const final = runRust();
const len = fs.statSync(RUST).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 接线验证：main.rs 拒绝路径是否用新前缀 */
const mainSrc = fs.readFileSync(RMAIN, 'utf8');
const deniedSites = (mainSrc.match(/jlc-sandbox-denied:/g) || []).length;
const failedSites = (mainSrc.match(/eprintln!\("jlc-sandbox: /g) || []).length;
console.log('[wiring] main.rs denied-prefix sites: ' + deniedSites + ', failed-prefix sites: ' + failedSites);

/* ★★★★★ TS 侧 */
const tsSrc = fs.readFileSync(TS, 'utf8');
const tsHasDenied = tsSrc.includes('jlc-sandbox-denied:');
const tsHasFn = tsSrc.includes('hasDeniedPrefix');
console.log('[wiring] ts denied prefix: ' + tsHasDenied + ', hasDeniedPrefix: ' + tsHasFn);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && deniedSites >= 4 && tsHasDenied && tsHasFn;
console.log('4 caught + harmless pass + integrity + wiring: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
