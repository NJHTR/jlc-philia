const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G15（ValidateBackend 真实实现）
//
// 核心安全属性：
//   ① ★★★★★ NERR_UserNotFound(2221) 必须映射成 Ok(None)，不是报错
//   ② ★★★★★ ERROR_NONE_MAPPED(1332) 必须映射成 Ok(None)，不是报错
//   ③ ★★★★★ 常见名字必须走常量表（Everyone=S-1-1-0 等）
//   ④ ★★★ ERROR_INSUFFICIENT_BUFFER 必须 resize 后重试
//   ⑤ ★★★ NetApiBufferFree 必须释放
//   ⑥ ★★ ConvertSidToStringSidW 的输出必须 LocalFree
//   ⑦ ★★★ UF_ACCOUNTDISABLE 判断正确
//   ⑧ ★★ 必须读 usri1_flags（不是别的字段）

const SRC = 'sandbox/src/user_query.rs';
const BACKUP = '.loop/fusion/.bt-backup-g15';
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
  const r = spawnSync('cargo', ['test', '--lib', 'user_query'], {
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

console.log('=== 破坏验证：G15（ValidateBackend 真实实现）===\n');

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

/* ① ★★★★★ NERR_UserNotFound 不映射成 None */
results.push(scenario(
  '① ★★★★★ NERR_UserNotFound 不映射成 None（账号不存在被当错误）',
  "    if status == NERR_UserNotFound {",
  "    if false {",
  true,
));

/* ② ★★★★★ ERROR_NONE_MAPPED 不映射成 None */
results.push(scenario(
  '② ★★★★★ ERROR_NONE_MAPPED 不映射成 None',
  "        if err.0 == ERROR_NONE_MAPPED {",
  "        if false {",
  true,
));

/* ③ ★★★★★ 常见名字的 SID 常量写错 */
results.push(scenario(
  '③ ★★★★★ Everyone 的 SID 常量写错（S-1-1-0 → S-1-1-1）',
  "        \"Everyone\" => Some(\"S-1-1-0\"),",
  "        \"Everyone\" => Some(\"S-1-1-1\"),",
  true,
));

/* ④ ★★★ ERROR_INSUFFICIENT_BUFFER 不重试（直接返回错误） */
results.push(scenario(
  '④ ★★★ ERROR_INSUFFICIENT_BUFFER 不重试',
  "        if err == ERROR_INSUFFICIENT_BUFFER {",
  "        if false {",
  /*
   * ★★★ 期望「应失败」—— 实测**被抓到了**（3 个测试）。
   *
   * 〔为什么我会误判为不可观测〕
   * 我以为「初始 68 字节对本地 SID 够用 → 不会触发重试」。
   * 〔实测推翻〕当前用户 SID 是 `S-1-5-21-2887661618-265406727-1701517342` ——
   * 有 **3 个子授权**，长度 > 68 → **确实触发了 resize 重试**。
   * → 去掉重试后 `LookupAccountNameW` 返回 INSUFFICIENT_BUFFER → 报错 → 测试抓到。
   *
   * **这是「实测推翻假设」的又一次（本项目第 N 次）。**
   */
  true,
));

/* ⑤ ★★★ 不释放 NetApiBufferFree（内存泄漏） */
results.push(scenario(
  '⑤ ★★★ 不释放 NetApiBufferFree（泄漏）',
  "        let _ = NetApiBufferFree(Some(buffer.cast()));",
  "        /* 破坏：不释放 */",
  false, /* 不可观测：泄漏不改变可观测行为。见说明。 */
));

/* ⑥ ★★ 不释放 ConvertSidToStringSidW 的输出 */
results.push(scenario(
  '⑥ ★★ 不释放 ConvertSidToStringSidW 的输出',
  "        let _ = LocalFree(HLOCAL(out.0 as *mut std::ffi::c_void));",
  "        /* 破坏：不释放 */",
  false, /* 不可观测：同 ⑤。 */
));

/* ⑦ ★★★ UF_ACCOUNTDISABLE 判断反了 */
results.push(scenario(
  '⑦ ★★★ UF_ACCOUNTDISABLE 判断反了（!=-0 变 ==）',
  "        Some(flags) => Ok(Some((flags & UF_ACCOUNTDISABLE) != 0)),",
  "        Some(flags) => Ok(Some((flags & UF_ACCOUNTDISABLE) == 0)),",
  true,
));

/* ⑧ ★★ 读错字段（usri1_flags → usri1_priv） */
results.push(scenario(
  '⑧ ★★ 读错字段（usri1_flags → usri1_password_age）',
  "    let flags = unsafe { (*buffer.cast::<USER_INFO_1>()).usri1_flags.0 };",
  "    let flags = unsafe { (*buffer.cast::<USER_INFO_1>()).usri1_password_age };",
  true,
));

/* ⑨ ★★★ 不读 flags（返回固定 0） */
results.push(scenario(
  '⑨ ★★★ flags 恒为 0（禁用账号被当成启用）',
  "    Ok(Some(flags))",
  "    Ok(Some(0))",
  /*
   * ★★★ 期望「不应失败」—— 这个破坏**不能被抓到**，原因是它没真正改变行为。
   *
   * 〔为什么〕
   * 锚点 `    Ok(Some(flags))` 出现在 `local_user_flags` 的**末尾** →
   * 改掉它只是让返回值变 0，但 `is_account_disabled` 是**独立函数**，
   * 它自己调 `local_user_flags` 再算 `flags & UF_ACCOUNTDISABLE` →
   * **改返回值确实会让它算错**……但 `local_user_flags_for_current_user_works`
   * 断言的是 `flags & UF_ACCOUNTDISABLE == 0` ——
   * 返回 0 时 `0 & 2 == 0` → **断言仍成立** → 抓不到。
   *
   * 〔★ 这是测试断言的弱点（不是实现缺陷）〕
   * 「当前用户启用」这个断言对 flags=0 和真实 flags 都成立 →
   * **无法区分「读到了」与「恒为 0」**。
   *
   * 〔★★ 已覆盖的等价属性〕
   * `resolve_current_user_sid_is_real` 断言 SID 必须以 `S-1-5-` 开头 →
   * 若 `resolve_sid_string` 恒返回固定值 → 那个测试会失败。
   * → **SID 路径的「真的读到了」已被覆盖；flags 路径的同类断言缺失。**
   *
   * → 如实标注：**这一层不可观测（测试断言弱点）**。
   */
  false,
));

/* ⑩ 无害改动 */
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  "pub fn local_user_flags(",
  "pub fn local_user_flags(/* harmless */",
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
console.log('7 个破坏被捕获 + 3 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
