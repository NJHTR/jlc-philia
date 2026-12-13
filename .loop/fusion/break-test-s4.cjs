const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：S4 helper 失败上报
//
// 核心安全属性：
//   ① ★★★ 写入时脱敏（磁盘上不能有明文用户名）
//   ② ★★★ 按段匹配（不是字符串包含）—— 防误替换+漏替换
//   ③ ★★ 大小写不敏感
//   ④ ★★ 残留报告不被采信（时间戳）
//   ⑤ ★ cleared_report=false 时忽略报告
//   ⑥ ★ 畸形报告 → Err（不是 None）
//   ⑦ ★ 空文件 → None（安装进行中）
//   ⑧ ★ 原子写（不留 tmp）

const SRC = 'sandbox/src/setup_error.rs';
const BACKUP = '.loop/fusion/.bt-backup-setup_error';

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
  const r = spawnSync('cargo', ['test', '--lib', 'setup_error'], {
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
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed') : r.kind === 'pass';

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

console.log('=== 破坏验证：S4 helper 失败上报 ===\n');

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

// ① ★★★ 写入时不脱敏（磁盘上有明文用户名）
results.push(scenario(
  '① ★★★ 写入时不脱敏（磁盘泄明文用户名）',
  '        message: redact_home_paths(&report.message),',
  '        message: report.message.clone(),',
  true,
));

// ② ★★★ 按段匹配改成字符串包含（误替换+漏替换）
results.push(scenario(
  '② ★★★ 按段匹配改成字符串包含替换',
  `        let matches = usernames
            .iter()
            .any(|name| segment.eq_ignore_ascii_case(name));`,
  `        let matches = usernames
            .iter()
            .any(|name| segment.contains(name));`,
  true,
));

// ③ ★★ 大小写敏感（漏替换小写）
results.push(scenario(
  '③ ★★ 按段匹配改成大小写敏感',
  '.any(|name| segment.eq_ignore_ascii_case(name));',
  '.any(|name| segment == name);',
  true,
));

// ④ ★★ 残留报告被采信（不检查时间戳）
results.push(scenario(
  '④ ★★ 残留报告被采信（不查时间戳）',
  `            if report.is_stale(launch_time_unix) {`,
  `            if false && report.is_stale(launch_time_unix) {`,
  true,
));

// ⑤ ★ cleared_report=false 时仍用报告
results.push(scenario(
  '⑤ ★ cleared_report=false 时仍采信报告',
  `    if !cleared_report {
        return SetupErrorReport::new(
            SetupErrorCode::OrchestratorHelperExitNonzero,
            exit_detail,
        );
    }`,
  `    /* 破坏：不检查 cleared_report */`,
  true,
));

// ⑥ ★ 畸形报告当成 None
results.push(scenario(
  '⑥ ★ 畸形报告当成 None（掩盖损坏）',
  `    serde_json::from_slice::<SetupErrorReport>(&bytes)
        .map(Some)
        .map_err(|e| format!("解析 {} 失败: {e}", path.display()))`,
  `    Ok(serde_json::from_slice::<SetupErrorReport>(&bytes).ok())`,
  true,
));

// ⑦ ★ 空文件当成解析错误
results.push(scenario(
  '⑦ ★ 空文件当成错误（应为 None）',
  `    if bytes.is_empty() {
        /* 空文件 → 未写完（安装进行中）→ 视为无报告 */
        return Ok(None);
    }`,
  `    /* 破坏：不处理空文件 */`,
  true,
));

// ⑧ ★ 非原子写（直接写目标）
results.push(scenario(
  '⑧ ★ 非原子写（直接写目标文件）',
  `    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &bytes)
        .map_err(|e| format!("写临时报告失败: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("重命名报告失败: {e}")
    })?;`,
  `    std::fs::write(&path, &bytes)
        .map_err(|e| format!("写报告失败: {e}"))?;`,
  true,
));

// ⑨ ★ 报告读取失败报「退出码非零」（丢失信息）
results.push(scenario(
  '⑨ ★ 报告读取失败报成「退出码非零」',
  `        Err(e) => SetupErrorReport::new(
            SetupErrorCode::OrchestratorHelperReportReadFailed,
            format!("{exit_detail}; 读 setup_error.json 失败: {e}"),
        ),`,
  `        Err(_e) => SetupErrorReport::new(
            SetupErrorCode::OrchestratorHelperExitNonzero,
            exit_detail,
        ),`,
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  '//! S4：',
  '//! S4（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('9 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
