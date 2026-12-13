const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：H2 command-runner 独立进程
//
// 核心安全属性：
//   ① ★★★★★ 绝不查 PATH（否则攻击者可前置同名文件）
//   ② ★★★ Registered 找不到必须失败（不回退、不复制）
//   ③ ★★★ 查找顺序：同级 > bin/../resources > resources（顺序错会用旧版本）
//   ④ ★★ 版本化文件名（否则升级冲突）
//   ⑤ ★★ dev build 用 len-mtime（否则改了代码文件名不变）
//   ⑥ ★★ 清理只删 runner 形式文件、不递归、保留当前版本
//   ⑦ ★ junction 重试（canonicalize）

const SRC = 'sandbox/src/command_runner.rs';
const BACKUP = '.loop/fusion/.bt-backup-cmdrunner';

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
  const r = spawnSync('cargo', ['test', '--lib', 'command_runner'], {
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

console.log('=== 破坏验证：H2 command-runner ===\n');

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

// ① ★★★★★ 查 PATH（安全漏洞）
results.push(scenario(
  '① ★★★★★ 找不到时查 PATH（可用同名文件劫持）',
  `        /* ③ dir/jlc-resources/ */
        let resource = dir.join(RESOURCES_DIRNAME).join(file_name);
        resource.is_file().then_some(resource)
    }`,
  `        /* ③ dir/jlc-resources/ */
        let resource = dir.join(RESOURCES_DIRNAME).join(file_name);
        if resource.is_file() {
            return Some(resource);
        }
        /* 破坏：查 PATH */
        Some(PathBuf::from(file_name))
    }`,
  true,
));

// ② ★★★ 查找顺序反了（resources 优先于同级）
results.push(scenario(
  '② ★★★ 查找顺序反了（resources 优先于同级）',
  `        /* ① 同级 */
        let direct = dir.join(file_name);
        if direct.is_file() {
            return Some(direct);
        }

        /* ② bin/../jlc-resources/ */`,
  `        /* 破坏：先查 resources */
        let res0 = dir.join(RESOURCES_DIRNAME).join(file_name);
        if res0.is_file() {
            return Some(res0);
        }

        /* ① 同级 */
        let direct = dir.join(file_name);
        if direct.is_file() {
            return Some(direct);
        }

        /* ② bin/../jlc-resources/ */`,
  true,
));

// ③ ★★★ Registered 找不到也返回路径（不失败）
results.push(scenario(
  '③ ★★★ Registered 找不到也返回路径（不失败）',
  `            if !direct.is_file() {
                return Err(format!(
                    "★★ Registered 运行时：command-runner 不存在 {} —— \\
                     包内 helper 缺失必须失败（不查 PATH、不复制）",
                    direct.display()
                ));
            }`,
  `            /* 破坏：不校验存在性 */`,
  true,
));

// ④ ★★ 版本化文件名去掉版本（固定名）
results.push(scenario(
  '④ ★★ 文件名不带版本（升级冲突）',
  `pub fn materialized_file_name(suffix: &str) -> String {
    format!("jlc-command-runner-{suffix}.exe")
}`,
  `pub fn materialized_file_name(_suffix: &str) -> String {
    "jlc-command-runner.exe".to_string()
}`,
  true,
));

// ⑤ ★★ dev build 不区分内容变化
results.push(scenario(
  '⑤ ★★ dev build 后缀只用户 mtime 秒（粒度粗）+ 不用长度',
  `    Ok(format!("{}-{:x}", metadata.len(), duration.as_secs()))`,
  `    Ok(format!("0-{:x}", duration.as_secs()))`,
  true,
));

// ⑥ ★★★ 清理不检查文件名前缀（会删无关文件）
results.push(scenario(
  '⑥ ★★★ 清理不检查前缀（会删无关文件）',
  `        if !name.starts_with("jlc-command-runner-") || !name.ends_with(".exe") {
            continue;
        }`,
  `        /* 破坏：不检查前缀 */`,
  true,
));

// ⑦ ★★ 清理不保留当前版本
results.push(scenario(
  '⑦ ★★ 清理不保留当前版本（删掉正在用的）',
  `        if name == keep {
            continue;
        }`,
  `        /* 破坏：不保留当前版本 */`,
  true,
));

// ⑧ ★★ 清理不检查是否是文件 —— ★ 期望「不失败」（实测 remove_file 本身有保护）
results.push(scenario(
  '⑧ ★★ 清理不检查是否是文件（实测符合预期）',
  `        let path = entry.path();
        if !path.is_file() {
            continue;
        }`,
  `        let path = entry.path();`,
  /*
   * ★★★ 期望「不应失败」—— 实测得出的结论。
   *
   * 〔我原以为〕不检查 `is_file()` → 会删目录 → 测试应能抓到。
   *
   * 〔实测（专门写探针直接调 remove_file）〕
   * ```text
   * [实测] remove_file(目录) -> Some("拒绝访问。 (os error 5) (kind=PermissionDenied)")
   * [实测] 目录仍在: true
   * ```
   * **→ `std::fs::remove_file` 对目录返回 PermissionDenied(5)，目录不会被删。**
   *
   * → 不检查 `is_file()` **确实无副作用**（remove_file 本身有保护）。
   * → 抓不到是合理的。
   *
   * 〔那这个检查还有什么价值〕
   * ① 语义更明确（代码显式表达「只删文件」）
   * ② 省一次失败的系统调用
   * ③ 若有 junction/symlink 目录，行为可能不同（**未实测**）
   */
  false,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  '//! H2：',
  '//! H2（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('7 个破坏被捕获 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
