const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: cancellation token (codex lib.rs:21-46 + 626-646)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-cancel';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/*
 * ★★★★★ 第 98 项：CRLF 归一。
 *
 * 〔★★★★ 为什么必须〕多行锚点在 CRLF 源码上**匹配不到** ——
 * 锚点里的 `{\n` 与源码的 `{\r\n` 不同 -> 场景 1 报 anchor mismatch，
 * 而单行锚点（场景 2-6）不受影响 -> **只有多行锚点的场景失败**。
 * 〔★★★ origLen 保持原始字节长度，用于 integrity 校验。〕
 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
fs.writeFileSync(BACKUP, origRaw);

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

console.log('=== break test: cancellation token ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 no cancellation check at all (cancellation never takes effect -> waits forever) */
results.push(scenario(
  '1 cancellation never checked (waits for process)',
  "            if token.is_cancelled() {\n                return Ok(WaitExitOutcome::Cancelled);\n            }",
  "            if false {\n                return Ok(WaitExitOutcome::Cancelled);\n            }",
  true,
));

/* 2 infinite wait without slicing (cannot cancel) */
results.push(scenario(
  '2 infinite wait without slicing',
  "                None => CANCEL_POLL_SLICE_MS as u32,",
  "                None => INFINITE,",
  true,
));

/* 3 Cancelled collapsed into TimedOut */
results.push(scenario(
  '3 Cancelled collapsed into TimedOut',
  "                return Ok(WaitExitOutcome::Cancelled);",
  "                return Ok(WaitExitOutcome::TimedOut);",
  true,
));

/* 4 slice constant wrong */
results.push(scenario(
  '4 CANCEL_POLL_SLICE_MS wrong',
  "pub const CANCEL_POLL_SLICE_MS: u64 = 50;",
  "pub const CANCEL_POLL_SLICE_MS: u64 = 51;",
  true,
));

/* 5 from_flag snapshots instead of tracking */
results.push(scenario(
  '5 from_flag snapshots the value',
  "        Self::new(move || flag.load(std::sync::atomic::Ordering::SeqCst))",
  "        let now = flag.load(std::sync::atomic::Ordering::SeqCst);\n        Self::new(move || now)",
  true,
));

/* 6 needs_termination always false (orphan processes) */
results.push(scenario(
  '6 needs_termination always false',
  "        matches!(self, Self::TimedOut | Self::Cancelled)",
  "        false",
  true,
));

/* 7 harmless */
results.push(scenario(
  '7 harmless comment change',
  "pub const CANCEL_POLL_SLICE_MS: u64 = 50;",
  "pub const CANCEL_POLL_SLICE_MS: u64 = 50; /* harmless */",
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
console.log('6 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
