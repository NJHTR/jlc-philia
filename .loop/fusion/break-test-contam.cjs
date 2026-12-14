const fs = require('fs');
const { spawnSync } = require('child_process');

/*
 * item105 break-test: does check-source-contamination.cjs actually detect
 * contamination?
 *
 * 4 scenarios:
 *   1 inject "harmless" marker into a Rust file  -> must detect
 *   2 inject "破坏：" comment                     -> must detect
 *   3 inject "if false {"                        -> must detect
 *   4 harmless real change (add a normal comment)-> must NOT detect
 */

const TARGET = 'sandbox/src/win_quote.rs';
const BACKUP = '.loop/fusion/.bt-backup-contam';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(TARGET, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

const orig = fs.readFileSync(TARGET, 'utf8');
const crlf = (orig.match(/\r\n/g) || []).length;
const lf = (orig.match(/(?<!\r)\n/g) || []).length;
const useCrlf = crlf > lf;
const origLen = Buffer.byteLength(orig, 'utf8');
const norm = orig.replace(/\r\n/g, '\n');
fs.writeFileSync(BACKUP, orig);
console.log('CRLF mode: ' + useCrlf);

function withFile(content, fn) {
  try {
    fs.writeFileSync(MARKER, TARGET, 'utf8');
    fs.writeFileSync(TARGET, useCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(TARGET, orig, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runDetector() {
  const r = spawnSync('node', ['.loop/fusion/check-source-contamination.cjs'], {
    encoding: 'utf8', timeout: 60000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  return {
    status: r.status,
    detected: /CONTAMINATION DETECTED/.test(out),
    clean: /NO CONTAMINATION/.test(out),
    out,
  };
}

function scenario(label, mutate, expectDetect) {
  const modified = mutate(norm);
  if (modified === norm) { console.log('  X [' + label + '] mutate no-op'); return false; }

  const r = withFile(modified, () => runDetector());
  const correct = expectDetect ? (r.detected && r.status !== 0) : (r.clean && r.status === 0);

  console.log('  [' + label + ']');
  console.log('    status=' + r.status + ' detected=' + r.detected + ' clean=' + r.clean);
  console.log('    ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('');
console.log('=== break test: source contamination detector ===');

const base = runDetector();
console.log('[baseline] status=' + base.status + ' clean=' + base.clean);
const baseOk = base.clean && base.status === 0;
console.log('    ' + (baseOk ? 'PASS' : 'FAIL'));
if (!baseOk) {
  try { fs.unlinkSync(BACKUP); } catch (e) {}
  process.exitCode = 1;
  process.exit(0);
}

console.log('');
console.log('[scenarios]');
const results = [];

results.push(scenario('1 harmless marker',
  (t) => t.replace('pub fn quote_windows_arg(arg: &str) -> String {',
                   'pub fn quote_windows_arg(arg: &str) -> String { /* harmless */'),
  true));

results.push(scenario('2 break comment',
  (t) => t.replace('pub fn quote_windows_arg(arg: &str) -> String {',
                   'pub fn quote_windows_arg(arg: &str) -> String {\n    /* 破坏：测试 */'),
  true));

results.push(scenario('3 if false short-circuit',
  (t) => t.replace('pub fn quote_windows_arg(arg: &str) -> String {',
                   'pub fn quote_windows_arg(arg: &str) -> String {\n    if false { return String::new(); }'),
  true));

results.push(scenario('4 harmless real comment',
  (t) => t.replace('pub fn quote_windows_arg(arg: &str) -> String {',
                   'pub fn quote_windows_arg(arg: &str) -> String {\n    // item105 harmless real change'),
  false));

const final = runDetector();
const len = fs.statSync(TARGET).size;
console.log('');
console.log('[after restore] status=' + final.status + ' clean=' + final.clean);
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('');
console.log('[verdict]');
const allCorrect = baseOk && results.every((x) => x === true) && final.clean && len === origLen;
console.log('3 caught + harmless real pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
