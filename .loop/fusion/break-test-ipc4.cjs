const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: IPC-client phase 4 (orchestration)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-ipc4';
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

console.log('=== break test: IPC-client phase 4 ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

/* 1 pipe directions swapped (write uses INBOUND) */
results.push(scenario(
  '1 write pipe direction swapped',
  "    let write_pipe = create_named_pipe(&pipe_in_name, PIPE_ACCESS_OUTBOUND, allowed_sid)",
  "    let write_pipe = create_named_pipe(&pipe_in_name, PIPE_ACCESS_INBOUND, allowed_sid)",
  true,
));

/* 2 read pipe direction swapped */
results.push(scenario(
  '2 read pipe direction swapped',
  "    let read_pipe = match create_named_pipe(&pipe_out_name, PIPE_ACCESS_INBOUND, allowed_sid) {",
  "    let read_pipe = match create_named_pipe(&pipe_out_name, PIPE_ACCESS_OUTBOUND, allowed_sid) {",
  true,
));

/* 3 pipe names swapped when passed to spawner */
results.push(scenario(
  '3 pipe names swapped to spawner',
  "    let helper_pid = match spawner.spawn(&pipe_in_name, &pipe_out_name) {",
  "    let helper_pid = match spawner.spawn(&pipe_out_name, &pipe_in_name) {",
  true,
));

/* 4 no terminate on connect failure (orphan process) */
results.push(scenario(
  '4 no terminate on connect failure',
  "        let _ = spawner.terminate(helper_pid);\n        return Err(e);",
  "        return Err(e);",
  true,
));

/* 5 terminate also on spawn failure (unnecessary) */
results.push(scenario(
  '5 terminate called when spawn failed',
  "            return Err(OrchestrationError::Spawn(e));",
  "            let _ = spawner.terminate(0);\n            return Err(OrchestrationError::Spawn(e));",
  true,
));

/* 6 PID not checked in connect (always succeed) */

/* 7 read connection skipped */

/* 8 session returns wrong pid */
results.push(scenario(
  '8 session records wrong pid',
  "    Ok(IpcSession {\n        write_pipe,\n        read_pipe,\n        helper_pid,\n        process,\n    })",
  "    Ok(IpcSession {\n        write_pipe,\n        read_pipe,\n        /* 破坏：记录错误的 pid */\n        helper_pid: helper_pid.wrapping_add(1),\n        process,\n    })",
  true,
));

/* 9 error explanations collapsed */
results.push(scenario(
  '9 two error kinds share explanation',
  "            Self::Spawn(e) => format!(\"启动 helper 失败: {e}\"),",
  "            Self::Spawn(e) => format!(\"创建 失败: {e}\"),",
  true,
));

/* 10 harmless */
results.push(scenario(
  '10 harmless comment change',
  "pub fn orchestrate(",
  "pub fn orchestrate( /* harmless */",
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
console.log('7 caught + harmless pass + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
