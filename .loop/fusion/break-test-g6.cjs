const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G6（validate_current 防 TOCTOU）
//
// 核心安全属性：
//   ① ★★★★★ 必须检查「仍然禁用」（UF_ACCOUNTDISABLE）
//   ② ★★★★★ 必须检查「SID 相同」（防删后重建）
//   ③ ★★★ 账号不存在 → 跳过（不是报错）
//   ④ ★★★ 查询失败 → QueryFailed（不是 AccountChanged）
//   ⑤ ★★★★★ 校验失败 → 一步都不执行
//   ⑥ ★★★ 校验失败 → finished 保持 false
//   ⑦ ★★★ ValidateCurrent 必须是第 0 步
//   ⑧ ★★ UF_ACCOUNTDISABLE 常量值正确

const SRC = 'sandbox/src/uninstall.rs';
const BACKUP = '.loop/fusion/.bt-backup-g6';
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
  const r = spawnSync('cargo', ['test', '--lib', 'uninstall'], {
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

console.log('=== 破坏验证：G6（validate_current 防 TOCTOU）===\n');

{
  const t0 = Date.now();
  spawnSync('cargo', ['build', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 600000,
  });
  console.log(`[预热] 编译耗时 ${Date.now() - t0} ms\n`);
}

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

/* ① ★★★★★ 不检查「仍然禁用」 */
results.push(scenario(
  '① ★★★★★ 不检查「仍然禁用」（账号被启用也放行）',
  "        if (flags & UF_ACCOUNTDISABLE) == 0 {",
  "        if false {",
  true,
));

/* ② ★★★★★ 不检查 SID */
results.push(scenario(
  '② ★★★★★ 不检查 SID（账号重建也放行）',
  "            Some(sid) if sid == account.sid => { /* ✅ 一致 */ }",
  "            Some(_sid) => { /* 破坏：不比较 */ }",
  true,
));

/* ③ ★★★ 账号不存在时报错（应跳过） */
results.push(scenario(
  '③ ★★★ 账号不存在时报错（应跳过）',
  "            continue;",
  "            return Err(ValidateError::AccountChanged { name: name.clone(), detail: \"absent\".to_string() });",
  true,
));

/* ④ ★★★ 查询失败被当成 AccountChanged */
results.push(scenario(
  '④ ★★★ 查询失败被当成 AccountChanged',
  "            .map_err(|reason| ValidateError::QueryFailed {\n                name: name.clone(),\n                reason,\n            })?;",
  "            .map_err(|reason| ValidateError::AccountChanged {\n                name: name.clone(),\n                detail: reason,\n            })?;",
  true,
));

/* ⑤ ★★★★★ 校验失败仍然继续执行 */
results.push(scenario(
  '⑤ ★★★★★ 校验失败仍然继续执行（会删错对象）',
  "                return report;",
  "                /* 破坏：不 return，继续执行 */",
  true,
));

/* ⑥ ★★★ 校验失败仍标记 finished */
results.push(scenario(
  '⑥ ★★★ 校验失败仍标记 finished（不可观测）',
  "                return report;",
  "                self.finished = true;\n                return report;",
  /*
   * ★★★ 期望「不应失败」—— `finished` **不在 `UninstallReport` 里**。
   *
   * 〔为什么不可观测〕
   * `finish(mut self)` 按值消费 `self` → 返回后 `self` 已被丢弃 →
   * `self.finished` **无从观察**（`is_finished()` 拿不到已消费的 self）。
   *
   * 〔★ 已覆盖的等价属性〕
   * `finish_refuses_to_proceed_when_account_changed` 断言：
   * · ValidateCurrent = Failed
   * · 后端一次都没被调用
   * · 其余步骤全部 Skipped
   * **→ 这些都比 `finished` 更能反映「没有完成」。**
   *
   * → 如实标注：**这一层不可观测**。
   */
  false,
));

/* ⑦ ★★★ ValidateCurrent 不在第 0 步 */
results.push(scenario(
  '⑦ ★★★ ValidateCurrent 不在第 0 步（挪到最后）',
  "            Self::ValidateCurrent,\n            Self::ReleaseLog,",
  "            Self::ReleaseLog,",
  true,
));

/* ⑧ ★★ UF_ACCOUNTDISABLE 常量写错 */
results.push(scenario(
  '⑧ ★★ UF_ACCOUNTDISABLE 常量写错（0x2 → 0x10）',
  "pub const UF_ACCOUNTDISABLE: u32 = 0x0000_0002;",
  "pub const UF_ACCOUNTDISABLE: u32 = 0x0000_0010;",
  true,
));

/* ⑨ 无害改动 */
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  "pub fn validate_current(",
  "pub fn validate_current(/* harmless */",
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
console.log('7 个破坏被捕获 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
