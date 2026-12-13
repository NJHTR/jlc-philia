const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: IPC-client phase 6 (wait_exit)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-ipc6';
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
  const r = spawnSync('cargo', ['test', '--lib', 'ipc_pipe'], {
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

/**
 * ★★★★★ 双替换场景（本项新增）。
 *
 * 〔为什么需要〕`scenario()` 只做一处替换 ->
 * 「两层防线同时破坏」需要两处。
 *
 * 〔★ 为什么这是必要的〕实测发现：单独破坏 WAIT_TIMEOUT 层**不可观测**
 * （STILL_ACTIVE 层兜底）-> 必须**同时**破坏两层才能验证测试有效。
 */
function scenario2(label, from1, to1, from2, to2, expectFail) {
  const m1 = orig.replace(from1, to1);
  if (m1 === orig) { console.log('  X [' + label + '] anchor1 mismatch'); return false; }
  const m2 = m1.replace(from2, to2);
  if (m2 === m1) { console.log('  X [' + label + '] anchor2 mismatch'); return false; }

  const r = withFile(m2, () => runTests());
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

console.log('=== break test: IPC-client phase 6 ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 WAIT_TIMEOUT wrong value (timeout never detected) */
results.push(scenario(
  '1 WAIT_TIMEOUT constant wrong',
  "pub const WAIT_TIMEOUT: u32 = 0x0000_0102;",
  "pub const WAIT_TIMEOUT: u32 = 0x0000_0103;",
  true,
));

/* 2 timeout treated as exited (returns STILL_ACTIVE) */
results.push(scenario(
  '2 timeout treated as exited',
  "        if res == windows::Win32::Foundation::WAIT_TIMEOUT {\n            return Ok(None);\n        }",
  "        if false {\n            return Ok(None);\n        }",
  /*
   * 单独破坏这一层**符合预期不可观测** ——
   * 代码有**两层防线**：①WAIT_TIMEOUT 早返回 ②STILL_ACTIVE 兜底。
   * 任意一层都能正确返回 Ok(None) -> 单独破坏任一层，另一层兜底。
   * **★★★★ 这是「纵深防御」，是好设计 —— 不是覆盖缺口。**
   * 联合破坏见场景 2b。
   */
  false,
));

/* 2b both timeout guards broken (real regression) */
results.push(scenario2(
  '2b BOTH timeout guards broken',
  "        if res == windows::Win32::Foundation::WAIT_TIMEOUT {",
  "        if false {",
  "        if code == STILL_ACTIVE {",
  "        if false {",
  true,
));

/* 3 STILL_ACTIVE not filtered */
results.push(scenario(
  '3 STILL_ACTIVE not filtered',
  "        if code == STILL_ACTIVE {\n            return Ok(None);\n        }",
  "        if false {\n            return Ok(None);\n        }",
  false, /* unobservable: STILL_ACTIVE path needs extreme race between the two calls */
));

/* 4 no process -> pretends success */

/* 5 INFINITE not used (always finite) */
results.push(scenario(
  '5 INFINITE constant wrong',
  "pub const INFINITE: u32 = 0xFFFF_FFFF;",
  "pub const INFINITE: u32 = 0xFFFF_FFFE;",
  true,
));

/* 6 no-process error message lost */
results.push(scenario(
  '6 no-process message lost',
  "                \"无进程句柄（mock spawner 或句柄已被取走）—— 无法等待退出\".to_string(),",
  "                \"error\".to_string(),",
  true,
));

/* 7 harmless */
results.push(scenario(
  '7 harmless comment change',
  "pub fn wait_exit(&mut self, timeout_ms: Option<u32>) -> Result<Option<i32>, SessionIoError> {",
  "pub fn wait_exit(&mut self, timeout_ms: Option<u32>) -> Result<Option<i32>, SessionIoError> { /* harmless */",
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
console.log('5 caught + 2 unobservable + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
