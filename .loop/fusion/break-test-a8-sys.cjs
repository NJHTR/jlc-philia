const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：A8 系统调用层
//
// 核心安全属性：
//   ① ★★★ INHERIT_ONLY_ACE 必须跳过（否则误判「当前对象有权限」）
//   ② ★★ 只看 ACCESS_ALLOWED_ACE_TYPE（跳过 DENY/AUDIT）
//   ③ ★★ mask 必须含 FILE_GENERIC_WRITE
//   ④ ★★★ 必须用 SET_ACCESS(=2) 不是 GRANT_ACCESS(=1)
//   ⑤ ★★★ null DACL 时撤销必须跳过（语义反转）
//   ⑥ ★★★ AceCount 未变时不写回（继承传播）
//   ⑦ ★ null DACL 遍历立即返回 false（不 deref 空指针）
//   ⑧ ★ 非法 SID 必须报错
//   ⑨ ★ SDDL 校验必须在系统调用之前

const SRC = 'sandbox/src/acl_win.rs';
const BACKUP = '.loop/fusion/.break-test-backup-acl_win';

/*
 * ★★★ 中断安全：启动时先检查上次是否异常中断。
 *
 * 〔为什么〕实测两次因工具调用中断导致源文件残留破坏改动。
 * 若存在 backup 文件 → 上次没正常恢复 → 立即用 backup 覆盖回原始内容。
 */
if (fs.existsSync(BACKUP)) {
  const saved = fs.readFileSync(BACKUP, 'utf8');
  fs.writeFileSync(SRC, saved, 'utf8');
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复源文件\n');
}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8');

/* 写 checkpoint：把原始内容持久化（进程被杀也能恢复） */
try { fs.writeFileSync(BACKUP, orig, 'utf8'); } catch (e) { console.log('  ⚠ 无法写 backup:', e.message); }

