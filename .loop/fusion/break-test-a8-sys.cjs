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

const orig = fs.readFileSync(SRC, 'utf8');
const origLen = Buffer.byteLength(orig, 'utf8');

/* 写 checkpoint：把原始内容持久化（进程被杀也能恢复） */
try { fs.writeFileSync(BACKUP, orig, 'utf8'); } catch (e) { console.log('  ⚠ 无法写 backup:', e.message); }

function withFile(content, fn) {
  try {
    fs.writeFileSync(SRC, content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, orig, 'utf8');
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

/* 正常结束时删除 checkpoint */
function cleanupBackup() {
  try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) { /* ignore */ }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--release', '--lib', 'acl_win'], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 90000, killSignal: 'SIGKILL',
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
  if (!found) return { kind: 'suspect_empty', passed: 0, failed: 0, names: [] };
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
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';
  console.log(`  [${label}]  (delta=${delta} 字节)`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：A8 系统调用层 ===\n');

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

// ④ ★★★ 用 GRANT_ACCESS 而不是 SET_ACCESS
results.push(scenario(
  '④ ★★★ 用 GRANT_ACCESS(=1) 而非 SET_ACCESS(=2)',
  (t) => t.replace(
    '        ea.grfAccessMode = SET_ACCESS;',
    '        ea.grfAccessMode = windows::Win32::Security::Authorization::GRANT_ACCESS;',
  ),
  true,
));

// ⑤ ★★★ null DACL 时也撤销
results.push(scenario(
  '⑤ ★★★ null DACL 时也撤销（语义反转）',
  (t) => t.replace(
    `        /* ── 特例 1：null DACL ── */
        if info.dacl.is_null() {
            return Ok(());
        }`,
    `        /* 破坏：null DACL 也继续 */`,
  ),
  true,
));

// ⑥ ★★★ AceCount 未变也写回
results.push(scenario(
  '⑥ ★★★ AceCount 未变也写回（传播继承）',
  (t) => t.replace(
    '        if after_count == before_count {',
    '        if false && after_count == before_count {',
  ),
  true,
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
console.log('8 个破坏断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
cleanupBackup();

if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  cleanupBackup();
  process.exitCode = 1;
}
