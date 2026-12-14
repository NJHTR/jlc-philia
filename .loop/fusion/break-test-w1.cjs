const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：W1 WFP 网络限制
//
// 核心安全属性：
//   ① ★★★ DenyAll 必须 2 条 filter（v4 + v6，否则 IPv6 逃逸）
//   ② ★★★ 每个 filter 必须有 User 条件（否则封整机）
//   ③ ★★★ 中途失败必须 abort（不能部分生效）
//   ④ ★★ 成功才报 Wfp，失败必须报 None（不谎报）
//   ⑤ ★★ AllowAll 不开事务不装 filter
//   ⑥ ★ 空账号必须被拒
//   ⑦ ★ 卸载超时 < 安装超时

const SRC = 'sandbox/src/wfp.rs';
const BACKUP = '.loop/fusion/.bt-backup-wfp';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复\n');
}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(origRaw, 'utf8');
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
  const r = spawnSync('cargo', ['test', '--lib', 'wfp'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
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

console.log('=== 破坏验证：W1 WFP ===\n');

{
  const t0 = Date.now();
  spawnSync('cargo', ['build', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000,
  });
  console.log(`[预热] 编译耗时 ${Date.now() - t0} ms\n`);
}

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

// ① DenyAll 只返回 v4（IPv6 逃逸）
results.push(scenario(
  '① ★★★ DenyAll 只返回 v4（IPv6 逃逸）',
  /*
   * item103: FilterSpec 新增了 `key` 字段 -> 旧锚点（6 行）找不到。
   * 〔★★★★ 源码 :279-286 是 8 行（含 `key: BLOCK_ALL_V6_KEY,`）。〕
   */
  `            FilterSpec {
                name: "jlc_wfp_block_all_v6".to_string(),
                description: "JLC: block all outbound IPv6 for sandbox account"
                    .to_string(),
                layer: FilterLayer::AleAuthConnectV6,
                conditions: vec![ConditionSpec::User],
                key: BLOCK_ALL_V6_KEY,
            },`,
  '',  /* 破坏：删掉 v6 filter -> IPv6 逃逸 */
  true,
));

// ② filter 没有 User 条件（封整机）
results.push(scenario(
  '② ★★★ filter 没有 User 条件（会封整机）',
  '                conditions: vec![ConditionSpec::User],',
  '                conditions: vec![],',
  true,
));

// ③ 中途失败不 abort（部分生效）
results.push(scenario(
  '③ ★★★ 中途失败不 abort（部分生效）',
  '                backend.abort();',
  '                /* 破坏：不 abort */',
  true,
));

// ④ 失败也报 Wfp（谎报已强制）
results.push(scenario(
  '④ ★★★ 装失败也报 Wfp（谎报已强制）',
  `    if outcome.is_ok() && outcome.installed > 0 {
        NetworkEnforcement::Wfp
    } else {
        NetworkEnforcement::None
    }`,
  `    NetworkEnforcement::Wfp`,
  true,
));

// ⑤ AllowAll 也开事务
results.push(scenario(
  '⑤ ★★ AllowAll 也开事务（多余操作）',
  `        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: None,
        };`,
  `        let _ = backend.begin();
        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: None,
        };`,
  true,
));

// ⑥ 空账号不拦截
results.push(scenario(
  '⑥ ★ 空账号不拦截',
  `    if account.is_empty() {
        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: Some("账号不能为空（filter 条件需要用户 SD）".to_string()),
        };
    }`,
  `    /* 破坏：不拦截空账号 */`,
  true,
));

// ⑦ 卸载超时 >= 安装超时（卸载会卡住）
results.push(scenario(
  '⑦ ★ 卸载超时改成相等（卸载不再快速）',
  'pub const UNINSTALL_TXN_TIMEOUT_MS: u32 = 1_000;',
  'pub const UNINSTALL_TXN_TIMEOUT_MS: u32 = INSTALL_TXN_TIMEOUT_MS;',
  true,
));

// ⑧ 成功路径也 abort
results.push(scenario(
  '⑧ ★ 成功后仍 abort（事务白做）',
  `    if let Err(e) = backend.commit() {`,
  `    backend.abort();
    if let Err(e) = backend.commit() {`,
  true,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  '//! W1：',
  '//! W1（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('8 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
