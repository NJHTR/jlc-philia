const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G9（错误码 24 vs 22）

const SRC = 'sandbox/src/setup_error.rs';
const BACKUP = '.loop/fusion/.bt-backup-g9';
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

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'setup_error'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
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
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed') : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log('    💥 进程异常 → 有效捕获');
  else if (r.kind === 'hang') console.log('    ⏱ 挂起');
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 3).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：G9（错误码 24 vs 22）===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

/* ① 计数清单少一个码 */
results.push(scenario(
  '① ★★★★★ 计数清单少一个码（23 个）',
  "            SetupErrorCode::HelperWfpFilterVerifyFailed,\n            SetupErrorCode::HelperSandboxLockFailed,",
  "            SetupErrorCode::HelperSandboxLockFailed,",
  true,
));

/* ② 穷尽 match 少一个分支（加 _ => 99 保持编译） */
results.push(scenario(
  '② ★★★★★ 穷尽 match 少一个分支（编号重复）',
  "                SetupErrorCode::HelperWfpFilterVerifyFailed => 22,",
  "                SetupErrorCode::HelperWfpFilterVerifyFailed => 21,",
  true,
));

/* ③ 校验失败的解释被改成与加失败相同 */
results.push(scenario(
  '③ ★★★★ 校验失败的解释与加失败相同',
  "            Self::HelperWfpFilterVerifyFailed => {\n                \"★★★★★ WFP 过滤器加成功了，但读回校验发现写错了 —— 规则不生效，网络实际未被限制\"\n            }",
  "            Self::HelperWfpFilterVerifyFailed => \"添加 WFP 网络过滤器失败\",",
  true,
));

/* ④ 两个新码序列化名相同 */
results.push(scenario(
  '④ ★★★★ HelperWfpFilterVerifyFailed 序列化名与 AddFailed 相同',
  "    HelperWfpFilterVerifyFailed,",
  "    #[serde(rename = \"helper_wfp_filter_add_failed\")]\n    HelperWfpFilterVerifyFailed,",
  true,
));

/* ⑤ 新码归到 orchestrator 侧 */
results.push(scenario(
  '⑤ ★★★ HelperUserProvisionFailed 归到 orchestrator 侧',
  "                | Self::OrchestratorHelperIncomplete",
  "                | Self::OrchestratorHelperIncomplete\n                | Self::HelperUserProvisionFailed",
  true,
));

/* ⑥ 无害改动（用不依赖 & 的锚点） */
results.push(scenario(
  '⑥ 无害改动（只改注释，应仍通过）',
  "    /// 中文解释（供用户界面）。",
  "    /// 中文解释（供用户界面）。/* harmless */",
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
console.log('5 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