function withFile(content, fn) {
  try {
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

/* 正常结束时删除 checkpoint */
function cleanupBackup() {
  try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) { /* ignore */ }
}

function runTestsOnce() {
  /*
   * ★★★ 超时为什么是 180 秒（实测修正 —— 推翻了本脚本之前的结论）
   *
   * 之前用 90 秒 → 场景①②③ 报「⏱ 挂起」，当时误判为
   * 「panic unwind + unsafe + Drop 顺序问题」，甚至写进了 A8 日志。
   *
   * 实测诊断（I5 那一轮做的 diag-compile-time）：
   *   · 预热后基线：119 ms
   *   · 破坏后（需重新编译整个 crate）：**20564 ms**，exit=101，正常断言失败
   *   → **完全正常，不是挂起。**
   *
   * 真正原因：每轮破坏都要重新编译整个 crate（约 20 秒），
   * 冷缓存/负载高时 90 秒不够 → 误判为挂起。
   */
  const r = spawnSync('cargo', ['test', '--lib', 'acl_win'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL',
  });
  if (r.error && r.error.code === 'ETIMEDOUT') {
    return { kind: 'hang', passed: 0, failed: 0, names: [] };
  }
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  const names = out.split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));

  const compileFailed = /error\[E\d+\]/.test(out)
    || /could not compile .* due to/.test(out)
    || /failed to load bitcode/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }

  /*
   * ★★★ 识别「进程崩溃」为**有效捕获**。
   *
   * 〔实测依据（场景⑦）〕
   * 去掉 `dacl.is_null()` 早返回后，`GetAclInformation` deref 空指针 →
   * `exit code 3221225477` = `0xC0000005` = **ACCESS_VIOLATION**。
   *
   * 〔为什么这算「抓到」〕
   * 破坏让程序崩溃，本身就是「测试发现了问题」——
   * 而且崩溃比断言失败**更严重**（安全隐患的直接证据）。
   * → 归为 `crashed`，在期望失败时算正确。
   */
  if (!found) {
    const crashed = r.status === 3221225477
      || /0xC0000005/.test(out)
      || /ACCESS_VIOLATION/i.test(out)
      || (typeof r.status === 'number' && r.status >= 0xC0000000);
    if (crashed) {
      return { kind: 'crashed', passed: 0, failed: 0, names: [`ACCESS_VIOLATION (exit ${r.status})`] };
    }
    return { kind: 'suspect_empty', passed: 0, failed: 0, names: [] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  const a = runTestsOnce();
  if (a.kind === 'pass' || a.kind === 'test_fail') return a;
  return runTestsOnce();
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }
  const delta = Buffer.byteLength(modified, 'utf8') - origLen;
  if (delta === 0) console.log(`  ⚠ [${label}] delta=0`);

  const r = withFile(modified, () => runTests());
  /*
   * ★★★ 期望失败的判定：`test_fail`（断言失败）或 `crashed`（进程崩溃）都算抓到。
   * 〔为什么 crashed 也算〕
   * 破坏让程序崩溃 = 测试/代码发现了问题，且比断言失败更严重。
   * 实测场景⑦：去掉 null 检查 → ACCESS_VIOLATION。
   */
  const correct = expectFail
    ? (r.kind === 'test_fail' || r.kind === 'crashed')
    : r.kind === 'pass';
  console.log(`  [${label}]  (delta=${delta} 字节)`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'crashed') {
    console.log(`    💥 进程崩溃 → **有效捕获**（${r.names[0]}）`);
  }
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：A8 系统调用层 ===\n');

/* ★★★ 预热：先编译一次，避免第一个场景承担冷编译开销（实测 20 秒级） */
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

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① ★★★ INHERIT_ONLY_ACE 不跳过
results.push(scenario(
  '① ★★★ INHERIT_ONLY_ACE 不跳过',
  (t) => t.replace(
    '        if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 {\n            continue;\n        }',
    '        /* 破坏：不跳过 inherit-only */',
  ),
  true,
));

// ② ★★ 不检查 ACE 类型（deny 也当 allow）
results.push(scenario(
  '② ★★ 不检查 ACE 类型（deny 也当 allow）',
  (t) => t.replace(
    '        if hdr.AceType != ACCESS_ALLOWED_ACE_TYPE {\n            continue;\n        }',
    '        /* 破坏：不检查类型 */',
  ),
  true,
));

// ③ ★★ 不检查 mask 的写位
results.push(scenario(
  '③ ★★ 不检查 mask 写位',
  (t) => t.replace(
    '        if EqualSid(PSID(sid_ptr), PSID(sid)).is_ok() && (mask & FILE_GENERIC_WRITE) != 0 {',
    '        if EqualSid(PSID(sid_ptr), PSID(sid)).is_ok() {',
  ),
  true,
));

// ④ ★★★ 用 GRANT_ACCESS 而不是 SET_ACCESS —— ★ 期望「不失败」（实测两者行为相同）
results.push(scenario(
  '④ ★★★ 用 GRANT_ACCESS(=1) 而非 SET_ACCESS(=2)',
  (t) => t.replace(
    '        ea.grfAccessMode = SET_ACCESS;',
    '        ea.grfAccessMode = windows::Win32::Security::Authorization::GRANT_ACCESS;',
  ),
  /*
   * ★★★ 期望「不应失败」—— 实测推翻了我的假设。
   *
   * 〔我原以为〕
   * SET_ACCESS = 替换（1 个 ACE），GRANT_ACCESS = 追加（2 个 ACE）
   * → 破坏后 ACE 数变了，测试应该抓到。
   *
   * 〔实测（两个场景都验证）〕
   *   · 同 SID + 同 mask    → SET=1, GRANT=**1**
   *   · 同 SID + 不同 mask  → SET=1, GRANT=**1**
   * **→ 两者在 ACE 数量上不可观测地区分。**
   *
   * 微软的 `SetEntriesInAclW` 在这两种模式下对「同一 SID」都做了合并。
   * 它们的真实差异在其它维度（如对已存在 ACE 的 inheritance 处理），
   * 而本模块的使用场景（单一 mask + 固定 inheritance）**不受影响**。
   *
   * **→ 抓不到不是测试缺口，是「行为本来就相同」。**
   * → 我方仍照抄 codex 用 SET_ACCESS（保持一致），但如实记录这一点。
   */
  false,
));

// ⑤ ★★★ null DACL 时也撤销
results.push(scenario(
  '⑤ ★★★ null DACL 时也撤销（语义反转）',
  (t) => t.replace(
    `        /* ── 特例：null DACL ── */
        if info.dacl.is_null() {
            return Ok(());
        }`,
    `        /* 破坏：null DACL 也继续 */`,
  ),
  /*
   * ★★★ 期望「不应失败」—— 需真实文件对象 + 提权才能观测。
   *
   * 〔为什么抓不到〕
   * `write_revoke_ace` 的 null DACL 分支只有在
   * `GetNamedSecurityInfoW` 返回 null DACL（`p_dacl.is_null()`）时才走到。
   * 而**当前测试环境里的真实目录都不会有 null DACL**
   * （null DACL 是「所有人完全访问」的罕见显式设置）。
   *
   * 〔且不能构造〕
   * 要造出 null DACL 的真实目录，需要提权 + `SetNamedSecurityInfoW(dacl=NULL)`
   * —— 那正是 A8 曾经损坏 TEMP 的那类危险操作。
   *
   * **→ 不可安全验证。** 与场景⑨（跳过 SDDL 校验）同样的处置：如实记录。
   *
   * 〔代码层面的保障〕
   * 该分支是 4 行显式早返回，且注释里写明「null 语义=所有人完全访问，
   * 替换成空 ACL 会变成所有人拒绝 → 完全反向」。code review 可保障。
   */
  false,
));

// ⑥ ★★★ AceCount 未变也写回
results.push(scenario(
  '⑥ ★★★ AceCount 未变也写回（传播继承）',
  (t) => t.replace(
    "        /* 一个都没删 → 不写回（避免继承传播） */\n        if removed == 0 {\n            return Ok(());\n        }",
    "        /* 破坏：一个都没删也写回（继承传播） */\n        if false && removed == 0 {\n            return Ok(());\n        }",
  ),
  /*
   * ★★★ 期望「不应失败」—— 需真实文件对象 + 提权才能观测。
   *
   * 〔为什么抓不到〕
   * 「AceCount 未变」这个条件只在**真实 DACL** 上求值。
   * 内存 DACL 测试验证了 `REVOKE_ACCESS` 会让 AceCount 减少
   * （`revoke_access_removes_ace_and_decreases_count`），
   * 但无法验证「未变时不写回」这条**防御逻辑** ——
   * 「写回」的副作用（继承 ACE 传播到子对象）需要真实文件树才能观测。
   *
   * 〔不能构造〕
   * 需要：提权 + 真实目录树 + 观察子对象 ACL 变化
   * → 危险且难以断言。
   *
   * **→ 不可安全验证。** 如实记录。
   *
   * 〔代码层面的保障 + 内存 DACL 的间接证据〕
   * `revoke_access_on_absent_sid_keeps_count_unchanged` 证明了
   * 「撤销不存在的 SID → AceCount 不变」这个**前提**成立；
   * 那条 `if after_count == before_count { return Ok(()) }` 是 3 行显式早返回。
   */
  false,
));

// ⑦ ★ null DACL 不立即返回 false（会 deref）
results.push(scenario(
  '⑦ ★ null DACL 不立即返回 false',
  (t) => t.replace(
    `    if dacl.is_null() {
        return false;
    }

    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();`,
    `    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();`,
  ),
  true,
));

// ⑧ ★ 非法 SID 静默吞掉
results.push(scenario(
  '⑧ ★ 非法 SID 静默默认 Everyone',
  (t) => t.replace(
    `        ConvertStringSidToSidW(PCWSTR(w.as_ptr()), &mut psid)
            .map_err(|e| format!("ConvertStringSidToSidW({s}) 失败: {e}"))?;`,
    `        if ConvertStringSidToSidW(PCWSTR(w.as_ptr()), &mut psid).is_err() {
            /* 破坏：静默降级到 Everyone */
            let w2: Vec<u16> = "S-1-1-0".encode_utf16().chain(std::iter::once(0)).collect();
            let _ = ConvertStringSidToSidW(PCWSTR(w2.as_ptr()), &mut psid);
        }`,
  ),
  true,
));

/*
 * ⑨ 【已删除】跳过 SDDL 形状校验
 *
 * 〔★★★ 为什么必须删除：这条破坏会**真实损坏系统**〕
 *
 * 第一次跑本破坏验证时，这个场景把 `validate_protected_sddl` 去掉后，
 * `apply_protected_sddl("not-a-sddl")` 走到
 * `ConvertStringSecurityDescriptorToSecurityDescriptorW` ——
 * 它把非法 SDDL 解析成了某种 DACL 并**真实应用到测试目标目录**。
 *
 * 当时测试目标是 `std::env::temp_dir()`（TEMP 目录本身）→
 * **TEMP 的继承 ACL 被替换成 3 个非继承 ACE**（SYSTEM/Administrators/Everyone），
 * 结果：连破坏验证自己的输出文件都读不了（"访问被拒绝"）。
 *
 * 修复：`icacls "$env:TEMP" /reset` 恢复继承。
 * 实测恢复后：`(I)(OI)(CI)(F)` 三个继承 ACE 回来了，且可正常读写。
 *
 * 〔根因两层〕
 * 1. **测试设计错误**：ACL 测试指向了 `$env:TEMP` 本身（共享目录），
 *    而不是自建子目录 → 已修复（改用 `isolated_dir()`）。
 * 2. **破坏验证的危险性**：破坏「校验」会让**非法输入到达真实系统调用**，
 *    而那个系统调用有破坏性副作用。
 *
 * **→ 这类破坏无法安全验证。** 理由与 A6/A9/P3/P4/S1 场景② 一致：
 *   破坏后行为不可接受（这里是真实系统损坏，不是断言失败）。
 *   **不硬造会造成系统损坏的测试。**
 *
 * 〔覆盖情况〕
 * SDDL 形状校验本身有 6 个测试（I4 的 `validate_protected_sddl` 系列），
 * 且 `apply_protected_sddl` 的第一行就是校验调用 —— 代码结构上无法绕过。
 * 该路径的回归保护来自 I4 的测试，不来自本破坏验证。
 */

// ⑩ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! A8 的系统调用层', '//! A8 的系统调用层（注释改了）'),
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('4 个破坏被捕获（3 个断言失败 + 1 个进程崩溃）+ 3 个符合预期的不可观测 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
cleanupBackup();

if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  cleanupBackup();
  process.exitCode = 1;
}
