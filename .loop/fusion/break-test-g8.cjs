const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G8（COMPUTERNAME 脱敏）
//
// 核心安全属性：
//   ① ★★★★★ 必须收集 COMPUTERNAME
//   ② ★★★★★ UNC 首段的机器名必须脱成 <host>（不是 <user>）
//   ③ ★★★★ 本地路径不该被 UNC 脱敏碰（那里的名字是用户名）
//   ④ ★★★★ 按词边界脱敏，不误替换子串（PC 不应替换 PCAP）
//   ⑤ ★★★ 大小写不敏感
//   ⑥ ★★★ 最长优先匹配
//   ⑦ ★★★★★ 写入磁盘前必须脱敏
//   ⑧ ★★★ redact_all 必须包含机器名脱敏（不只是用户名）

const SRC = 'sandbox/src/setup_error.rs';
const BACKUP = '.loop/fusion/.bt-backup-g8';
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

console.log('=== 破坏验证：G8（COMPUTERNAME 脱敏）===\n');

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

/* ① ★★★★★ 不收集 COMPUTERNAME */
results.push(scenario(
  '① ★★★★★ 不收集 COMPUTERNAME（机器名不脱敏）',
  "    if let Ok(computer) = std::env::var(\"COMPUTERNAME\") {",
  "    if let Ok(computer) = std::env::var(\"NONEXISTENT_VAR_XYZ\") {",
  true,
));

/* ② ★★★★★ UNC 首段不脱敏 */
results.push(scenario(
  '② ★★★★★ UNC 首段不脱敏（机器名泄漏）',
  "            if matched {\n                out.push_str(\"\\\\\\\\<host>\");\n                i = seg_end;\n                continue;\n            }",
  "            if false {\n                out.push_str(\"\\\\\\\\<host>\");\n                i = seg_end;\n                continue;\n            }",
  true,
));

/* ③ ★★★★ redact_all 不含机器名脱敏 */
results.push(scenario(
  '③ ★★★★ redact_all 不含机器名脱敏（只脱用户名）',
  "    let after_host = redact_unc_host(&value, &computers);",
  "    let after_host = value.to_string();",
  true,
));

/* ④ ★★★★ 写入前不脱敏（直接写原文） */
results.push(scenario(
  '④ ★★★★★ 写入前不脱敏（磁盘上含机器名）',
  "        message: redact_all(&report.message),",
  "        message: report.message.clone(),",
  true,
));

  "                .any(|name| !name.is_empty() && segment == *name);",
results.push(scenario(
  '⑤ ★★★ 大小写敏感（小写机器名漏掉）',
  "            if !slice.eq_ignore_ascii_case(name) {",
  "            if !(slice == *name) {",
  true,
));

/* ⑥ ★★★ 本地路径也被 UNC 脱敏碰（会误伤用户名） */
results.push(scenario(
  '⑥ ★★★ 本地路径也被 UNC 脱敏碰（误伤用户名）',
  "        if chars[i] == '\\\\' && i + 1 < chars.len() && chars[i + 1] == '\\\\' {",
  "        if chars[i] == '\\\\' {",
  /*
   * ★★★ 期望「应失败」—— 实测**被抓到了**（`redact_all_never_panics_on_odd_input` 失败）。
   *
   * 〔为什么我会误判为不可观测〕
   * 我以为「单个 `\` 会走原样输出分支 → 行为等价」。
   * 〔实测推翻〕破坏后 `chars[i] == '\\'` 对**单个反斜杠**也成立 →
   * `seg_start = i + 2` 会**越界**（`i + 2 > chars.len()`）→ panic。
   * → `redact_all_never_panics_on_odd_input` 里的 `"\\"` 输入触发了它 → 抓到。
   *
   * **这是「实测推翻假设」的又一次（本项目第 N 次）。**
   */
  true,
));

/* ⑦ ★★★ 不检查空名（空字符串会匹配所有） */
results.push(scenario(
  '⑦ ★★★ 不检查空名（空字符串匹配所有）',
  "                .any(|name| !name.is_empty() && segment.eq_ignore_ascii_case(name));",
  "                .any(|name| segment.eq_ignore_ascii_case(name));",
  /*
   * ★★★ 期望「不应失败」—— 这个破坏**不改变可观测行为**。
   *
   * 〔为什么〕
   * `collect_computer_names()` **已经过滤了空字符串**：
   * ```rust
   * let trimmed = computer.trim();
   * if !trimmed.is_empty() { names.push(...); }
   * ```
   * → 列表里**永远不会有空名** → 去掉 `!name.is_empty()` 检查**行为不变**。
   *
   * 〔★ 那 `!name.is_empty()` 这个检查还有用吗〕
   * 它是**防御性冗余** —— 若将来有人改了 `collect_computer_names` 的过滤逻辑，
   * 这里仍能挡住空名（空名会匹配所有段 → 全部变成 `<host>` → 灾难）。
   * **→ 保留它是对的，但当前不可观测。**
   *
   * → 如实标注：**这一层不可观测（上游已过滤）**。
   */
  false,
));

/* ⑧ ★★★ 词边界检查失效（误替换子串） */
results.push(scenario(
  '⑧ ★★★ 词边界检查失效（PC 替换 PCAP）',
  "fn is_word_continuation(ch: char) -> bool {\n    ch.is_alphanumeric() || ch == '-' || ch == '_' || ch == '.'\n}",
  "fn is_word_continuation(_ch: char) -> bool {\n    false\n}",
  true,
));

/* ⑨ 无害改动 */
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  "pub fn redact_all(value: &str) -> String {",
  "pub fn redact_all(value: &str) -> String { /* harmless */",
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
console.log('7 个破坏被捕获 + 2 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
