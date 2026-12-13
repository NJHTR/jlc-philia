const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：A8 ACL 授权生命周期
//
// 核心安全属性：
//   ① ★★★ null DACL 绝不能撤销（语义反转成全员拒绝）
//   ② ★★★ AceCount 未变时不写回（避免继承 ACE 传播到子对象）
//   ③ ★★ 已有写权限时跳过 DACL 重写（codex 快速路径）
//   ④ ★★★ 先记录再授予（授予失败也要记录，防泄漏）
//   ⑤ ★★ dispose 不撤销「本来就有」的 ACE（那是别人的授权）
//   ⑥ ★★ dispose 保留 standing、撤销 revocable
//   ⑦ ★ 失败聚合（不因第一个失败而中止）
//   ⑧ ★ precheck 顺序：根 → reparse → owner

const SRC = 'sandbox/src/acl_grant.rs';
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
  const r = spawnSync('cargo', ['test', '--lib', 'acl_grant'], {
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

console.log('=== 破坏验证：A8 ACL 授权生命周期 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① null DACL 也撤销
results.push(scenario(
  '① null DACL 也撤销（语义反转陷阱）',
  (t) => t.replace(
    `                    match state {
                        DaclState::Null => {
                            /* null DACL → 一定跳过（语义反转风险） */
                            continue;
                        }`,
    `                    match state {
                        DaclState::Null => {
                            /* 破坏：null DACL 也撤销 */
                            let _ = backend.write_revoke_ace(&g.path, &self.write_sid);
                            continue;
                        }`,
  ),
  true,
));

// ② decide_revoke 的 AceCount 未变时写回
results.push(scenario(
  '② AceCount 未变时也写回（会传播继承）',
  (t) => t.replace(
    `            if ace_count_after == *ace_count {
                RevokeDecision::SkipUnchangedAcl
            } else {
                RevokeDecision::WriteBack
            }`,
    `            RevokeDecision::WriteBack`,
  ),
  true,
));

// ③ decide_grant 不跳过已授权
results.push(scenario(
  '③ 已授权时仍写 DACL（去掉快速路径）',
  (t) => t.replace(
    `        DaclState::Present {
            has_write_allow: true,
            ..
        } => GrantDecision::SkipAlreadyGranted,`,
    `        DaclState::Present {
            has_write_allow: true,
            ..
        } => GrantDecision::WriteDacl,`,
  ),
  true,
));

// ④ 先授予再记录（顺序反转）
results.push(scenario(
  '④ 先授予再记录（顺序反转）',
  (t) => {
    /* 把 backend.write_allow_ace 调用移到记录之前 —— 用「记录放在授予之后」模拟 */
    const oldBlock = `        /* ④ 记录内存态 */
        let record = GrantedPath {
            path: path.to_path_buf(),
            standing,
            added: outcome == GrantOutcome::Added,
        };
        self.seen.insert(key);
        if standing {
            self.standing.push(record);
        } else {
            self.revocable.push(record);
        }

        /* ⑤ 授予（已在集合里跳过） */
        if decision == GrantDecision::SkipAlreadyGranted {
            return Ok(GrantOutcome::AlreadyPresent);
        }

        backend.write_allow_ace(path, &self.write_sid)?;
        Ok(GrantOutcome::Added)`;
    const newBlock = `        /* 破坏：先授予 */
        if decision != GrantDecision::SkipAlreadyGranted {
            backend.write_allow_ace(path, &self.write_sid)?;
        }

        /* 破坏：授予成功后才记录 —— 若授予失败，记录丢失 */
        let record = GrantedPath {
            path: path.to_path_buf(),
            standing,
            added: outcome == GrantOutcome::Added,
        };
        self.seen.insert(key);
        if standing {
            self.standing.push(record);
        } else {
            self.revocable.push(record);
        }
        Ok(outcome)`;
    return t.replace(oldBlock, newBlock);
  },
  true,
));

// ⑤ dispose 撤销「本来就有」的 ACE
results.push(scenario(
  '⑤ dispose 也撤销「本来就有」的 ACE',
  (t) => t.replace(
    `            /* 只撤销「本次真的加过」的 —— 若本来就有，不该撤（可能是别人的） */
            if !g.added {
                continue;
            }`,
    `            /* 破坏：不检查 added */`,
  ),
  true,
));

// ⑥ dispose 不区分 standing
results.push(scenario(
  '⑥ dispose 不保留 standing（全撤）',
  (t) => t.replace(
    '        let mut targets = self.revocable.clone();',
    '        let mut targets: Vec<GrantedPath> = self.revocable.iter().chain(self.standing.iter()).cloned().collect();',
  ),
  true,
));

// ⑦ 失败不聚合（遇第一个失败就返回）
results.push(scenario(
  '⑦ 遇第一个失败就中止（不聚合）',
  (t) => t.replace(
    `                            if let Err(e) = backend.write_revoke_ace(&g.path, &self.write_sid) {
                                failures.push(format!("撤销 {} 失败: {e}", g.path.display()));
                            }`,
    `                            if let Err(e) = backend.write_revoke_ace(&g.path, &self.write_sid) {
                                failures.push(format!("撤销 {} 失败: {e}", g.path.display()));
                                break;
                            }`,
  ),
  true,
));

// ⑧ precheck 顺序错（owner 先于根）
results.push(scenario(
  '⑧ precheck 顺序错（owner 先于根检查）',
  (t) => t.replace(
    `    if is_root {
        return PrecheckResult::IsFilesystemRoot;
    }
    if has_reparse {
        return PrecheckResult::HasReparseInChain;
    }
    if !owner_trusted {`,
    `    if !owner_trusted {
        return PrecheckResult::UntrustedOwner {
            owner: owner_sid.to_string(),
        };
    }
    if is_root {
        return PrecheckResult::IsFilesystemRoot;
    }
    if has_reparse {
        return PrecheckResult::HasReparseInChain;
    }
    if false {`,
  ),
  true,
));

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! A8：', '//! A8（注释改了）：'),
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
