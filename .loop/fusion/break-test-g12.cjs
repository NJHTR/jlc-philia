const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G12/G13（真实 ACL 后端）
//
// 核心安全属性：
//   ① ★★★★★ deny 检测用完整 D1 掩码（否则漏判 DELETE/FILE_DELETE_CHILD 的 deny）
//   ② ★★★ deny 检测必须区分 ACE 类型（allow 不该被当 deny）
//   ③ ★★★ inherit-only 的 deny 不该被当成已有
//   ④ ★★ SID 必须精确匹配
//   ⑤ ★★★ 写 deny 用 DENY_ACCESS（不可观测，见说明）
//   ⑥ ★★★ 幂等（不可观测，见说明）
//   ⑦ ★★★ RevokeBackend 必须把「路径不存在」映射成 REVOKE_PATH_MISSING
//   ⑧ ★★ Read kind 必须明确报错（未实现）

const SRC = 'sandbox/src/acl_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-g12';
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

/*
 * ★★★ 获取源码的精确行区间文本（1-based，含两端）。
 *
 * 〔为什么〕手写锚点极易出错（缩进/全角字符/注释内容都要精确匹配）。
 * 用行号取文本 → 锚点永远与源码一致。
 *
 * 〔★ 行号会随代码改动漂移〕→ 只在**当前版本**有效；
 * 若 drift 导致锚点为空白，scenario 会报「锚点不匹配」。
 */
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

console.log('=== 破坏验证：G12/G13（真实 ACL 后端）===\n');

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

results.push(scenario(
  '① ★★★★★ deny 检测只用 FILE_GENERIC_WRITE（漏判 DELETE-only）',
  "    let deny_write_mask = crate::deny_ace::DenyAceKind::Write.mask();",
  "    let deny_write_mask = crate::deny_ace::FILE_GENERIC_WRITE;",
  true,
));

results.push(scenario(
  '② ★★★ deny 检测不区分 ACE 类型（allow 也当 deny）',
  "        if hdr.AceType != crate::deny_ace::ACCESS_DENIED_ACE_TYPE {",
  "        if false {",
  true,
));

results.push(scenario(
  '③ ★★★ 不跳过 inherit-only 的 deny',
  "        if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 {",
  "        if false {",
  true,
));

results.push(scenario(
  '④ ★★ SID 不精确匹配（总是匹配）',
  "        if EqualSid(PSID(sid_ptr), PSID(sid)).is_ok() && (mask & deny_write_mask) != 0 {",
  "        if (mask & deny_write_mask) != 0 {",
  true,
));

results.push(scenario(
  '⑤ ★★★ 写 deny 用 SET_ACCESS（逻辑层不可观测，符合预期）',
  "            windows::Win32::Security::Authorization::DENY_ACCESS,",
  "            windows::Win32::Security::Authorization::SET_ACCESS,",
  /*
   * ★★★ 期望「不应失败」—— 测试能力限制。
   * write_deny_ace 是真实 DACL 写入路径（需提权）→ 不可观测。
   * DENY_ACCESS = 3 常量有测试断言；g1p 的破坏场景④ 验证了改常量会被抓到。
   * 「常量是否真的被传进 EXPLICIT_ACCESS_W」无法在本环境观测。
   */
  false,
));

results.push(scenario(
  '⑥ ★★★ 幂等失效（逻辑层不可观测，符合预期）',
  sliceLines(626, 628),
  '    /* 破坏：不检查幂等 */',
  /*
   * ★★★ 期望「不应失败」—— 走真实 DACL 写入路径（需提权）。
   * 但幂等的判定函数 dacl_has_write_deny_for_sid 有 7 个真实测试。
   */
  false,
));

results.push(scenario(
  '⑦ ★★★ RevokeBackend 不映射缺失路径（U1 会误判为失败）',
  sliceLines(809, 811),
  '        /* 破坏：不检查存在性 */',
  true,
));

const readBranch = [
  "            crate::deny_ace::DenyAceKind::Read => {",
  "                /*",
  "                 * 〔★ Read 的检测〕",
  "                 * codex 有 dacl_has_read_deny_for_sid（:455）走 dacl_has_deny_mask。",
  "                 * 我方本项只实现 Write（D1）—— Read（D2）的检测如实标注未实现。",
  "                 */",
  "                return Err(",
  "                    \"★★ DenyAceKind::Read 的检测未实现（本项只做 Write/D1）\".to_string(),",
  "                );",
  "            }",
].join("\n");

results.push(scenario(
  '⑧ ★★ Read kind 静默返回 Ok(false)（应明确报错）',
  sliceLines(727, 736),
  '            crate::deny_ace::DenyAceKind::Read => return Ok(false),',
  true,
));

results.push(scenario(
  '⑨ 无害改动（函数名后加注释，应仍通过）',
  "pub unsafe fn dacl_has_write_deny_for_sid",
  "pub unsafe fn dacl_has_write_deny_for_sid /* harmless */",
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
console.log('6 个破坏被捕获 + 2 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }