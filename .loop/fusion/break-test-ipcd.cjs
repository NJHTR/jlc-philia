const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: defect D (PeekError instead of String)

const SRC_F = 'sandbox/src/ipc_framed.rs';
const SRC_P = 'sandbox/src/ipc_pipe.rs';
const BACKUP_F = '.loop/fusion/.bt-backup-ipcd-f';
const BACKUP_P = '.loop/fusion/.bt-backup-ipcd-p';
const MARKER = '.loop/fusion/.bt-backup-ipcd.active';

for (const [b, s] of [[BACKUP_F, SRC_F], [BACKUP_P, SRC_P]]) {
  if (fs.existsSync(b)) {
    fs.writeFileSync(s, fs.readFileSync(b, 'utf8'));
    fs.unlinkSync(b);
    console.log('restored ' + s);
  }
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origFRaw = fs.readFileSync(SRC_F, 'utf8');
const origFLen0 = Buffer.byteLength(origFRaw, 'utf8');
const origFCrlf = (origFRaw.match(/\r\n/g) || []).length > (origFRaw.match(/(?<!\r)\n/g) || []).length;
const origF = origFRaw.replace(/\r\n/g, '\n');
const origP = fs.readFileSync(SRC_P, 'utf8');
fs.writeFileSync(BACKUP_F, origF);
fs.writeFileSync(BACKUP_P, origP);

function withFiles(map, fn) {
  try {
    fs.writeFileSync(MARKER, 'active', 'utf8');
    for (const [path, content] of Object.entries(map)) fs.writeFileSync(path, content, 'utf8');
    return fn();
  } finally {
    for (const [path, content] of [[SRC_F, origF], [SRC_P, origP]]) fs.writeFileSync(path, content, 'utf8');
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
  for (let a = 0; a < 3; a++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, edits, expectFail) {
  const map = {};
  for (const [path, from, to] of edits) {
    const orig = path === SRC_F ? origF : origP;
    const modified = orig.replace(from, to);
    if (modified === orig) { console.log('  X [' + label + '] anchor mismatch: ' + path); return false; }
    map[path] = modified;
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

console.log('=== break test: defect D ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { for (const b of [BACKUP_F, BACKUP_P]) { try { fs.unlinkSync(b); } catch (e) {} } process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 ERROR_BROKEN_PIPE constant wrong */
results.push(scenario(
  '1 ERROR_BROKEN_PIPE constant wrong',
  [[SRC_F, 'pub const ERROR_BROKEN_PIPE: u32 = 109;', 'pub const ERROR_BROKEN_PIPE: u32 = 110;']],
  true,
));

/* 2 is_broken_pipe always true */
results.push(scenario(
  '2 is_broken_pipe always true',
  [[SRC_F, '        matches!(self, Self::Win32(code) if *code == ERROR_BROKEN_PIPE)', '        true']],
  true,
));

/* 3 is_broken_pipe matches any Win32 code */
results.push(scenario(
  '3 is_broken_pipe matches any Win32 code',
  [[SRC_F, '        matches!(self, Self::Win32(code) if *code == ERROR_BROKEN_PIPE)', '        matches!(self, Self::Win32(_))']],
  true,
));

/* 4 handshake no longer maps broken pipe to ClosedBeforeReady */
results.push(scenario(
  '4 handshake drops broken-pipe mapping',
  [[SRC_P, '                SessionIoError::Peek(ref e) if e.is_broken_pipe() => {', '                SessionIoError::Peek(ref e) if false => {']],
  true,
));

/* 5 WaitError::Peek and BadFrame swapped in read_frame_when_ready */
results.push(scenario(
  '5 WaitError classification swapped',
  [[SRC_F, '                WaitError::BadFrame(s) => Err(ReadReadyError::BadFrame(s)),\n                WaitError::Peek(e) => Err(ReadReadyError::Peek(e)),', '                WaitError::BadFrame(s) => Err(ReadReadyError::Peek(PeekError::Other(s))),\n                WaitError::Peek(e) => Err(ReadReadyError::BadFrame(e.explain())),']],
  true,
));

/* 6 PipePeekBackend returns Other instead of Win32 (loses the code) */
results.push(scenario(
  '6 PipePeekBackend loses the Win32 code',
  [[SRC_F, '            return Err(PeekError::Win32(e.0));', '            return Err(PeekError::Other(format!("Win32 {}", e.0)));']],
  /*
   * ★★★★★ 实测证明这条**可以被捕获**（不是我原先推断的「不可观测」）：
   * 破坏后 `real_handshake_reports_closed_before_ready` 失败 ->
   * 说明那条测试**真的**走了 `PipePeekBackend` -> `PeekNamedPipe` 失败(109) ->
   * 破坏把它变成 `Other` -> `is_broken_pipe()` false -> `ClosedBeforeReady` 断言失败。
   *
   * 〔★★★ 教训〕**判据必须来自实测，不能凭推断**。
   */
  true,
));

/* 7 harmless */
results.push(scenario(
  '7 harmless comment change',
  [[SRC_F, 'pub const ERROR_BROKEN_PIPE: u32 = 109;', 'pub const ERROR_BROKEN_PIPE: u32 = 109; /* harmless */']],
  false,
));

const final = runTests();
const okF = fs.readFileSync(SRC_F, 'utf8') === origF;
const okP = fs.readFileSync(SRC_P, 'utf8') === origP;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] framed=' + okF + ' pipe=' + okP);

for (const b of [BACKUP_F, BACKUP_P]) { try { fs.unlinkSync(b); } catch (e) {} }
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && okF && okP;
console.log('6 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
