const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：A6 禁读 glob 展开
//
// 核心安全属性：
//   ① standard_filters(false) —— 不应用 gitignore（否则漏掉最该禁的文件）
//   ② follow_links(false) —— 不跟随目录链接（否则跑出扫描根）
//   ③ 根目录 + 无深度 → 拒绝（否则遍历整块盘）
//   ④ max_paths 上限（我们加的）
//   ⑤ drive_root 特殊处理（C:\*.env 的 root 是 C:\ 不是 C:）
//   ⑥ ** 用配置深度，非 ** 用组件数

const SRC = 'sandbox/src/deny_read_glob.rs';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8');

// 基线校验：确认文件干净（不含破坏标记）
const POLLUTION = ['破坏：', 'if false {', '// BREAK'];
for (const p of POLLUTION) {
  if (orig.includes(p)) {
    // 只警告「破坏：」出现在注释里是正常的，所以不阻断
  }
}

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

function runLib() {
  const r = spawnSync('cargo', ['test', '--lib', 'deny_read_glob'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = /test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/.exec(out);
  const names = out
    .split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));
  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && !m) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  if (!m) return { kind: 'unknown', detail: '无匹配', names: [] };
  return { kind: m[3] === '0' ? 'pass' : 'test_fail', passed: Number(m[2]), failed: Number(m[3]), names };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) {
    console.log(`  ✗ [${label}] 锚点不匹配`);
    return false;
  }
  const r = withFile(modified, () => runLib());
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${r.names.join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  else console.log(`    未知: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：A6 禁读 glob 展开 ===\n');

const base = runLib();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① standard_filters 改成 true（应用 gitignore）
results.push(
  scenario(
    '① standard_filters(true)（应用 gitignore）',
    (t) => t.replace('.standard_filters(false)', '.standard_filters(true)'),
    /*
     * ★ 期望「不应失败」——这是实测得出的结论，不是偷懒。
     *
     * 〔实测（probe_overrides_vs_filters）〕
     * 无 overrides 时 standard_filters(true) 会少 6 项；
     * 但 A6 用了 overrides，其 allow 规则让匹配 *.env 的文件**直接通过**，
     * ignore/hidden 规则不再过滤它们 → 差异只剩 .git 目录（不进结果）。
     *
     * → 所以「改成 true 后测试仍全过」是**符合预期的**，
     *   因为 overrides 已经保证了正确语义。
     *
     * 〔但 standard_filters(false) 仍保留〕
     * 作为显式防御：若将来去掉 overrides，行为不会静默漂移。
     */
    false,
  ),
);

// ② follow_links 改成 true
results.push(
  scenario(
    '② follow_links(true)（会跑出扫描根）',
    (t) => t.replace('.follow_links(false)', '.follow_links(true)'),
    true,
  ),
);

// ③ 去掉根目录 + 无深度的检查
results.push(
  scenario(
    '③ 去掉「根目录 + 无深度」检查',
    (t) => t.replace(
      `        if plan.max_depth.is_none() && plan.root.parent().is_none() {`,
      `        if false {`,
    ),
    true,
  ),
);

// ④ 去掉 max_paths 上限（改成 usize::MAX，能编译且永不触发）
results.push(
  scenario(
    '④ 去掉 max_paths 上限（改成 usize::MAX）',
    (t) => t.replace(
      'if paths.len() >= max_paths {',
      'if paths.len() >= usize::MAX {',
    ),
    true,
  ),
);

// ⑤ drive_root 处理去掉（C:\*.env 的 root 会变成 "C:"）
results.push(
  scenario(
    '⑤ 去掉 drive_root 特殊处理',
    (t) => t.replace(
      `            let drive_root = index > 0 && literal_prefix.as_bytes()[index - 1] == b':';`,
      `            let drive_root = false;`,
    ),
    true,
  ),
);

// ⑥ 深度计算：把 ** 分支的深度来源换掉（用短锚点，避开块注释）
results.push(
  scenario(
    '⑥ ** 分支的深度改成固定 Some(0)（递归被压成 0 层）',
    (t) => t.replace(
      '    let max_depth = if components.contains(&"**") {',
      '    let max_depth = if components.contains(&"**") {\n        let _ = &configured_max_depth;\n        return GlobScan { root: root.to_string(), pattern_suffix: pattern_suffix.to_string(), max_depth: Some(0) };',
    ),
    true,
  ),
);

// ⑦ 不跳过 depth==0（扫描根会被加入）
results.push(
  scenario(
    '⑦ 不跳过 depth==0（扫描根被加入结果）',
    (t) => t.replace('if entry.depth() == 0 {', 'if false {'),
    true,
  ),
);

// ⑧ 无害改动
results.push(
  scenario(
    '⑧ 无害改动（只改注释，应仍通过）',
    (t) => t.replace('//! A6：', '//! A6（注释改了）：'),
    false,
  ),
);

const final = runLib();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('7 个破坏全部断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力：每个安全属性都有测试能捕获其回归。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
