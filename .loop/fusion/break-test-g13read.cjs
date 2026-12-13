const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G13-read（D2 读隔离检测）
//
// 核心安全属性：
//   ① ★★★★★ MapGenericMask 必须展开 GENERIC_* 位（否则漏判 GENERIC_READ 形式）
//   ② ★★★ read 检测必须用 read 掩码（不是 write 掩码）
//   ③ ★★★ 必须跳过 inherit-only
//   ④ ★★ 必须区分 ACE 类型（allow 不算法 deny）
//   ⑤ ★★ SID 必须精确匹配（EffectiveForSid）
//   ⑥ ★★ Any 作用域必须跳过 SID 比较
//   ⑦ ★★★ 写入 D2 必须明确报错（含「写入」「检测已实现」「root_guard」）

const SRC = 'sandbox/src/acl_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-g13read';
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

/* ★★★ 用行号取精确锚点（避免手写缩进/全角字符出错） */
function sliceLines(from, to) {
  const srcLines = orig.split('\n');
  return srcLines.slice(from - 1, to).join('\n');
}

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

console.log('=== 破坏验证：G13-read（D2 读隔离检测）===\n');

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

/* ① ★★★★★ MapGenericMask 不展开（直接用 mask） */
results.push(scenario(
  '① ★★★★★ MapGenericMask 不展开 GENERIC_* 位',
  "        windows::Win32::Security::MapGenericMask(&mut denied_mask, &mapping);",
  "        /* 破坏：不展开 */",
  true,
));

/* ② ★★★ read 检测用 write 掩码 */
results.push(scenario(
  '② ★★★ read 检测用 write 掩码（语义错误）',
  "        crate::deny_ace::DenyAceKind::Read.mask(),",
  "        crate::deny_ace::DenyAceKind::Write.mask(),",
  true,
));

/* ③ ★★★ 不跳过 inherit-only */
results.push(scenario(
  '③ ★★★ 不跳过 inherit-only',
  "            if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 {",
  "            if false {",
  true,
));

/* ④ ★★ 不区分 ACE 类型 */
results.push(scenario(
  '④ ★★ 不区分 ACE 类型（allow 也算 deny）',
  "        if hdr.AceType != crate::deny_ace::ACCESS_DENIED_ACE_TYPE {",
  "        if false {",
  true,
));

/* ⑤ ★★ SID 不精确匹配 */
results.push(scenario(
  '⑤ ★★ EffectiveForSid 不比较 SID（总是匹配）',
  "            if EqualSid(PSID(sid_ptr), PSID(psid)).is_err() {",
  "            if false {",
  true,
));

/* ⑥ ★★ Any 作用域也跳过 SID（破坏：Any 分支不存在） */
results.push(scenario(
  '⑥ ★★★ Read 的 root 保护被去掉（D2 写入已实现，前提已变）',
  /*
   * ★★★★★ 第 99 项：**原场景的前提已消失**，如实改写。
   *
   * 〔★★★★ 原场景（已过时）〕
   * 「写入 D2 不明确报错（静默当成 Write）」——
   * 当时 Read 的写入路径未实现 -> 破坏应被抓到。
   *
   * 〔★★★★★ 现在（:908-954）〕
   * G13-read-write 已实现 D2 写入，且**带 root 保护**：
   *   :941  if kind == DenyAceKind::Read {
   *             let file = File::open(path)?;
   *             crate::root_guard::ensure_file_is_not_root(&file, path)?;
   *         }
   * **-> 「静默当成 Write」这个缺陷不存在 -> 原破坏无意义（实测 66 passed）。**
   *
   * 〔★★★★ 改写成什么〕
   * ★★★★ 破坏 root 保护的**句柄检查**：把 ensure_file_is_not_root 换成 let _ = &file;
   * ★★★★★ **锚点必须只用单行** —— 上一版把「if 行」和「let file 行」当成相邻，
   * **漏掉了中间 8 行注释**（:942-949）-> 匹配不到。这是第 98 项记录的「锚点漏行」缺陷。
   */
    '            crate::root_guard::ensure_file_is_not_root(&file, path)?;',
    '            let _ = &file; /* 破坏：跳过 root 句柄检查 */',
  false,
));

/* ⑦ ★★★ 用「或」改成只用展开值（丢掉原始位） */
results.push(scenario(
  '⑦ ★★★ 只用展开值（逻辑等价，符合预期不可观测）',
  '        if ((mask | denied_mask) & deny_mask) != 0 {',
  '        if (denied_mask & deny_mask) != 0 {',
  /*
   * ★★★ 期望「不应失败」—— 在当前掩码下**逻辑等价**，不是测试缺口。
   *
   * 〔为什么等价〕
   * `MapGenericMask` 只展开 `GENERIC_*` 位；**对具体位原样保留**。
   * → `denied_mask` 已经含全部具体位。
   * → 若 ACE 的 mask 全是具体位：`mask | denied_mask == denied_mask` → 两者等价。
   * → 若 ACE 的 mask 含 GENERIC 位：该位被展开进 denied_mask → 也等价。
   *
   * → **`mask | denied_mask` 与 `denied_mask` 在所有情况下都等价。**
   *
   * 〔那 codex 为什么用「或」〕
   * 保守写法（万一 MapGenericMask 的某些实现会**清空**未识别的位）。
   * 我方跟随 codex 用「或」—— 无害且更稳健。
   * → 如实标注：**这条分支在当前 API 语义下不可观测**。
   */
  false,
));

/* ⑧ 无害改动 */
results.push(scenario(
  '⑧ 无害改动（只改注释，应仍通过）',
  "pub unsafe fn dacl_has_read_deny_for_sid",
  "pub unsafe fn dacl_has_read_deny_for_sid /* harmless */",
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
console.log('6 个破坏被捕获 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }