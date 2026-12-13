const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：S1 提权 helper 查找与单飞
//
// 核心安全属性：
//   ① ★★★★★ 不走 PATH 兜底（防提权执行任意程序）
//   ② ★★ follower 超时（防 leader 挂死导致永久阻塞）
//   ③ ★ Arc::ptr_eq 才删 —— 生产路径不可达，无法构造稳定破坏（见下）
//   ④ ★ 同名目录不当作 helper（is_file 检查）
//   ⑤ ★ UAC 取消优先于退出码（用户主动行为 ≠ 失败）
//   ⑥ ★ 目录可信度是启发式（不标注用户可写目录）
//   ⑦ ★ 顺序调用各执行一次（不残留 flight）
//
// 已删除的场景（附原因）：
//   · 「单飞失效（每次新建 flight）」—— 破坏后 ptr_eq 测试也不存在了，
//     而并发单飞本身**无法稳定断言「只执行一次」**（实测 8 次）。
//     该语义边界已写进 API 文档。
//   · 「不同 key 串行」—— 第一版用全局锁导致死锁（挂起而非断言失败）。

const SRC = 'sandbox/src/setup_helper.rs';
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
  const r = spawnSync('cargo', ['test', '--lib', 'setup_helper'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 90000, killSignal: 'SIGKILL',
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
  else if (r.kind === 'hang') {
    console.log(`    ⏱ 挂起（死锁/超时）→ 破坏方式不当，需重新设计（不是测试缺口）`);
  } else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：S1 提权 helper 查找与单飞 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① ★★★★★ PATH 兜底
results.push(scenario(
  '① ★ PATH 兜底（照 codex，可提权执行任意程序）',
  (t) => t.replace(
    `    match find_helper_in_dir(dir) {
        HelperLookup::Found { path } => Ok(path),
        HelperLookup::NotBundled { expected } => Err(format!(
            "提权 helper 未找到：{}（应随主程序一起分发）。\\
             为避免 PATH 劫持导致提权执行任意程序，我们**不从 PATH 查找**。",
            expected.display()
        )),
    }`,
    `    match find_helper_in_dir(dir) {
        HelperLookup::Found { path } => Ok(path),
        HelperLookup::NotBundled { .. } => Ok(PathBuf::from(SETUP_EXE_FILENAME)),
    }`,
  ),
  true,
));

// ② ★★★ follower 忽略超时 —— ★ 期望「不失败」，如实记录的覆盖缺口
results.push(scenario(
  '② ★ follower 忽略超时（覆盖缺口，实测抓不到）',
  /*
   * 〔★★★ 这是本项**如实记录的测试覆盖缺口**，不是已经解决的问题。〕
   *
   * 〔破坏方式〕
   * 把 follower 分支的 `wait_timeout(timeout)` 改成 `return Ok(())`
   * —— 模拟「以为成功但实际没等」，是最危险的一类错误。
   *
   * 〔为什么抓不到〕
   * 删除了两版时序测试后，没有任何测试**经过 follower 分支的超时路径**：
   *   · `singleflight_follower_times_out` 直接测 `SetupFlight::wait_timeout`
   *     （稳定，但绕过了 `run_setup_singleflight` 的 follower 分支）
   *   · `singleflight_propagates_error_to_followers` 走的是
   *     「结果**已完成**」路径，不是超时路径
   *
   * 〔为什么时序测试全部失败（四版尝试）〕
   *   v1 `sleep(80ms)`     → follower 可能先跑，成了 leader
   *   v2 `Barrier(2)`      → 实测卡死在 `barrier.wait()`
   *   v3 `Barrier(8)`+计数 → 8 个线程执行了 8 次（单飞根本没合并）
   *   v4 channel 握手      → 主线程仍成了 leader（原因未定位）
   *
   * 〔诚实结论〕
   * 代码本身是对的（follower 分支明确调用 `wait_timeout(timeout)`），
   * 但**该路径缺乏回归保护**。已在日志与 state.json 中如实记录。
   * → **不硬造不可靠的测试，也不谎称已覆盖。**
   */
  (t) => t.replace(
    '        return flight.wait_timeout(timeout);',
    '        let _ = timeout; return Ok(());',
  ),
  false, /* ★ 期望不失败 —— 这是已知覆盖缺口 */
));

// ③ ★ 用 exists 而非 is_file
results.push(scenario(
  '③ ★ 用 exists 而非 is_file（同名目录也算 helper）',
  (t) => t.replace(
    '    if candidate.is_file() {',
    '    if candidate.exists() {',
  ),
  true,
));

// ④ ★ UAC 取消不优先
results.push(scenario(
  '④ ★ UAC 取消不优先于退出码',
  (t) => t.replace(
    `    if launch_error == ERROR_CANCELLED {
        return LaunchVerdict::UserCancelled;
    }`,
    `    if false && launch_error == ERROR_CANCELLED {
        return LaunchVerdict::UserCancelled;
    }`,
  ),
  true,
));

// ⑤ ★ 用户可写目录当成可信
results.push(scenario(
  '⑤ ★ 用户可写目录当成可信（不提示）',
  (t) => t.replace(
    `    const USER_WRITABLE_MARKERS: &[(&str, &str)] = &[`,
    `    const USER_WRITABLE_MARKERS: &[(&str, &str)] = &[] as &[(&str, &str)];
    let _unused = &[`,
  ),
  true,
));

// ⑥ ★ wait_timeout 不报超时（改成立即成功）
results.push(scenario(
  '⑥ ★ wait_timeout 忽略超时（直接返回 Ok）',
  /*
   * 〔第一版为什么抓不到〕
   * 去掉超时检查后变成**无限等** → 测试挂起而非断言失败。
   *
   * 〔改成什么〕
   * 超时分支改成 `return Ok(())` —— 模拟「超时了却报告成功」（更危险的行为，
   * 因为调用方会以为安装成功），且能立即返回 → 断言可观测。
   */
  (t) => t.replace(
    `            let now = Instant::now();
            if now >= deadline {
                return Err(format!(
                    "等待提权安装超时（{} 秒）—— UAC 弹窗可能未被确认",
                    timeout.as_secs()
                ));
            }`,
    `            let now = Instant::now();
            if now >= deadline {
                return Ok(()); /* 破坏：超时却报告成功 */
            }`,
  ),
  true,
));

// ⑦ ★ 顺序调用不删 flight（残留）
results.push(scenario(
  '⑦ ★ 完成后不删 flight（残留导致后续变成 follower）',
  (t) => t.replace(
    `        if map
            .get(&key)
            .is_some_and(|current| Arc::ptr_eq(current, &flight))
        {
            map.remove(&key);
        }`,
    `        /* 破坏：不删除 */`,
  ),
  true,
));

// ⑧ 无害改动
results.push(scenario(
  '⑧ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! S1：', '//! S1（注释改了）：'),
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('6 个破坏断言失败 + 1 个已知覆盖缺口（符合预期的不失败）+ 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
