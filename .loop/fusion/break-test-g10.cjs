const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G10（wait_for_complete_frame）
//
// 核心安全属性：
//   ① ★★★★★ 必须判「头 + payload 都在」（只判头 → read_exact 永久阻塞）
//   ② ★★★★★ 超长帧必须立即报错（不是等到超时）
//   ③ ★★★ 头没读满 4 字节 → 不完整
//   ④ ★★★ 长度必须按小端解析
//   ⑤ ★★★ 轮询会多次窥视（不是一次就放弃）
//   ⑥ ★★★ 窥视不消费数据（PeekNamedPipe 的语义）
//   ⑦ ★★ 窥视失败必须立即传播（不继续等）

const SRC = 'sandbox/src/ipc_framed.rs';
const BACKUP = '.loop/fusion/.bt-backup-g10';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 已恢复\n');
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

  /*
   * ★★★★★ 第 99 项：timeout 240000 -> 60000。
   *
   * 〔★★★★ 实测根因〕场景 ⑦「不检查超时」的破坏**故意制造无限循环** ->
   * 测试真的 hang（实测 60s 仍未返回）。
   * 原 timeout=240s × 8 场景 = 最坏 1920s > 复核工具 1800s -> **必然超时**。
   * 〔★★★ 修法〕hang 场景不需要 240s 就能判定；正常测试最慢 ~7s
   * （改源码后重新编译）-> 60s 足够区分「慢」与「hang」；
   * 8 × 60 = 480s，远低于 1800s。
   */
function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'ipc_framed'], {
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
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: [`exit ${r.status}`] };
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
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(modified, () => runTests());
  /*
   * ★★★ 修正：`hang` 也算「有效捕获」。
   *
   * 〔为什么〕场景⑦「不检查超时」的破坏会让函数**永久循环** →
   * 进程挂起 → `spawnSync` 超时 → `kind = hang`。
   * **挂起正是这个破坏的正确后果**（真实代码里就是进程卡死）。
   *
   * 〔★ 但要区分「破坏导致的挂起」与「测试本身太慢」〕
   * 只有 `expectFail = true` 的场景才接受 `hang`；
   * `expectFail = false` 的场景（无害改动）挂起仍然是 ❌。
   */
  const correct = expectFail
    ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'hang')
    : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log('    💥 进程异常 → 有效捕获');
  else if (r.kind === 'hang') console.log('    ⏱ 挂起 → **有效捕获**（破坏导致永久循环）');
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 3).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：G10（wait_for_complete_frame）===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

/* ① 只判头读满（不判 payload 到达） */
results.push(scenario(
  '① ★★★★★ 只判头读满、不判 payload 到达',
  "    Ok((total_available as usize) >= FRAME_HEADER_LEN + frame_len)",
  "    Ok(true) /* 破坏：只判头 */",
  true,
));

/* ② 超长帧不报错（继续等） */
results.push(scenario(
  '② ★★★★★ 超长帧不报错（继续等到超时）',
  "    if frame_len > max_frame_len {",
  "    if false {",
  true,
));

/* ③ 头没读满也判完整 */
results.push(scenario(
  '③ ★★★ 头没读满 4 字节也判完整',
  "    if header_bytes_read < FRAME_HEADER_LEN as u32 {",
  "    if false {",
  true,
));

/* ④ 长度按大端解析 */
results.push(scenario(
  '④ ★★★ 长度按大端解析',
  "    let frame_len = u32::from_le_bytes(*header) as usize;",
  "    let frame_len = u32::from_be_bytes(*header) as usize;",
  true,
));

/* ⑤ 轮询一次就放弃（不循环） */
results.push(scenario(
  '⑤ ★★★ 轮询一次就放弃',
  "            Ok(false) => { /* 继续等 */ }",
  "            Ok(false) => return Ok(WaitOutcome::TimedOut { waited_ms: 0 }),",
  true,
));

/* ⑥ 窥视失败不传播（当成没数据继续等） */
results.push(scenario(
  '⑥ ★★ 窥视失败当成没数据（继续等）',
  "        let (bytes_read, total_available) = backend.peek(&mut header)?;",
  "        let (bytes_read, total_available) = match backend.peek(&mut header) { Ok(v) => v, Err(_) => (0, 0) };",
  true,
));

/* ⑦ 超时不检查（永久循环）→ 会挂起 */
results.push(scenario(
  '⑦ ★★★ 不检查超时（永久循环 → 挂起）',
  "        if remaining.is_zero() {\n            return Ok(WaitOutcome::TimedOut {\n                waited_ms: start.elapsed().as_millis() as u64,\n            });\n        }",
  "        /* 破坏：不检查超时 */",
  true,
));

/* ⑧ 无害改动 */
results.push(scenario(
  '⑧ 无害改动（只改注释，应仍通过）',
  "pub const FRAME_HEADER_LEN: usize = 4;",
  "pub const FRAME_HEADER_LEN: usize = 4; /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${len} vs ${origLen} → ${len === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen;
console.log('7 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
