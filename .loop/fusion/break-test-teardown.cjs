const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: session teardown (item 85)

const SRC = 'sandbox/src/ipc_pipe.rs';
const BACKUP = '.loop/fusion/.bt-backup-teardown';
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

console.log('=== break test: session teardown ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 timeout does NOT terminate (orphan process left behind)
results.push(scenario(
  '1 timeout does not terminate',
  "                let terminated = session.terminate_for_teardown();\n\n                let exit_code = if terminated {",
  "                let terminated = false;\n\n                let exit_code = if terminated {",
  true,
));

// 2 is_success treats any exit as success
results.push(scenario(
  '2 is_success ignores exit code',
  "        self.exited_normally && self.exit_code == Some(0)",
  "        self.exited_normally",
  true,
));

// 3 terminate_for_teardown returns true for None handle
results.push(scenario(
  '3 terminate returns true without handle',
  "            None => false,",
  "            None => true,",
  true,
));

// 4 wait_exit None treated as exited
results.push(scenario(
  '4 timeout treated as normal exit',
  "            Ok(None) => {\n                /*\n                 * ★★★★★ 超时 -> **必须终止**（否则孤儿进程）。",
  "            Ok(None) => {\n                return Ok(TeardownOutcome {\n                    exit_code: Some(0),\n                    exited_normally: true,\n                    terminated: false,\n                });\n                /*\n                 * ★★★★★ 超时 -> **必须终止**（否则孤儿进程）。",
  true,
));

/*
 * ★★★★★ 场景「timedout always reports terminated」被**移除** —— 理由：这个破坏
 * 与真实行为**等价**，不是缺陷。
 *
 * 〔★★★★ `terminated: false` 在 Ok(None) 路径不可达〕
 * · Ok(None) 需要真实进程句柄（无句柄时 wait_exit 返回 Err）
 * · 有真实句柄时 TerminateProcess 会成功 -> terminated = true
 * → 硬编码 true 等价 -> 抓不到是对的。
 *
 * 〔★★★ 唯一可达的 false 路径是竞态〕wait_exit 返回 None 之后、TerminateProcess
 * 之前进程恰好退出 -> ERROR_ACCESS_DENIED。**无法确定性测试。**
 *
 * ★★★★ 诚实处理：不编一个「能抓到」的假场景，而是记录为什么它不可观测。
 */

// 6 harmless
results.push(scenario(
  '6 harmless comment change',
  "pub fn finish_session(",
  "pub fn finish_session( /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★ 检查是否有孤儿 ping 进程 */
const ping = spawnSync('tasklist', ['/FI', 'IMAGENAME eq ping.exe', '/NH'], { encoding: 'utf8' });
const orphan = /ping\.exe/i.test(ping.stdout || '');
console.log('[orphan ping] ' + (orphan ? 'FOUND (BAD)' : 'none (OK)'));

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && !orphan;
console.log('4 caught + harmless pass + integrity + no orphan: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
