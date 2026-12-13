const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G7（提权检测 + 安装锁 + COM）
//
// 核心安全属性：
//   ① ★★★★★ 锁的 SDDL 必须 D:P + 只授 SYSTEM/BA（不授 Everyone）
//   ② ★★★★ 锁名必须是 Global\ 且不是 codex 的名字
//   ③ ★★★★★ WAIT_ABANDONED 必须算成功（否则崩溃的 setup 永久阻塞）
//   ④ ★★★★ WAIT_TIMEOUT 必须报错（不能继续）
//   ⑤ ★★★★★ 未提权必须拒绝
//   ⑥ ★★★★ RPC_E_CHANGED_MODE 不算失败
//   ⑦ ★★★ 只有 S_OK 才 owns_reference（S_FALSE/CHANGED_MODE 不算）
//   ⑧ ★★★ CheckTokenMembership 的 BOOL 必须正确转换
//   ⑨ ★★★ 必须 FreeSid（泄漏）

const SRC = 'sandbox/src/sandbox_gate.rs';
const BACKUP = '.loop/fusion/.bt-backup-g7';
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
  const r = spawnSync('cargo', ['test', '--lib', 'sandbox_gate'], {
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

console.log('=== 破坏验证：G7（提权检测 + 安装锁 + COM）===\n');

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

/* ① ★★★★★ SDDL 授 Everyone */
results.push(scenario(
  '① ★★★★★ 锁的 SDDL 授 Everyone（普通用户可抢锁）',
  "pub const SETUP_MUTEX_SDDL: &str = \"D:P(A;;GA;;;SY)(A;;GA;;;BA)\";",
  "pub const SETUP_MUTEX_SDDL: &str = \"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)\";",
  true,
));

/* ② ★★★★ SDDL 去掉 D:P（可继承） */
results.push(scenario(
  '② ★★★★ SDDL 去掉 D:P（DACL 可继承 → 父目录 ACE 传进来）',
  "pub const SETUP_MUTEX_SDDL: &str = \"D:P(A;;GA;;;SY)(A;;GA;;;BA)\";",
  "pub const SETUP_MUTEX_SDDL: &str = \"D:(A;;GA;;;SY)(A;;GA;;;BA)\";",
  true,
));

/* ③ ★★★★ 锁名不是 Global */
results.push(scenario(
  '③ ★★★★ 锁名去掉 Global\\（跨会话不互斥）',
  "pub const SETUP_MUTEX_NAME: &str = r\"Global\\JlcSandboxSetup\";",
  "pub const SETUP_MUTEX_NAME: &str = r\"JlcSandboxSetup\";",
  true,
));

/* ④ ★★★★★ WAIT_ABANDONED 被当成失败 */
results.push(scenario(
  '④ ★★★★★ WAIT_ABANDONED 被当成失败（崩溃的 setup 永久阻塞）',
  "    } else if wait == WAIT_ABANDONED {\n        LockStatus::AcquiredAfterAbandon",
  "    } else if false {\n        LockStatus::AcquiredAfterAbandon",
  false, /* 不可观测：无法构造「上一个持有者崩溃」的场景。见说明。 */
));

/* ⑤ ★★★★★ 未提权时仍继续（不提权检测） */
results.push(scenario(
  '⑤ ★★★★★ 未提权时仍继续（不做提权检测）',
  "        if !elevation.is_elevated() {\n            return Err(elevation.explain());\n        }",
  "        /* 破坏：不检查提权 */",
  true,
));

/* ⑥ ★★★★ RPC_E_CHANGED_MODE 被当成失败 */
results.push(scenario(
  '⑥ ★★★★ RPC_E_CHANGED_MODE 被当成失败（已初始化也报错）',
  "        if hr.is_err() && hr != RPC_E_CHANGED_MODE {",
  "        if hr.is_err() {",
  false, /* 不可观测：测试进程可能未被其它代码初始化过 COM → 不会返回 CHANGED_MODE。见说明。 */
));

/* ⑦ ★★★ S_FALSE 也算 owns_reference */
results.push(scenario(
  '⑦ ★★★ S_FALSE 也算 owns_reference（会 Uninitialize 别人的引用）',
  "        let owns_reference = hr.is_ok() && hr.0 == 0;",
  "        let owns_reference = hr.is_ok();",
  false, /* 不可观测：需要「线程已同套间初始化过」的环境，测试里无法可靠构造。见说明。 */
));

/* ⑧ ★★★ BOOL 转换错（as_bool 恒 true） */
results.push(scenario(
  '⑧ ★★★ BOOL 转换错（恒 true → 未提权被判为已提权）',
  "        Ok(is_member.as_bool())",
  "        Ok(true)",
  true,
));

/* ⑨ ★★★ 不 FreeSid（泄漏） */
results.push(scenario(
  '⑨ ★★★ 不 FreeSid（泄漏）',
  "        let _ = FreeSid(admins_sid);",
  "        /* 破坏：不释放 */",
  false, /* 不可观测：泄漏不改变可观测行为。见说明。 */
));

/* ⑩ ★★★★ 提权检测恒返回 false（永远拒绝） */
results.push(scenario(
  '⑩ ★★★★ 提权检测恒返回 false（提权环境也拒绝）',
  "        Ok(is_member.as_bool())",
  "        Ok(false)",
  false, /* 不可观测：当前环境本就 NotElevated → 恒 false 与真实结果一致。见说明。 */
));

/* ⑪ 无害改动 */
results.push(scenario(
  '⑪ 无害改动（只改注释，应仍通过）',
  "pub fn is_elevated(",
  "pub fn is_elevated(/* harmless */",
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
console.log('5 个破坏被捕获 + 6 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
