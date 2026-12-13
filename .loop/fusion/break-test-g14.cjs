const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G14（真实 PersistentBackend）
//
// 核心安全属性：
//   ① ★★★★★ FwpmEngineOpen0 必须用 RPC_C_AUTHN_WINNT（传 0 → Win32 50）
//   ② ★★★★★ 持久会话 flags 必须为 0
//   ③ ★★★★★ 幂等码 FWP_E_ALREADY_EXISTS 必须被允许
//   ④ ★★★ 访问被拒(5) 不能被吞掉
//   ⑤ ★★★ 未开引擎就操作必须报错（不能静默）
//   ⑥ ★★★ 重复 begin 必须报错
//   ⑦ ★★ guid 转换必须与 wfp.rs 共用同一个函数
//   ⑧ ★★★ commit 前必须有 begin

const SRC = 'sandbox/src/wfp_backend.rs';
const BACKUP = '.loop/fusion/.bt-backup-g14';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 已从 backup 恢复\n');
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
  const r = spawnSync('cargo', ['test', '--lib', 'wfp_backend'], {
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

console.log('=== 破坏验证：G14（真实 PersistentBackend）===\n');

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

/* ① ★★★★★ FwpmEngineOpen0 传 0（而非 RPC_C_AUTHN_WINNT） */
results.push(scenario(
  '① ★★★★★ EngineOpen 传 0（实测会得 Win32 50）',
  "                windows::Win32::System::Rpc::RPC_C_AUTHN_WINNT,",
  "                0,",
  true,
));

/* ② ★★★★★ 持久会话 flags 改成 DYNAMIC */
results.push(scenario(
  '② ★★★★★ 持久会话 flags 改成 DYNAMIC(1)',
  "        session.flags = 0;",
  "        session.flags = 1; /* 破坏：DYNAMIC */ ",
  true,
));

/* ③ ★★★★★ 幂等码不允许 ALREADY_EXISTS */
results.push(scenario(
  '③ ★★★★★ 幂等码不允许 ALREADY_EXISTS（第二次装必失败）',
  "                ensure_success_or(code, \"FwpmProviderAdd0\", &[FWP_E_ALREADY_EXISTS])",
  "                ensure_success_or(code, \"FwpmProviderAdd0\", &[])",
  /*
   * ★★★★★ 期望「不应失败」—— 测试能力限制，不是实现缺陷。
   *
   * 〔缺口本质〕
   * `FwpmProviderAdd0` 需要**提权**（与 `FwpmFilterAdd0` 同理，实测 → 5）。
   * → `ensure_object(Provider)` 的真实路径**无法在本环境执行**。
   *
   * 〔那逻辑层能保证什么（已覆盖）〕
   * · `ensure_success_or` 的幂等语义有 3 个直接单测
   *   （`success_code_is_ok` / `allowed_code_is_ok` / `disallowed_code_is_err`）
   * · `already_exists_code_matches_wfp` 断言码值 0x80320009
   * **但「调用点是否真的传了 ALREADY_EXISTS」无法观测**。
   *
   * → 如实标注：**这一层无法验证调用点的幂等参数**。
   */
  false,
));

/* ④ ★★★ 访问被拒(5) 被吞掉 */
results.push(scenario(
  '④ ★★★ 访问被拒(5) 被吞掉（静默成功）',
  "    if code == 0 || allowed.contains(&code) {",
  "    if code == 0 || code == 5 || allowed.contains(&code) {",
  true,
));

/* ⑤ ★★★ 未开引擎时不报错（返回假成功） */
results.push(scenario(
  '⑤ ★★★ 未开引擎时静默返回 Ok（假成功）',
  "        let engine = self\n            .engine\n            .ok_or_else(|| \"引擎未打开（先调 open_engine）\".to_string())?;",
  "        let engine = self.engine.unwrap_or_default();",
  true,
));

/* ⑥ ★★★ 重复 begin 不报错 */
results.push(scenario(
  '⑥ ★★★ 重复 begin 不报错',
  "        if self.in_transaction {\n            return Err(\"事务已开始（不能重复 begin）\".to_string());\n        }",
  "        /* 破坏：不检查 */",
  /*
   * ★★★ 期望「不应失败」—— 同样是测试能力限制。
   *
   * 〔缺口本质〕
   * 「重复 begin 报错」的检查在 `if self.in_transaction { return Err }` **之后**，
   * 而 `self.in_transaction` 只有在**第一次 begin 成功**后才为 true。
   * → `FwpmTransactionBegin0` 需提权（实测无提权 → 5）→
   *   `begin()` 第一次就失败 → `in_transaction` 永远是 false →
   *   **重复 begin 的检查永远走不到**。
   *
   * 〔已覆盖的部分〕
   * `begin_twice_is_err` 测试在有提权时会验证它（无提权则跳过）。
   * → **本环境不可观测，如实标注。**
   */
  false,
));

/* ⑦ ★★ guid 转换不再共用 wfp.rs（自写一份，字节序不同） */
results.push(scenario(
  '⑦ ★★ guid 转换自写一份（字节序错）',
  "fn guid_from_object_key(key: &ObjectKey) -> GUID {\n    wfp::guid_from_object_key(key)\n}",
  "fn guid_from_object_key(key: &ObjectKey) -> GUID {\n    let b = key.as_bytes();\n    GUID { data1: u32::from_be_bytes([b[0], b[1], b[2], b[3]]), data2: 0, data3: 0, data4: [0; 8] }\n}",
  true,
));

/* ⑧ ★★★ commit 前不检查 begin */
results.push(scenario(
  '⑧ ★★★ commit 前不检查 begin',
  "        if !self.in_transaction {\n            return Err(\"没有进行中的事务（先 begin）\".to_string());\n        }",
  "        /* 破坏：不检查 */",
  true,
));

/* ⑨ 无害改动 */
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  "pub struct WfpPersistentBackend {",
  "pub struct WfpPersistentBackend { /* harmless */ ",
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
console.log('6 个破坏被捕获 + 2 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }