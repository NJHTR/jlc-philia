const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I6 retained logons
//
// 核心安全属性（两个失败方向都不能错）：
//   ① ★★★★★ 不能漏识别（把自己的登录也停了 → 卸载中断）
//   ② ★★★★★ 不能多识别（把别人的登录当成自己的 → 删账号失败）
//   ③ ★★★ 非沙箱账号的 SID 必须被拒
//   ④ ★★ 重复 SID 必须被拒
//   ⑤ ★★ 句柄无效必须被拒（LUID 可能已回收）
//   ⑥ ★ 数量上限 2
//   ⑦ ★ LUID 精确匹配（不是前缀）
//   ⑧ ★ LUID 字节布局 LowPart 在前

const SRC = 'sandbox/src/retained_logons.rs';
const BACKUP = '.loop/fusion/.bt-backup-retained';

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
  const r = spawnSync('cargo', ['test', '--lib', 'retained_logons'], {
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
    /* ★ panic="abort" → 断言失败可能不产生 test result → 归为 crashed（有效捕获） */
    return { kind: 'crashed', passed: 0, failed: 0, names: [`进程异常终止（exit ${r.status}）`] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

/*
 * ★★★ 重试策略（实测修正）。
 *
 * 〔为什么对 crashed 也重试〕
 * 「没有 test result 输出」可能是**偶发基础设施问题**
 * （rustc 偶发崩溃 / cargo 增量编译异常 / 磁盘瞬时干扰）。
 *
 * 真崩溃是**确定性**的 → 重试多少次都一样崩 → 不会被掩盖。
 * 偶发噪声 → 重试后通过 → 不会被误判。
 *
 * 〔最多 3 次〕
 * 1 次足够排除大部分偶发；3 次确保稳定性。
 */
function runTests() {
  let last = runTestsOnce();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    /* crashed / hang / suspect：重试 */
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

console.log('=== 破坏验证：I6 retained logons ===\n');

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

// ① ★★★★★ contains 总是 true（多识别：把所有进程都当成自己的 → 不停 → 删账号失败）
results.push(scenario(
  '① ★★★★★ contains 总是 true（多识别，删账号失败）',
  `    pub fn contains(&self, id: AuthId) -> bool {
        self.logins.iter().any(|r| r.auth_id == id)
    }`,
  `    pub fn contains(&self, _id: AuthId) -> bool {
        /* 破坏：总是 true → 把所有进程都当成自己的 → 不停 */
        true
    }`,
  true,
));

// ② ★★★★★ contains 总是 false（漏识别：把自己的登录也停了 → 卸载中断）
results.push(scenario(
  '② ★★★★★ contains 总是 false（漏识别，卸载中断）',
  `    pub fn contains(&self, id: AuthId) -> bool {
        self.logins.iter().any(|r| r.auth_id == id)
    }`,
  `    pub fn contains(&self, _id: AuthId) -> bool {
        /* 破坏：总是 false → 把自己的登录也停了 */
        false
    }`,
  true,
));

// ③ ★★★ 非沙箱账号的 SID 不校验（把别人的登录当成自己的）
results.push(scenario(
  '③ ★★★ 非沙箱账号 SID 不校验',
  `            if !managed_sids.iter().any(|m| m == &cand.sid) {
                return Err(format!(
                    "★★★ 清理令牌的身份不是受管沙箱账号：{} —— \\
                     拒绝保留（否则该停的没停，删账号会失败）",
                    cand.sid
                ));
            }`,
  `            /* 破坏：不校验 SID 是否受管 */`,
  true,
));

// ④ ★★ 重复 SID 不校验
results.push(scenario(
  '④ ★★ 重复 SID 不校验',
  `            if retained.logins.iter().any(|r| r.sid == cand.sid) {
                return Err(format!(
                    "★★ 重复的账号 SID：{} —— 同一账号只保留一个登录即可",
                    cand.sid
                ));
            }`,
  `            /* 破坏：不校验重复 */`,
  true,
));

// ⑤ ★★★ 句柄无效不校验（LUID 可能已回收）
results.push(scenario(
  '⑤ ★★★ 令牌句柄无效时不校验',
  `            if !cand.token_held {
                return Err(format!(
                    "★★★ 账号 {} 的令牌句柄无效 —— \\
                     无法保证 LUID 不被回收（比对结果不可信）",
                    cand.sid
                ));
            }`,
  `            /* 破坏：不校验句柄 */`,
  true,
));

// ⑥ ★ 数量上限不校验
results.push(scenario(
  '⑥ ★ 数量上限不校验',
  `        if candidates.len() > MAX_RETAINED_LOGONS {`,
  `        if false {`,
  true,
));

// ⑦ ★ LUID 只比 LowPart（不精确）
results.push(scenario(
  '⑦ ★ LUID 只比 LowPart（不精确匹配）',
  `        self.logins.iter().any(|r| r.auth_id == id)`,
  `        self.logins.iter().any(|r| r.auth_id.low == id.low)`,
  true,
));

// ⑧ ★ LUID 字节布局 HighPart 在前（ABI 错误）
results.push(scenario(
  '⑧ ★ LUID 字节布局 HighPart 在前（ABI 错误）',
  `        let mut out = [0u8; 8];
        out[0..4].copy_from_slice(&self.low.to_le_bytes());
        out[4..8].copy_from_slice(&self.high.to_le_bytes());
        out`,
  `        let mut out = [0u8; 8];
        out[0..4].copy_from_slice(&self.high.to_le_bytes());
        out[4..8].copy_from_slice(&self.low.to_le_bytes());
        out`,
  true,
));

// ⑨ ★ 停进程判定忽略 SID（会停别人的进程）
results.push(scenario(
  '⑨ ★ 停进程判定忽略 SID（会停别人的进程）',
  `    if !managed_sids.iter().any(|m| m == &proc.sid) {
        return StopDecision::SkipNotSandbox;
    }`,
  `    /* 破坏：不检查 SID */`,
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  '//! I6：',
  '//! I6（注释改了）：',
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
