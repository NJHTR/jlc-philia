const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：A7 deny-read 持久状态
//
// 核心安全属性：
//   ① ★★★ 必须先应用新的、再撤销旧的（顺序错了会有"完全不限制"的窗口）
//   ② ★★★ 状态损坏时**不撤销**（不知道历史，撤销可能撤掉仍需要的）
//   ③ ★★ 用 lexical_path_key 比较（大小写/.. 差异不该导致抖动）
//   ④ 空集合 → 删除 principal 条目（照 codex）
//   ⑤ ★★ 撤销失败必须记录（codex 静默忽略）
//   ⑥ ★ 不物化不存在的路径（我方改进）
//   ⑦ 原子写（不留 tmp、不写半个文件）

const SRC = 'sandbox/src/deny_read_state.rs';
/*
 * ★★★★★ 第 98 项：CRLF 归一（本项目历史教训）。
 *
 * 〔★★★★ 源码是 CRLF，锚点是 LF 拼接 -> 多行锚点匹配不到 ->
 *   部分行可能匹配 -> **部分替换** -> 语法错乱 -> 编译失败。
 * 〔★★★ 实测证据〕脚本报 delta=-1123，手工 LF 归一后实测 -1041（差 82 字节）。
 * **-> 必须在替换前归一，写回时恢复。**
 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');

function withFile(content, fn) {
  try {
    /* ★★★★ 写回时恢复原行尾（否则 Rust 文件混行尾可能影响 diff） */
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'deny_read_state'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000,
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
    const first = out.split('\n').find((l) => /^(error(\[E\d+\])?:|error:)/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  /* 0/0 且没有任何 test result → 视为可疑（输出被截断） */
  if (!found) {
    return { kind: 'suspect_empty', passed: 0, failed: 0, names: [] };
  }
  return { kind: found && failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

/**
 * 带重试的 runTests。
 *
 * 〔为什么需要〕
 * cargo 增量编译偶发 `failed to load bitcode`（不是代码问题），
 * 以及偶发输出为空 → 0/0 误报。
 * → 遇到 compile_error / suspect_empty 时重试一次，避免把环境问题误判为测试结果。
 */
function runTests() {
  const first = runTestsOnce();
  if (first.kind === 'pass' || first.kind === 'test_fail') {
    return first;
  }
  const second = runTestsOnce();
  return second;
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }
  const delta = Buffer.byteLength(modified, 'utf8') - origLen;
  if (delta === 0) console.log(`  ⚠ [${label}] delta=0，可能只改了等长内容`);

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

console.log('=== 破坏验证：A7 deny-read 持久状态 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① ★★★ 顺序反转：先撤销再应用
results.push(scenario(
  '① 顺序反转（先撤销再应用）',
  /*
   * 〔为什么不用「交换两块」〕
   * 第一版交换两个代码块 → `applied_keys` 未定义 → **编译失败**（不是断言失败）。
   * 编译失败无法证明「测试能抓到顺序回归」。
   *
   * 〔改成什么〕
   * 在**应用循环之前**插入一个「先撤销所有 previous」的预循环。
   * 这样代码仍能编译，且真实地制造了「先撤销后应用」的错误顺序。
   * 原有撤销循环保留（幂等，重复撤销无害）。
   */
  (t) => t.replace(
    '    /* ── ① 先应用新的 ── */',
    `    /* ── 破坏：先撤销（把顺序反过来） ── */
    if !malformed_rebuilt {
        for path in &previous_paths {
            let _ = ops.revoke_deny_read(path, principal);
        }
    }

    /* ── ① 先应用新的 ── */`,
  ),
  true,
));

// ② ★★★ 畸形状态也撤销
results.push(scenario(
  '② 畸形状态时也撤销（照 codex 注释的反面）',
  (t) => t.replace(
    '    if !malformed_rebuilt {',
    '    if true {',
  ),
  true,
));

// ③ ★★ 用 PathBuf 直接比较（不用 lexical key）
results.push(scenario(
  '③ 差异计算不用 lexical key（大小写敏感）',
  (t) => t.replace(
    `    let prev_keys: BTreeMap<String, &PathBuf> = previous
        .iter()
        .map(|p| (lexical_path_key(p), p))
        .collect();
    let des_keys: BTreeMap<String, &PathBuf> = desired
        .iter()
        .map(|p| (lexical_path_key(p), p))
        .collect();`,
    `    let prev_keys: BTreeMap<String, &PathBuf> = previous
        .iter()
        .map(|p| (p.to_string_lossy().into_owned(), p))
        .collect();
    let des_keys: BTreeMap<String, &PathBuf> = desired
        .iter()
        .map(|p| (p.to_string_lossy().into_owned(), p))
        .collect();`,
  ),
  true,
));

// ④ 空集合不删除 principal
results.push(scenario(
  '④ 空集合仍保留 principal 条目',
  (t) => t.replace(
    '        state.principals.remove(principal);',
    '        /* 破坏：不删除 */',
  ),
  true,
));

// ⑤ ★★ 撤销失败静默（照 codex 的做法）
results.push(scenario(
  '⑤ 撤销失败静默（照 codex 的 let _ = ）',
  (t) => t.replace(
    `                AclOpOutcome::Failed { error } => {
                    revoke_failures.push(format!("撤销 {} 失败: {error}", path.display()));
                }`,
    `                AclOpOutcome::Failed { .. } => { /* 破坏：静默忽略 */ }`,
  ),
  true,
));

// ⑥ ★ 物化不存在路径（照 codex 的做法：create_dir_all）
results.push(scenario(
  '⑥ 不存在路径也计入 applied（等于物化成功）',
  (t) => t.replace(
    `                apply_failures.push(format!(
                    "路径不存在，未应用: {}（不物化以避免空目录/占位文件）",
                    path.display()
                ));`,
    `                applied_keys.insert(key);
                applied.push(path.clone());`,
  ),
  true,
));

// ⑦ 原子写退化成非原子写
results.push(scenario(
  '⑦ 非原子写（直接写目标文件）',
  /*
   * ★★★★★ 第 98 项：锚点已更新。
   *
   * 〔★★★★ 原锚点假设写临时文件是 `std::fs::write(&tmp, &bytes)` ——
   * 但 G3 保护改造后源码改用了 `file.write_all(&bytes)` + `set_len`：
   *   :620  let mut file = open_state_file_for_write(&tmp)?;
   *   :633  file.write_all(&bytes)
   *   :635  file.set_len(bytes.len() as u64)
   *   :653  std::fs::rename(&tmp, path)
   * 旧锚点找不到 -> 场景报「锚点不匹配」-> 复核 MISMATCH。
   * 〔★★★ 这是**脚本过时**，不是测试失效 -> 修正锚点。〕
   */
  (t) => t.replace(
    [
      "    use std::io::Write;",
      "    file.write_all(&bytes)",
      "        .map_err(|e| format!(\"写临时状态文件 {} 失败: {e}\", tmp.display()))?;",
      "    file.set_len(bytes.len() as u64)",
      "        .map_err(|e| format!(\"设置临时状态文件长度失败: {e}\"))?;",
      "    drop(file); /* 必须显式关闭，否则 rename 会因句柄未关而失败 */",
      "",
      "    /*",
      "     * ── 差异 B：给临时文件加保护 ACL ──",
      "     *",
      "     * 〔★ 为什么在 rename 之前加〕",
      "     * rename 之后文件已经出现在最终位置，",
      "     * 中间有一小段时间是「未保护」的 → 先加再 rename 消除这个窗口。",
      "     */",
      "    if let Some(sid) = real_user_sid {",
      "        let sddl = crate::setup_marker::protected_sddl(sid);",
      "        crate::acl_win::apply_protected_sddl(&tmp, &sddl)",
      "            .map_err(|e| format!(\"给状态文件加保护 ACL 失败: {e}\"))?;",
      "    }",
      "",
      "    /* ── 原子重命名（同卷） ── */",
      "    std::fs::rename(&tmp, path).map_err(|e| {",
      "        /* 清理临时文件（尽力而为） */",
      "        let _ = std::fs::remove_file(&tmp);",
      "        format!(\"原子重命名 {} → {} 失败: {e}\", tmp.display(), path.display())",
      "    })?;",
    ].join('\n'),
    /* ★★★★★ 破坏：直接写目标文件（跳过 tmp + ACL + rename） */
    [
      '    std::fs::write(path, &bytes)',
      "        .map_err(|e| format!(\"写状态文件 {} 失败: {e}\", path.display()))?;",
    ].join('\n'),
  ),
  true,
));

// ⑧ lexical key 不小写（大小写敏感）
results.push(scenario(
  '⑧ lexical key 不做小写化',
  (t) => t.replace('    joined.to_lowercase()', '    joined'),
  true,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! A7：', '//! A7（注释改了）：'),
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
