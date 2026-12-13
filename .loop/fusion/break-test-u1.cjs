const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：U1 卸载全流程
//
// 核心安全属性：
//   ① ★★★★★ 不能短路（半卸载状态最危险）
//   ② ★★★★★ 条件删组：前面有失败 或 有保留登录 → 不删
//   ③ ★★ NotFound → 跳过（不是失败）
//   ④ ★★★ prepare 失败必须回滚
//   ⑤ ★★★ 回滚失败必须报告危险状态
//   ⑥ ★★★ 我方新增：撤 ACL 步骤必须存在且执行
//   ⑦ ★★ 报告全部失败（不只第一个）
//   ⑧ ★ 步骤顺序（撤ACL在删账号前、删组最后）
//   ⑨ ★ GrantedPaths 持久化（幂等/去重/畸形检测）

const SRC = 'sandbox/src/uninstall.rs';
const BACKUP = '.loop/fusion/.bt-backup-uninstall';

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
  const r = spawnSync('cargo', ['test', '--lib', 'uninstall'], {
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

console.log('=== 破坏验证：U1 卸载全流程 ===\n');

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

// ① ★★★★★ 短路（遇到失败就返回）
results.push(scenario(
  '① ★★★★★ 短路（遇失败即返回，半卸载）',
  `        for step in UninstallStep::ordered() {`,
  `        for step in UninstallStep::ordered() {
            if !report.is_success() {
                /* 破坏：短路 */
                break;
            }`,
  true,
));

// ② ★★★★★ 条件删组失效（总是删组）
results.push(scenario(
  '② ★★★★★ 总是删组（忽略保留登录与失败）',
  `        if failures_before_group {
            return false;
        }`,
  `        if false {
            return false;
        }`,
  true,
));

// ③ ★★★★★ 条件删组失效（从不删组）
results.push(scenario(
  '③ ★★★★★ 从不删组（条件恒 false）',
  `        !self
            .retained_sids
            .iter()
            .any(|r| self.managed_sids.contains(r))`,
  `        false`,
  true,
));

// ④ ★★ NotFound 当成失败
results.push(scenario(
  '④ ★★ NotFound 当成失败',
  `        Err(e) if e == NOT_FOUND && step.is_directory_step() => {
            /* ★ codex :130：NotFound → 跳过，不是错误 */
            StepOutcome::Skipped {
                reason: "not found".to_string(),
            }
        }`,
  `        Err(e) if false && e == NOT_FOUND => {
            StepOutcome::Skipped {
                reason: "not found".to_string(),
            }
        }`,
  true,
));

// ⑤ ★★ 非目录步骤的 NotFound 也跳过
results.push(scenario(
  '⑤ ★★ 非目录步骤的 NotFound 也跳过',
  `        Err(e) if e == NOT_FOUND && step.is_directory_step() => {`,
  `        Err(e) if e == NOT_FOUND => {`,
  true,
));

// ⑥ ★★★ prepare 失败不回滚
results.push(scenario(
  '⑥ ★★★ prepare 失败不回滚（账号留在禁用状态）',
  `        let rollback = match backend.restore_users() {
            Ok(()) => RollbackResult::Restored,
            Err(r) => RollbackResult::RestoreFailed { message: r },
        };`,
  `        let rollback = RollbackResult::Restored;`,
  true,
));

// ⑦ ★★★ 回滚失败报告成已恢复（掩盖危险状态）
results.push(scenario(
  '⑦ ★★★ 回滚失败报告成成功（掩盖危险状态）',
  `            Err(r) => RollbackResult::RestoreFailed { message: r },`,
  `            Err(_r) => RollbackResult::Restored,`,
  true,
));

// ⑧ ★★★ 撤 ACL 步骤缺失（我方核心补充）
results.push(scenario(
  '⑧ ★★★ 撤 ACL 步骤缺失（我方核心补充）',
  `            Self::RevokeAclGrants,
            Self::RemoveUsers,`,
  `            Self::RemoveUsers,`,
  true,
));

// ⑨ ★ 撤 ACL 顺序错（在删账号之后）
results.push(scenario(
  '⑨ ★ 撤 ACL 排在删账号之后（顺序错）',
  `            Self::UnhideUsers,
            Self::RevokeAclGrants,
            Self::RemoveUsers,`,
  `            Self::UnhideUsers,
            Self::RemoveUsers,
            Self::RevokeAclGrants,`,
  true,
));

// ⑩ ★ 报告只记第一个失败
results.push(scenario(
  '⑩ ★ 报告只记第一个失败',
  `    pub fn failures(&self) -> Vec<(UninstallStep, String)> {
        self.steps
            .iter()
            .filter_map(|(step, outcome)| match outcome {
                StepOutcome::Failed { message } => Some((*step, message.clone())),
                _ => None,
            })
            .collect()
    }`,
  `    pub fn failures(&self) -> Vec<(UninstallStep, String)> {
        self.steps
            .iter()
            .filter_map(|(step, outcome)| match outcome {
                StepOutcome::Failed { message } => Some((*step, message.clone())),
                _ => None,
            })
            .take(1)
            .collect()
    }`,
  true,
));

// ⑪ ★ GrantedPaths 不幂等（重复记录）
results.push(scenario(
  '⑪ ★ GrantedPaths 不幂等（重复记录）',
  `        if !self.records.iter().any(|r| {
            r.path == record.path
                && r.capability_sid == record.capability_sid
                && r.kind == record.kind
        }) {
            self.records.push(record);
        }`,
  `        self.records.push(record);`,
  true,
));

// ⑫ ★ GrantedPaths 畸形当空
results.push(scenario(
  '⑫ ★ GrantedPaths 畸形当空（掩盖损坏）',
  `        serde_json::from_slice(&bytes)
            .map_err(|e| format!("解析 {} 失败: {e}", path.display()))`,
  `        Ok(serde_json::from_slice(&bytes).unwrap_or_default())`,
  true,
));

// ⑬ 无害改动
results.push(scenario(
  '⑬ 无害改动（只改注释，应仍通过）',
  '//! U1：',
  '//! U1（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('12 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
