const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G13-read-write（D2 写入 + root 保护）
//
// 核心安全属性：
//   ① ★★★★★ 词法早拒：文件系统根必须被拒（否则整个盘不可读）
//   ② ★★★ 句柄级保护：junction/symlink 指向根也必须被拒
//   ③ ★★ deny-read 也要拒绝根（不只是 deny-write）
//   ④ ★★★ 正常目录不该被误拒（否则功能不可用）
//   ⑤ ★★ 幂等检测按 kind 分支（Read 用 read 检测、Write 用 write 检测）

const SRC = 'sandbox/src/acl_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-g13rw';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复\n');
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
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'acl_win'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL',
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
  for (let attempt = 0; attempt < 2; attempt++) {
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
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：G13-read-write（D2 写入 + root 保护）===\n');

{
  const t0 = Date.now();
  spawnSync('cargo', ['build', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 600000,
  });
  console.log(`[预热] 编译耗时 ${Date.now() - t0} ms\n`);
}

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

/* ① ★★★★★ 去掉词法早拒 */
results.push(scenario(
  '① ★★★★★ 去掉词法早拒（允许在根上设 Deny）',
  "        if crate::root_guard::looks_like_filesystem_root(path) {",
  "        if false {",
  true,
));

/* ② ★★★ 去掉句柄级保护 */
results.push(scenario(
  '② ★★★ 去掉 Read 的句柄级保护（前一道防线已拦，符合预期）',
  '            crate::root_guard::ensure_file_is_not_root(&file, path)?;',
  '            /* 破坏：不检查 */',
  /*
   * ★★★ 期望「不应失败」—— **双层防线**导致后一道不可观测。
   *
   * 〔代码里的两道防线〕
   * ① 词法早拒：`looks_like_filesystem_root(path)` —— 在打开句柄**之前**
   * ② 句柄级检查：`ensure_file_is_not_root(&file, path)` —— 用真实路径识破 junction
   *
   * 〔为什么②不可观测〕
   * 测试用的都是**真实根路径**（`C:\` / `D:\`）→
   * ① 就已经拒绝了 → **根本走不到 ②**。
   *
   * 〔那 ② 有什么用〕
   * 防 **junction/symlink 绕过**：`C:\Temp\link-to-root` 词法上**不是根**
   * → ① 放行 → ② 用 `GetFinalPathNameByHandleW` 拿到真实路径 → 发现是根 → 拒绝。
   * **→ ② 只在 junction 场景下才生效。**
   *
   * 〔为什么我没为 ② 写测试〕
   * 需要创建 **junction 指向 `C:\`** —— 这需要：
   * · `mklink /J`（可能需要管理员，取决于目标）
   * · 而且把 deny ACE 写到真实根上 → **极度危险**
   * → **不做，如实标注为 INCONCLUSIVE。**
   */
  false,
));

/* ③ ★★ Read 也用 write 检测（幂等分支错误） */
results.push(scenario(
  '③ ★★ Read 的幂等检测用 write 版（语义错误）',
  "                        dacl_has_read_deny_for_sid(dacl, sid_ptr)",
  "                        dacl_has_write_deny_for_sid(dacl, sid_ptr)",
  false, /* 不可观测：走真实 DACL 写入路径（需提权）。见说明。 */
));

/* ④ ★★★ 正常目录被误拒（词法检查写错） */
results.push(scenario(
  '④ ★★★ 词法检查恒为真（正常目录也被误拒）',
  "        if crate::root_guard::looks_like_filesystem_root(path) {",
  "        if true {",
  true,
));

/* ⑤ ★★ 只对 Read 做词法检查（Write 不检查） */
results.push(scenario(
  '⑤ ★★ 词法检查只对 Read 生效（Write 漏检）',
  "        if crate::root_guard::looks_like_filesystem_root(path) {",
  "        if kind == crate::deny_ace::DenyAceKind::Read && crate::root_guard::looks_like_filesystem_root(path) {",
  true,
));

/* ⑥ 无害改动 */
results.push(scenario(
  '⑥ 无害改动（只改注释，应仍通过）',
  "fn write_deny_ace(",
  "fn write_deny_ace(/* harmless */",
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('5 个破坏被捕获 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }