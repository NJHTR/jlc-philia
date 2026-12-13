const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：Y3 network 字段
//
// 核心安全属性：
//   ① ★★★ 意图禁网但无强制 → 必须报告 DeniedButNotEnforced（不是 DeniedAndEnforced）
//   ② ★★★ allow-hosts 必须映射为 Restricted（不是 Enabled）—— 否则谎报白名单生效
//   ③ ★★★ allow-hosts 的 enforcement 必须 None（不是 Wfp）—— 否则谎报已强制
//   ④ ★★ Unknown 不能当作已强制（不确定要偏向「未强制」）
//   ⑤ ★★ Unknown 不该尝试装 WFP
//   ⑥ ★ FlexibleNetworkAccess 兼容 bool 与字符串
//   ⑦ ★ 未知字符串必须报错（不能静默默认）
//   ⑧ ★★ 旧 policy 默认禁网（安全方向正确）
//   ⑨ ★ 空 allow_hosts 省略序列化

const SRC = 'sandbox/src/network_policy.rs';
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
  const r = spawnSync('cargo', ['test', '--lib', 'network_policy'], {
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

console.log('=== 破坏验证：Y3 network 字段 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① ★★★ 无强制也报告「已强制」
results.push(scenario(
  '① ★★★ 意图禁网但无强制 → 谎报「已强制」',
  (t) => t.replace(
    `        if self.is_network_actually_enforced() {
            NetworkStatus::DeniedAndEnforced
        } else {`,
    `        if true {
            NetworkStatus::DeniedAndEnforced
        } else {`,
  ),
  true,
));

// ② ★★★ allow-hosts 映射为 Enabled（谎报白名单生效）
results.push(scenario(
  '② ★★★ allow-hosts 映射为 Enabled（谎报白名单生效）',
  (t) => t.replace(
    `            Self::AllowHosts { hosts } => NetworkFields {
                /* ★ 关键：Restricted（保守降级），不是 Enabled */
                network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),`,
    `            Self::AllowHosts { hosts } => NetworkFields {
                network_access: FlexibleNetworkAccess(NetworkAccess::Enabled),`,
  ),
  true,
));

// ③ ★★★ allow-hosts 标 Wfp（谎报已强制）
results.push(scenario(
  '③ ★★★ allow-hosts 标 Wfp（谎报已强制）',
  (t) => t.replace(
    `            Self::AllowHosts { hosts } => NetworkFields {
                /* ★ 关键：Restricted（保守降级），不是 Enabled */
                network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
                network_enforcement: NetworkEnforcement::None,`,
    `            Self::AllowHosts { hosts } => NetworkFields {
                network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
                network_enforcement: NetworkEnforcement::Wfp,`,
  ),
  true,
));

// ④ ★★ Unknown 当作已强制
results.push(scenario(
  '④ ★★ Unknown 当作已强制',
  (t) => t.replace(
    `    pub fn should_install_wfp(&self) -> bool {
        matches!(self, Self::Wfp)
    }`,
    `    pub fn should_install_wfp(&self) -> bool {
        matches!(self, Self::Wfp | Self::Unknown)
    }`,
  ),
  true,
));

// ⑤ ★ 无强制时解释不警告
results.push(scenario(
  '⑤ ★ 未强制时的解释不警告（掩盖风险）',
  (t) => t.replace(
    `            Self::DeniedButNotEnforced => {
                "⚠️ 网络访问**意图**被禁止，但**没有强制机制**（WFP 未安装）—— \\
                 命令实际上仍可访问网络。"
                    .to_string()
            }`,
    `            Self::DeniedButNotEnforced => "网络访问已被禁止".to_string(),`,
  ),
  true,
));

// ⑥ ★ 不兼容 bool（只接受字符串）
results.push(scenario(
  '⑥ ★ 不兼容 bool 形式（只接受字符串）',
  (t) => t.replace(
    `            serde_json::Value::Bool(b) => Ok(Self(if b {
                NetworkAccess::Enabled
            } else {
                NetworkAccess::Restricted
            })),`,
    `            serde_json::Value::Bool(b) => Err(D::Error::custom(format!(
                "不接受布尔形式: {b}"
            ))),`,
  ),
  true,
));

// ⑦ ★ 未知字符串静默默认
results.push(scenario(
  '⑦ ★ 未知字符串静默默认为 Restricted',
  (t) => t.replace(
    `                other => Err(D::Error::custom(format!(
                    "network_access 字符串必须是 \\"enabled\\" 或 \\"restricted\\"，实际 {other:?}"
                ))),`,
    `                _other => Ok(Self(NetworkAccess::Restricted)),`,
  ),
  true,
));

// ⑧ ★★ 旧 policy 默认允许网络（安全方向错误）
results.push(scenario(
  '⑧ ★★ 旧 policy 默认允许网络（安全方向错误）',
  (t) => t.replace(
    `impl Default for FlexibleNetworkAccess {
    fn default() -> Self {
        Self(NetworkAccess::Restricted)
    }
}`,
    `impl Default for FlexibleNetworkAccess {
    fn default() -> Self {
        Self(NetworkAccess::Enabled)
    }
}`,
  ),
  true,
));

// ⑨ ★ 空 allow_hosts 不省略（序列化噪音）
results.push(scenario(
  '⑨ ★ 空 allow_hosts 也序列化（不省略）',
  (t) => t.replace(
    `    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub network_allow_hosts: Vec<String>,

    /// 网络代理的 restricting SID。`,
    `    #[serde(default)]
    pub network_allow_hosts: Vec<String>,

    /// 网络代理的 restricting SID。`,
  ),
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! Y3：', '//! Y3（注释改了）：'),
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('9 个破坏断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
