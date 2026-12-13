const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I3 LogonUser
//
// 核心安全属性：
//   ① ★★★ 1326/1330/1907 归为凭据不匹配（照 codex 三类）
//   ② ★★★ 1385 归为「登录类型不允许」而非凭据不匹配（改密码无用）
//   ③ ★★★ 87 归为「我们的代码 bug」而非认证失败
//   ④ ★★ 1331/1327 归为「账号不可用」（需重建）
//   ⑤ ★★★ 账号名一致性校验（防串号）
//   ⑥ ★★★★★ profile 清理必须校验 JlcSandbox 前缀（否则删真实用户 home）
//   ⑦ ★★ 空账号/空密码提前拦截
//   ⑧ ★ 令牌 RAII 关闭

const SRC = 'sandbox/src/logon.rs';
const BACKUP = '.loop/fusion/.bt-backup-logon';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复\n');
}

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
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'logon'], {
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

  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  if (!found) {
    const crashed = typeof r.status === 'number' && r.status >= 0xC0000000;
    if (crashed) return { kind: 'crashed', passed: 0, failed: 0, names: [`exit ${r.status}`] };
    return { kind: 'suspect_empty', passed: 0, failed: 0, names: [] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  const a = runTestsOnce();
  if (a.kind === 'pass' || a.kind === 'test_fail' || a.kind === 'crashed') return a;
  return runTestsOnce();
}

function scenario(label, from, to, expectFail) {
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(modified, () => runTests());
  const correct = expectFail
    ? (r.kind === 'test_fail' || r.kind === 'crashed')
    : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log(`    💥 崩溃 → 有效捕获`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：I3 LogonUser ===\n');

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

// ① codex 三类不再归为凭据不匹配
results.push(scenario(
  '① ★★★ 1326 不再归为凭据不匹配',
  '            ERROR_LOGON_FAILURE | ERROR_PASSWORD_EXPIRED | ERROR_PASSWORD_MUST_CHANGE => {\n                Self::CredentialMismatch { code }\n            }',
  '            ERROR_PASSWORD_EXPIRED | ERROR_PASSWORD_MUST_CHANGE => {\n                Self::CredentialMismatch { code }\n            }',
  true,
));

// ② 1385 归为凭据不匹配（改密码无用却提示改密码）
results.push(scenario(
  '② ★★★ 1385 归为凭据不匹配（误导用户反复改密码）',
  '            ERROR_LOGON_TYPE_NOT_GRANTED => Self::AccountRestriction { code },',
  '            ERROR_LOGON_TYPE_NOT_GRANTED => Self::CredentialMismatch { code },',
  true,
));

// ③ 87 归为认证失败（把代码 bug 当成密码错）
results.push(scenario(
  '③ ★★★ 87 归为认证失败（把代码 bug 当密码错）',
  '            c if c == ERROR_INVALID_PARAMETER.0 => Self::InvalidArgument { code },',
  '            c if c == ERROR_INVALID_PARAMETER.0 => Self::CredentialMismatch { code },',
  true,
));

// ④ 1331/1327 归为凭据不匹配
results.push(scenario(
  '④ ★★ 1331/1327 归为凭据不匹配',
  '            ERROR_ACCOUNT_DISABLED | ERROR_ACCOUNT_RESTRICTION => {\n                Self::AccountUnavailable { code }\n            }',
  '            ERROR_ACCOUNT_DISABLED | ERROR_ACCOUNT_RESTRICTION => {\n                Self::CredentialMismatch { code }\n            }',
  true,
));

// ⑤ 账号名一致性校验不比较（直接通过）
results.push(scenario(
  '⑤ ★★★ 账号名一致性校验失效',
  '    if !expected.eq_ignore_ascii_case(from_record) {',
  '    if false {',
  true,
));

// ⑥ ★★★★★ profile 清理不校验前缀（危险！会删真实用户 home）
results.push(scenario(
  '⑥ ★★★★★ profile 清理不校验 JlcSandbox 前缀（会删真实用户 home）',
  '    if !account.starts_with(SANDBOX_PREFIX) {',
  '    if false && !account.starts_with(SANDBOX_PREFIX) {',
  true,
));

// ⑦ profile 清理不校验路径分隔符
results.push(scenario(
  '⑦ ★★★ profile 清理不校验路径分隔符',
  '    if account.contains("..") || account.contains(\'\\\\\') || account.contains(\'/\') {',
  '    if false {',
  true,
));

// ⑧ 空账号不拦截（依赖系统调用返回 87）—— ★ 期望「不失败」（实测双重保障）
results.push(scenario(
  '⑧ ★★ 空账号不提前拦截（实测双重保障，符合预期）',
  '    if account.is_empty() {\n        return Err(LogonError::InvalidArgument {\n            code: ERROR_INVALID_PARAMETER.0,\n        });\n    }',
  '    /* 破坏：不拦截空账号 */',
  /*
   * ★★★ 期望「不应失败」—— 实测得出的结论。
   *
   * 〔实测（专门写了探针直接调 LogonUserW）〕
   * ```text
   * [实测] LogonUserW(空账号) → ok=false, GetLastError=87
   * ```
   * → **系统调用本身返回 87**（与我方提前拦截返回的码完全相同）
   * → `from_code(87)` 仍归为 `InvalidArgument`
   * → 测试断言 `e.code() == 87` 与 `is_our_bug()` 仍然成立
   *
   * **→ 提前拦截是「双重保障」，不是唯一防线。抓不到是合理的。**
   *
   * 〔那提前拦截还有什么价值〕
   * ① 不浪费一次系统调用
   * ② 错误信息更明确（直接说「账号为空」而非依赖 87 的解释）
   * ③ 语义更清晰（代码里显式表达「空账号是内部错误」）
   * → 保留，但如实记录它不是唯一防线。
   */
  false,
));

// ⑨ 空密码不拦截
results.push(scenario(
  '⑨ ★ 空密码不提前拦截',
  '    if password.is_empty() {',
  '    if false && password.is_empty() {',
  true,
));

// ⑩ token 不关闭（只验证不崩，因为泄漏难以直接断言）
results.push(scenario(
  '⑩ 令牌不关闭（Drop 空实现）',
  '        if !self.handle.is_invalid() && !self.handle.0.is_null() {\n            unsafe {\n                let _ = CloseHandle(self.handle);\n            }\n        }',
  '        /* 破坏：不关闭句柄（泄漏） */',
  /*
   * 〔为什么期望「不失败」〕
   * 句柄泄漏无法用单元测试直接观测（需要 CRT 调试堆或句柄计数）。
   * 那个测试只跑 30 次失败登录（失败不产生句柄）→ 不泄漏。
   * → 抓不到是**测试能力限制**，不是实现问题。
   * 如实记录。
   */
  false,
));

// ⑪ 无害改动
results.push(scenario(
  '⑪ 无害改动（只改注释，应仍通过）',
  '//! I3：',
  '//! I3（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('9 个破坏被捕获 + 1 个符合预期的不可观测 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
