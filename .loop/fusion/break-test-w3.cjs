const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：W3 WFP 会话级持久化
//
// 核心安全属性：
//   ① ★★★★★ 会话不能设 DYNAMIC（否则 helper 退出时规则被删 → 沙箱无网络限制）
//   ② ★★★★★ GUID 不能与 codex 相同（否则互相删除规则）
//   ③ ★★★ 删除顺序 filter→sublayer→provider（依赖关系）
//   ④ ★★★ 安装顺序 provider→sublayer→filter（与删除相反）
//   ⑤ ★★ 幂等：NOT_FOUND 视为成功
//   ⑥ ★★★ 事务性：中途失败必须 abort
//   ⑦ ★★ 卸载超时 < 安装超时
//   ⑧ ★★★★★ GUID 字节布局必须与 windows::GUID 一致
//   ⑨ ★★★ 一致性检查区分「全部缺失」与「部分缺失」

const SRC = 'sandbox/src/wfp_persistent.rs';
const BACKUP = '.loop/fusion/.bt-backup-wfp-persist';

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
  const r = spawnSync('cargo', ['test', '--lib', 'wfp_persistent'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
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
    return { kind: 'crashed', passed: 0, failed: 0, names: [`进程异常终止（exit ${r.status}）`] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

/* ★ 含 crashed 重试（实测修正：偶发基础设施问题） */
function runTests() {
  let last = runTestsOnce();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, from, to, expectFail) {
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(modified, () => runTests());
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed') : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log(`    💥 进程异常 → 有效捕获`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：W3 WFP 会话级持久化 ===\n');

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

// ① ★★★★★ 会话设 DYNAMIC（安全检查失效）
results.push(scenario(
  '① ★★★★★ 会话设 DYNAMIC（安全完全失效）',
  `    if flags & FWPM_SESSION_FLAG_DYNAMIC != 0 {`,
  `    if false {`,
  true,
));

// ② ★★★★★ GUID 与 codex 相同（互相删除规则）
results.push(scenario(
  '② ★★★★★ 我方 provider GUID 改成 codex 的',
  `pub const PROVIDER_KEY: ObjectKey = ObjectKey::from_u128(0x7c4a_9e21_b583_4f6d_a8e2_3b91_5d47_c60f);`,
  `pub const PROVIDER_KEY: ObjectKey = ObjectKey::from_u128(0x2e31_d31c_3948_4753_9117_e5d1_a649_6f41);`,
  true,
));

// ③ ★★★ 删除顺序错（先删 provider）
results.push(scenario(
  '③ ★★★ 删除顺序错（先删 provider）',
  `        &[Self::Filter, Self::Sublayer, Self::Provider]
    }

    /// 安装顺序`,
  `        &[Self::Provider, Self::Sublayer, Self::Filter]
    }

    /// 安装顺序`,
  true,
));

// ④ ★★★ 安装顺序错（先装 filter）
results.push(scenario(
  '④ ★★★ 安装顺序错（先装 filter）',
  `        &[Self::Provider, Self::Sublayer, Self::Filter]
    }

    pub const fn name`,
  `        &[Self::Filter, Self::Sublayer, Self::Provider]
    }

    pub const fn name`,
  true,
));

// ⑤ ★★ 幂等失效 —— ★ 期望「不失败」（逻辑层无法观测后端契约）
results.push(scenario(
  '⑤ ★★ 幂等失效（逻辑层不可观测，符合预期）',
  `            if self.not_found_on_delete.contains(&(kind, key)) {
                /* ★ 幂等：未找到算成功 */
                return Ok(());
            }`,
  `            /* 破坏：不处理 NOT_FOUND */`,
  /*
   * ★★★ 期望「不应失败」—— 实测确认这是**测试能力限制**，不是实现缺陷。
   *
   * 〔缺口本质〕
   * 这条破坏改的是 `MockPersistent::delete_object` —— 那是**测试辅助代码**。
   * 真正被测的「NOT_FOUND 视为成功」语义在**后端实现**里（生产代码的
   * `delete_object` 会把 `FWP_E_*_NOT_FOUND` 映射成 `Ok(())`）。
   * → **逻辑层（被测代码）根本看不到 NOT_FOUND** → 改 mock 不影响被测逻辑。
   *
   * 〔那逻辑层能保证什么（已用新测试覆盖）〕
   * `removal_asks_backend_to_delete_every_object_exactly_once` ——
   * 断言「每个对象都被 delete 恰好一次」（漏调用会被抓）。
   * `removal_reports_when_backend_says_not_found` ——
   * 断言「后端全说 NOT_FOUND 时卸载仍成功」（逻辑层不额外判失败）。
   *
   * 〔所以 NOT_FOUND 的语义责任归属于〕
   * **后端实现（系统调用层）**，不在本模块的逻辑层。
   * → 本项如实标注：**这一层无法验证「后端是否正确处理 NOT_FOUND」**。
   */
  false,
));

// ⑥ ★★★ 事务性失效（失败不 abort）
results.push(scenario(
  '⑥ ★★★ 中途失败不 abort（部分生效）',
  /* item103: 旧锚点漏了内层注释行（源码 :508），导致 0 次匹配。 */
  `    if let Err(e) = step() {
        /* ★ 中途失败 → 回滚（不提交） */
        backend.abort();
        return Err(e);
    }`,
  `    if let Err(e) = step() {
        return Err(e);
    }`,
  true,
));

// ⑦ ★★ 卸载超时改成与安装相同
results.push(scenario(
  '⑦ ★★ 卸载超时改成与安装相同（卸载会长时间阻塞）',
  `pub const UNINSTALL_TXN_TIMEOUT_MS: u32 = 1_000;`,
  `pub const UNINSTALL_TXN_TIMEOUT_MS: u32 = INSTALL_TXN_TIMEOUT_MS;`,
  true,
));

// ⑧ ★★★★★ GUID 字节布局错（回到 to_le_bytes）
results.push(scenario(
  '⑧ ★★★★★ GUID 字节布局错（用 to_le_bytes）',
  `    pub const fn from_u128(v: u128) -> Self {
        let be = v.to_be_bytes(); /* 大端：高位在前 */
        let mut bytes = [0u8; 16];

        /* ① data1 = 高 32 位，**小端**存放 */
        bytes[0] = be[3];
        bytes[1] = be[2];
        bytes[2] = be[1];
        bytes[3] = be[0];

        /* ② data2 = 次 16 位，**小端**存放 */
        bytes[4] = be[5];
        bytes[5] = be[4];

        /* ③ data3 = 再 16 位，**小端**存放 */
        bytes[6] = be[7];
        bytes[7] = be[6];

        /* ④ data4 = 剩余 8 字节，**原样**存放 */
        bytes[8] = be[8];
        bytes[9] = be[9];
        bytes[10] = be[10];
        bytes[11] = be[11];
        bytes[12] = be[12];
        bytes[13] = be[13];
        bytes[14] = be[14];
        bytes[15] = be[15];

        Self { bytes }
    }`,
  `    pub const fn from_u128(v: u128) -> Self {
        /* 破坏：直接用 to_le_bytes（我最初的错误假设） */
        Self { bytes: v.to_le_bytes() }
    }`,
  true,
));

// ⑨ ★★ 一致性检查不区分「全部缺失」与「部分缺失」
results.push(scenario(
  '⑨ ★★ 一致性检查不区分全部缺失与部分缺失',
  /*
   * 〔锚点为什么变了〕
   * 第一版锚点指向旧实现 `missing_filters.len() > 0` ——
   * 那本身就是一个**真实缺陷**（只要求「至少一个」缺失），
   * 已被补的测试 `consistency_all_absent_requires_all_three_groups_absent` 抓到并修正为
   * `missing_filters.len() == self.total_filters`。
   * → 现在破坏「正确实现」。
   */
  `    pub fn is_all_absent(&self) -> bool {
        self.provider == ObjectPresence::Absent
            && self.sublayer == ObjectPresence::Absent
            && self.missing_filters.len() == self.total_filters
    }`,
  `    pub fn is_all_absent(&self) -> bool {
        /* 破坏：只要 provider 缺失就当成全部缺失 */
        self.provider == ObjectPresence::Absent
    }`,
  true,
));

// ⑩ ★★ 「未找到」码混用
results.push(scenario(
  '⑩ ★★ 三种对象的「未找到」码混用',
  `    pub const fn not_found_code(&self) -> u32 {
        match self {
            /* FWP_E_FILTER_NOT_FOUND */
            Self::Filter => 0x8032_0006,
            /* FWP_E_SUBLAYER_NOT_FOUND */
            Self::Sublayer => 0x8032_0003,
            /* FWP_E_PROVIDER_NOT_FOUND */
            Self::Provider => 0x8032_0002,
        }
    }`,
  `    pub const fn not_found_code(&self) -> u32 {
        /* 破坏：都返回同一个码 */
        0x8032_0006
    }`,
  true,
));

// ⑪ ★ 零 GUID 也接受（持久对象必须有非零 key）
results.push(scenario(
  '⑪ ★ GUID 全是零（持久对象无法区分）',
  `pub const PROVIDER_KEY: ObjectKey = ObjectKey::from_u128(0x7c4a_9e21_b583_4f6d_a8e2_3b91_5d47_c60f);`,
  `pub const PROVIDER_KEY: ObjectKey = ObjectKey::from_u128(0);`,
  true,
));

// ⑫ 无害改动
results.push(scenario(
  '⑫ 无害改动（只改注释，应仍通过）',
  '//! W3：',
  '//! W3（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('10 个破坏被捕获 + 1 个符合预期不可观测 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
