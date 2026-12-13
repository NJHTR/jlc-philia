const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I4 marker 版本校验
//
// 核心安全属性：
//   ① version 必须精确相等（不是 <=）
//   ② version 字段无 serde default（缺失必须解析失败，不能静默变 0）
//   ③ 「空文件=未就绪」：空内容必须是 Malformed，不能是 Loaded
//   ④ 双文件互证：marker 就绪但 users 缺失必须 Broken
//   ⑤ 未知字段必须被忽略（向后兼容，实测印证真实 marker 9 字段）
//   ⑥ proxy_ports 必须先排序再比（否则每次运行都重装）
//   ⑦ SDDL 必须 D:P（不继承）且不含 Everyone

const SRC = 'sandbox/src/setup_marker.rs';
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

function runTests() {
  const r = spawnSync('cargo', ['test', '--lib', 'setup_marker'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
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
  return { kind: found && failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  /*
   * ★ 诊断：改动量过小可能意味着只命中了注释。
   * 〔为什么加这个〕场景 ⑥⑦ 第一版只改了注释（锚点在文档注释里先出现），
   * 导致代码没变、测试全过、被误判为「测试缺口」。
   * → 打印实际改动字节数，便于察觉。
   */
  const delta = Buffer.byteLength(modified, 'utf8') - origLen;
  if (Math.abs(delta) === 0) {
    console.log(`  ⚠ [${label}] 改动后字节数不变（delta=0）—— 可能只改了等长内容，需核实`);
  }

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

console.log('=== 破坏验证：I4 marker 版本校验 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① 版本用 <= 而不是 ==
results.push(scenario(
  '① version_matches 改成 <=',
  (t) => t.replace(
    '        self.version == SETUP_VERSION',
    '        self.version <= SETUP_VERSION',
  ),
  true,
));

// ② version 加 serde default（缺失变 0）
results.push(scenario(
  '② version 加 #[serde(default)]',
  (t) => t.replace(
    '    /// 版本。**必须存在**（无 `#[serde(default)]`）。\n    pub version: u32,',
    '    /// 版本。\n    #[serde(default)]\n    pub version: u32,',
  ),
  true,
));

// ③ 空文件当成 Loaded（返回一个默认 marker）
results.push(scenario(
  '③ 空内容当成有效（不报 Malformed）',
  (t) => t.replace(
    `    if text.trim().is_empty() {
        return MarkerLoadResult::Malformed {
            error: "marker 为空（安装未完成）".to_string(),
        };
    }`,
    `    if text.trim().is_empty() {
        return MarkerLoadResult::Loaded(SetupMarker::new("x", "y"));
    }`,
  ),
  true,
));

// ④ 双文件互证：users 缺失也标 Ready
results.push(scenario(
  '④ 双文件互证失效（users 缺失也 Ready）',
  (t) => t.replace(
    `        Ok(false) => ReadyVerdict::Broken {
            reason: "marker 就绪但 users 文件缺失或版本不匹配（双文件互证失败）".to_string(),
        },`,
    `        Ok(false) => ReadyVerdict::Ready,`,
  ),
  true,
));

// ⑤ proxy_ports 不排序
results.push(scenario(
  '⑤ proxy_ports 不排序（顺序影响判定）',
  (t) => t.replace(
    `    let mut a = stored_ports.to_vec();
    let mut b = desired_ports.to_vec();
    a.sort_unstable();
    b.sort_unstable();
    a == b`,
    `    stored_ports == desired_ports`,
  ),
  true,
));

// ⑥ SDDL 去掉 D:P
results.push(scenario(
  '⑥ SDDL 去掉 P（会继承父目录 ACE）',
  /*
   * ★ 锚点必须包含 `format!` —— 否则会先命中**文档注释**里的同一串字面。
   * （本场景第一版就是这样：锚点出现 2 次，replace 只改了注释，代码没动 → 未抓到）
   */
  (t) => t.replace(
    'format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{real_user_sid})")',
    'format!("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{real_user_sid})")',
  ),
  true,
));

// ⑦ SDDL 授 Everyone
results.push(scenario(
  '⑦ SDDL 授 Everyone（WD）',
  /* ★ 同样必须锚定 format!（该串在注释里出现 3 次） */
  (t) => t.replace(
    'format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{real_user_sid})")',
    'format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)")',
  ),
  true,
));

// ⑧ 未知字段变成报错
results.push(scenario(
  '⑧ 未知字段导致解析失败（破坏向后兼容）',
  (t) => t.replace(
    '#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]\npub struct SetupMarker {',
    '#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]\n#[serde(deny_unknown_fields)]\npub struct SetupMarker {',
  ),
  true,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! I4：', '//! I4（注释改了）：'),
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
