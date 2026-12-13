const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I5 隐藏账号与 profile
//
// 核心安全属性：
//   ① ★★★★★ 运行时断言：当前用户 ≠ 预期时**拒绝**隐藏 profile
//      （防把真实用户的 home 变成 HIDDEN|SYSTEM）
//   ② ★★★ 卸载必须报错（不能 best-effort）
//   ③ ★★ 安装隐藏是 best-effort（失败不阻断）
//   ④ ★ 只有「存在且为 0」才算隐藏（不存在 = 显示）
//   ⑤ ★ 已隐藏时不重写（幂等）
//   ⑥ ★ 保留原有属性位（不能清掉 DIRECTORY）
//   ⑦ ★ profile 不存在 → Skipped（不是错误）
//   ⑧ ★ restore 也要过运行时断言（对称保护）

const SRC = 'sandbox/src/hide_users.rs';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8');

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

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'hide_users'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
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
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：I5 隐藏账号与 profile ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① ★★★★★ 去掉运行时断言（最关键的破坏）
results.push(scenario(
  '① ★ 去掉运行时断言（会隐藏真实用户 home）',
  (t) => t.replace(
    `    if !current_user.eq_ignore_ascii_case(expected_user) {
        return ProfileHideOutcome::Refused {
            reason: format!(
                "当前用户是 {current_user}，不是预期沙箱账号 {expected_user} —— \\
                 拒绝隐藏 profile（否则会隐藏真实用户的 home 目录）"
            ),
        };
    }`,
    `    /* 破坏：去掉运行时断言 */
    let _ = &current_user; let _ = expected_user;`,
  ),
  true,
));

// ② ★★★ 卸载改成 best-effort（不报错）
results.push(scenario(
  '② ★ 卸载改成 best-effort（吞掉失败）',
  (t) => t.replace(
    `                match backend.delete_userlist_value(name) {
                    Ok(()) => out.deleted.push((*name).to_string()),
                    Err(e) => failures.push(format!("撤销隐藏 {name} 失败: {e}")),
                }`,
    `                match backend.delete_userlist_value(name) {
                    Ok(()) => out.deleted.push((*name).to_string()),
                    Err(_) => { /* 破坏：静默忽略 */ }
                }`,
  ),
  true,
));

// ③ ★★ 安装隐藏改成阻断（失败即返回 Err）
results.push(scenario(
  '③ ★ 安装隐藏失败时阻断（应为 best-effort）',
  (t) => t.replace(
    `                match backend.write_userlist_value(name, HIDDEN_VALUE) {
                    Ok(()) => out.written.push(name.clone()),
                    Err(e) => out
                        .failures
                        .push(format!("隐藏 {name} 失败: {e}（不阻断安装）")),
                }`,
    `                match backend.write_userlist_value(name, HIDDEN_VALUE) {
                    Ok(()) => out.written.push(name.clone()),
                    Err(e) => panic!("破坏：隐藏失败即阻断: {e}"),
                }`,
  ),
  true,
));

// ④ ★ 把「不存在」也当隐藏
results.push(scenario(
  '④ ★ 把「值不存在」当成隐藏（应显示）',
  (t) => t.replace(
    `            None => Self::Absent,`,
    `            None => Self::Hidden,`,
  ),
  true,
));

// ⑤ ★ 已隐藏时仍重写（破坏幂等）
results.push(scenario(
  '⑤ ★ 已隐藏时仍重写（破坏幂等）',
  (t) => t.replace(
    `                if entry.is_hidden() {
                    out.already_hidden.push(name.clone());
                    continue;
                }`,
    `                if entry.is_hidden() {
                    out.already_hidden.push(name.clone());
                    /* 破坏：不 continue，继续重写 */
                }`,
  ),
  true,
));

// ⑥ ★ 不保留原有属性位（直接覆盖）
results.push(scenario(
  '⑥ ★ 覆盖属性位（清掉 DIRECTORY）',
  (t) => t.replace(
    '    let new_attrs = attrs | PROFILE_HIDDEN_ATTRS;',
    '    let new_attrs = PROFILE_HIDDEN_ATTRS;',
  ),
  true,
));

// ⑦ ★ profile 不存在时报错（应为 Skipped）
results.push(scenario(
  '⑦ ★ profile 不存在时报 Failed（应为 Skipped）',
  (t) => t.replace(
    `            return ProfileHideOutcome::Skipped {
                reason: format!("profile 不存在或读不到（首次登录后才有）: {e}"),
            };`,
    `            return ProfileHideOutcome::Failed {
                reason: format!("profile 不存在: {e}"),
            };`,
  ),
  true,
));

// ⑧ ★ restore 去掉运行时断言
results.push(scenario(
  '⑧ ★ restore 去掉运行时断言',
  (t) => t.replace(
    `    if !current_user.eq_ignore_ascii_case(expected_user) {
        return Err(format!(
            "当前用户是 {current_user}，不是预期沙箱账号 {expected_user} —— 拒绝改 profile 属性"
        ));
    }`,
    `    /* 破坏：restore 不做断言 */
    let _ = (&current_user, expected_user);`,
  ),
  true,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! I5：', '//! I5（注释改了）：'),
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
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
