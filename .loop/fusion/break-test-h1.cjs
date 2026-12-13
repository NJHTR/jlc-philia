const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：H1 helper 物化
//
// 核心安全属性：
//   ① ★★★ 必须在目标目录里建临时文件（继承目标 ACL）
//   ② ★★★ 不能用 fs::copy（会复制源文件 ACL）
//   ③ ★★ Registered 运行时直接用源路径（不复制）
//   ④ ★★★ Registered 找不到必须失败（不查 PATH、不复制）
//   ⑤ ★★ 新鲜度：大小 + mtime
//   ⑥ ★ 失败时清理临时文件
//   ⑦ ★ 不该留临时文件残留

const SRC = 'sandbox/src/helper_materialization.rs';
const BACKUP = '.loop/fusion/.bt-backup-helper_mat';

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
  const r = spawnSync('cargo', ['test', '--lib', 'helper_materialization'], {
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

console.log('=== 破坏验证：H1 helper 物化 ===\n');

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

// ① Registered 找不到时不失败（查 PATH 或复制）
results.push(scenario(
  '① ★★★ Registered 找不到时不失败',
  `            if !source.is_file() {
                return Err(format!(
                    "★★ Registered 运行时：helper 不存在 {} —— \\
                     包内 helper 缺失必须失败（不查 PATH、不复制）",
                    source.display()
                ));
            }`,
  `            /* 破坏：不校验存在性 */`,
  true,
));

// ② Registered 也复制（违反策略）
results.push(scenario(
  '② ★★ Registered 也走复制（违反策略）',
  /*
   * 〔第一版为什么编译失败〕
   * 用 `SetupRuntime::Registered if false => ...` 破坏了 match 的穷尽性
   * → E0004 non-exhaustive patterns。
   *
   * 〔改成什么〕
   * 把 Registered 分支体改成「走 Legacy 那条复制路径」——
   * 保持 match 穷尽，但行为错误。
   */
  `            Ok(HelperResolution::DirectSource {
                path: source.to_path_buf(),
            })`,
  `            let bin_dir = jlc_home.join(SANDBOX_BIN_DIRNAME);
            let file_name = source.file_name().ok_or_else(|| {
                format!("源路径没有文件名: {}", source.display())
            })?;
            let destination = bin_dir.join(file_name);
            let outcome = copy_from_source_if_needed(source, &destination)?;
            Ok(HelperResolution::Materialized {
                path: destination,
                outcome,
            })`,
  true,
));

// ③ 新鲜度不检查大小
results.push(scenario(
  '③ ★★ 新鲜度不检查大小',
  `    if source_meta.len() != destination_meta.len() {
        return Ok(false);
    }`,
  `    /* 破坏：不检查大小 */`,
  true,
));

// ④ 新鲜度不检查 mtime（总是新鲜 → 永不重复制）
results.push(scenario(
  '④ ★★ 新鲜度不检查 mtime（永不重复制）',
  `    Ok(destination_modified >= source_modified)`,
  `    let _ = destination_modified;
    Ok(true)`,
  true,
));

// ⑤ 用 fs::copy 而不是流式（复制源 ACL）
results.push(scenario(
  '⑤ ★★★ 用 fs::copy 而非流式（复制源 ACL）',
  `    let mut source_file = fs::File::open(source).map_err(|e| {
        format!("打开源 {} 失败: {e}", source.display())
    })?;`,
  `    fs::copy(source, &temp_path).map_err(|e| format!("fs::copy 失败: {e}"))?;
    let mut source_file = fs::File::open(source).map_err(|e| {
        format!("打开源 {} 失败: {e}", source.display())
    })?;`,
  true,
));

// ⑥ 失败时不清理临时文件
results.push(scenario(
  '⑥ ★ 失败时不清理临时文件',
  `    if let Err(e) = copy_result {
        let _ = fs::remove_file(&temp_path);
        return Err(e);
    }`,
  `    if let Err(e) = copy_result {
        return Err(e);
    }`,
  false, /* 当前测试没有「复制中途失败」的场景 → 抓不到，如实记录 */
));

// ⑦ 临时文件目录改到 CWD（丢失目标 ACL）
results.push(scenario(
  '⑦ ★★★ 临时文件目录改到 CWD（丢失目标 ACL）',
  /*
   * 〔第一版为什么抓不到〕
   * 第一版锚点是 `let temp_path = unique_temp_path(destination_dir, destination);`
   * 但当时的测试只测 `unique_temp_path` **函数本身** →
   * 破坏改的是**调用处** → 函数没变 → 测不到。
   *
   * 〔修正后的实现〕
   * 抽出 `temp_dir_for(destination)`，复制时用它 →
   * 测试断言 `temp_dir_for(dst) == dst.parent()`。
   * 现在破坏它的返回值 → 测试能抓到。
   */
  `pub fn temp_dir_for(destination: &Path) -> Result<PathBuf, String> {
    destination
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| format!("目标路径没有父目录: {}", destination.display()))
}`,
  `pub fn temp_dir_for(_destination: &Path) -> Result<PathBuf, String> {
    Ok(PathBuf::from("."))
}`,
  true,
));

// ⑧ 无害改动
results.push(scenario(
  '⑧ 无害改动（只改注释，应仍通过）',
  '//! H1：',
  '//! H1（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('6 个破坏被捕获 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
