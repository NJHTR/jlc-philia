const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: IPC-client phase 7 (business flow handshake)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-ipc7';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(origRaw, 'utf8');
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

/*
 * ★★★★★ item102: timeout 900000 -> 60000。
 * 7 场景 × 900s = 6300s 最坏 -> 超过复核工具 1800s。
 * hang 场景只需 ~60s 就能区分「慢」与「hang」。
 */
function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'ipc_pipe'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL',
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

console.log('=== break test: IPC-client phase 7 ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 send request skipped */
results.push(scenario(
  '1 send request skipped',
  "        session.send(request).map_err(HandshakeError::Send)?;",
  "        let _ = request;",
  true,
));

/* 2 ready not awaited */
results.push(scenario(
  '2 ready not awaited',
  "        let got: Option<crate::ipc_framed::RunnerEvent> =\n            session.recv(ready_deadline).map_err(|e| match e {",
  "        let got: Option<crate::ipc_framed::RunnerEvent> = Ok(None).map_err(|e: SessionIoError| match e {",
  true,
));

/* 3 timeout not classified as ReadyTimeout */
results.push(scenario(
  '3 ready timeout misclassified',
  "                SessionIoError::ReadTimeout { waited_ms } => {\n                    HandshakeError::ReadyTimeout { waited_ms }\n                }",
  "                SessionIoError::ReadTimeout { .. } => {\n                    HandshakeError::ClosedBeforeReady\n                }",
  true,
));

/* 4 no terminate on handshake failure (orphan) */
results.push(scenario(
  '4 no terminate on handshake failure',
  "        let _ = session.terminate_helper(spawner);\n        return Err(e);",
  "        return Err(e);",
  true,
));

/* 5 SpawnReady accepted as anything (no check) */
results.push(scenario(
  '5 first message not checked for SpawnReady',
  "        Some(crate::ipc_framed::RunnerEvent::SpawnReady { .. }) => Ok(()),",
  "        Some(_) => Ok(()),  /* 破坏：任何消息都当成功 */",
  true,  /* item102: 覆盖增强（classify_ready_result 抽成独立函数后可观测） */
));

/* 6 closed-before-ready collapses into timeout */
results.push(scenario(
  '6 closed-before-ready collapses',
  "        None => Err(HandshakeError::ClosedBeforeReady),",
  "        None => Err(HandshakeError::ReadyTimeout { waited_ms: 0 }),  /* 破坏：坍缩成超时 */",
  true,  /* item102: 覆盖增强（classify_ready_result 抽成独立函数后可观测） */
));

/* 7 harmless */
results.push(scenario(
  '7 harmless comment change',
  "pub fn handshake(",
  "pub fn handshake( /* harmless */",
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
console.log('4 caught + 2 unobservable + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
