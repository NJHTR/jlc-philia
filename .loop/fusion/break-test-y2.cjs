const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：Y2 external-sandbox 策略
//
// 核心安全属性：
//   ① ★★★ NetworkAccess 默认必须是 Restricted（fail-safe）
//   ② ★★★ external-sandbox 尊重 network 设置（与 danger-full-access 的唯一区别）
//   ③ ★★ danger-full-access 恒允许网络（不读配置）
//   ④ ★ external-sandbox 有完整磁盘权限（同 danger-full-access）
//   ⑤ ★ 省略 network_access 时默认 Restricted
//   ⑥ ★★★ 未知策略名必须报错（不能静默降级）
//   ⑦ ★★★ external-sandbox 必须提示责任移交
//   ⑧ ★★★ 提示必须承认 W1 未实现（不虚假承诺禁网）

const SRC = 'sandbox/src/sandbox_policy.rs';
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
  const r = spawnSync('cargo', ['test', '--lib', 'sandbox_policy'], {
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
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：Y2 external-sandbox 策略 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① ★★★ 默认改成 Enabled（fail-open）
results.push(scenario(
  '① ★★★ NetworkAccess 默认改 Enabled（fail-open）',
  (t) => t.replace(
    `    /// 限制网络（默认）。
    #[default]
    Restricted,`,
    `    /// 限制网络。
    Restricted,`,
  ).replace(
    `    /// 允许网络。
    Enabled,`,
    `    /// 允许网络。
    #[default]
    Enabled,`,
  ),
  true,
));

// ② ★★★ external-sandbox 不尊重网络（恒 true，照 danger 的行为）
results.push(scenario(
  '② ★★★ external-sandbox 恒允许网络（丢失唯一区别）',
  (t) => t.replace(
    '            Self::ExternalSandbox { network_access } => network_access.is_enabled(),',
    '            Self::ExternalSandbox { .. } => true,',
  ),
  true,
));

// ③ ★★ danger-full-access 改成读配置（不再是恒 true）
results.push(scenario(
  '③ ★★ danger-full-access 改成恒 false',
  (t) => t.replace(
    '            Self::DangerFullAccess => true,\n            Self::ExternalSandbox { network_access } => network_access.is_enabled(),',
    '            Self::DangerFullAccess => false,\n            Self::ExternalSandbox { network_access } => network_access.is_enabled(),',
  ),
  true,
));

// ④ ★ external-sandbox 失去完整磁盘权限
results.push(scenario(
  '④ ★ external-sandbox 没有完整磁盘权限',
  (t) => t.replace(
    '            Self::ExternalSandbox { .. } => true,\n            Self::ReadOnly { .. } => false,',
    '            Self::ExternalSandbox { .. } => false,\n            Self::ReadOnly { .. } => false,',
  ),
  true,
));

// ⑤ ★ 省略 network_access 时不给默认（解析失败）
results.push(scenario(
  '⑤ ★ 省 network_access 时不默认（去掉 serde default）',
  (t) => t.replace(
    `    #[serde(rename = "external-sandbox")]
    ExternalSandbox {
        #[serde(default)]
        network_access: NetworkAccess,
    },`,
    `    #[serde(rename = "external-sandbox")]
    ExternalSandbox {
        network_access: NetworkAccess,
    },`,
  ),
  true,
));

// ⑥ ★★★ 未知策略静默降级到 danger-full-access
results.push(scenario(
  '⑥ ★★★ 未知策略静默降级（危险）',
  (t) => t.replace(
    `        other => Err(format!(
            "未知的沙箱策略 {other:?} —— 必须是 danger-full-access / read-only / \\
             external-sandbox / workspace-write 之一（**不静默降级**）"
        )),`,
    `        _other => Ok(SandboxPolicy::DangerFullAccess),`,
  ),
  true,
));

// ⑦ ★★★ external-sandbox 不需要提示
results.push(scenario(
  '⑦ ★★★ external-sandbox 不要求提示',
  (t) => {
    const idx = t.indexOf('SandboxPolicy::ExternalSandbox { network_access } => {');
    if (idx < 0) return t;
    return t.slice(0, idx) + t.slice(idx).replace('required: true,', 'required: false,');
  },
  true,
));

// ⑧ ★★★ 提示不承认 W1 未实现（虚假承诺）
results.push(scenario(
  '⑧ ★★★ 提示不承认 W1 未实现（虚假承诺禁网）',
  (t) => t.replace(
    `                risks.push(
                    "⚠️ 本版本**尚未实现网络限制**（W1/WFP 未落地）—— \\
                     network_access=restricted 目前**不会真的禁网**。"
                        .to_string(),
                );`,
    `                risks.push("network_access=restricted 会禁止网络访问。".to_string());`,
  ),
  true,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! Y2：', '//! Y2（注释改了）：'),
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
