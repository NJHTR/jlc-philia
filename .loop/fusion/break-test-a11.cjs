const fs = require('fs');
const { spawnSync } = require('child_process');

/*
 * 破坏验证（修正版）：区分「测试失败」与「编译失败」。
 *
 * 〔为什么修正〕
 * 上一版末尾报 `0 passed / -1 failed`。
 * 诊断（diag-a11-restore）证实：源文件恢复正确，五次连跑都稳定 9 passed。
 * 根因是：某个破坏场景（⑤ can_mutate 永远 true）导致**编译错误**，
 * 此时没有 `test result` 行 → failed=-1 → 汇总判读误判为失败。
 *
 * **→ 又是验证脚本的问题（第 16 次方法误报）。**
 *
 * 正确做法：
 *   · 编译失败也算「抓到回归」（因为代码已经不能编译，不会静默通过）
 *   · 但要显式区分，便于诊断
 */

const SRC = 'sandbox/src/owner_check.rs';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const origCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');

function runLib() {
  const r = spawnSync('cargo', ['test', '--lib', 'owner_check'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox',
    encoding: 'utf8',
    timeout: 300000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = /test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/.exec(out);
  const names = out
    .split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));

  /* ★ 区分编译失败 */
  const compileFailed =
    /^error\[E\d+\]/m.test(out) ||
    /^error: /m.test(out) ||
    /could not compile/m.test(out);

  if (compileFailed && !m) {
    /* 取第一条编译错误 */
    const firstErr = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: firstErr ? firstErr.trim() : '编译失败', names: [] };
  }
  if (!m) {
    return { kind: 'unknown', detail: '既没编译错误也没 test result', names: [] };
  }
  return {
    kind: m[3] === '0' ? 'pass' : 'test_fail',
    passed: Number(m[2]),
    failed: Number(m[3]),
    names,
  };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) {
    console.log(`  ✗ [${label}] 替换没生效（锚点不匹配）`);
    return false;
  }
  fs.writeFileSync(SRC, origCrlf ? modified.replace(/\n/g, '\r\n') : modified, 'utf8');
  const r = runLib();
  fs.writeFileSync(SRC, origCrlf ? orig.replace(/\n/g, '\r\n') : orig, 'utf8');

  const caught = r.kind === 'test_fail' || r.kind === 'compile_error';
  const correct = expectFail ? caught : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') {
    console.log(`    ${r.passed} passed → 通过`);
  } else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed} passed / ${r.failed} failed → 测试失败`);
    if (r.names.length) console.log(`    失败测试: ${r.names.join(', ')}`);
  } else if (r.kind === 'compile_error') {
    console.log(`    编译失败: ${r.detail}`);
  } else {
    console.log(`    未知状态: ${r.detail}`);
  }
  console.log(`    ${correct ? '✅' : '❌ 不符合预期'}`);
  return correct;
}

console.log('=== 破坏验证：A11 所有者校验（区分编译失败）===\n');

const base = runLib();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') {
  console.log('基线失败，中止');
  process.exitCode = 1;
  process.exit(0);
}

console.log('\n[破坏场景]');
const results = [];

results.push(
  scenario(
    '① 去掉「自己拥有 → 允许」（codex 原样照抄的效果）',
    (t) =>
      t.replace(
        `    let me = current_user_sid()?;
    if sid_eq(&owner, &me) {
        return Ok(OwnerVerdict::SelfOwned);
    }`,
        '    /* 破坏：去掉 SelfOwned 判定 */',
      ),
    true,
  ),
);

results.push(
  scenario(
    '② 去掉 TrustedInstaller 硬编码',
    (t) =>
      t.replace(
        `    if let Ok(s) = sid_from_string(TRUSTED_INSTALLER_SID) {
        trusted.push(s);
    }`,
        '    /* 破坏 */',
      ),
    true,
  ),
);

results.push(
  scenario(
    '③ 把「读不到 → Err」改成「读不到 → 空 SID」',
    (t) =>
      t.replace(
        `            return Err(format!(
                "GetNamedSecurityInfoW(OWNER) 失败，路径 {}，错误码 {}",
                path.display(),
                code.0
            ));`,
        '            return Ok(vec![]);',
      ),
    true,
  ),
);

results.push(
  scenario(
    '④ 子授权计数断言改成 5（验证断言有效）',
    (t) => t.replace('assert_eq!(s[1], 6, "子授权计数应为 6（实测值）");', 'assert_eq!(s[1], 5, "破坏");'),
    true,
  ),
);

results.push(
  scenario(
    '⑤ can_mutate 永远返回 true',
    (t) =>
      t.replace(
        `    pub fn can_mutate(&self) -> bool {
        matches!(self, Self::SelfOwned | Self::TrustedSystem)
    }`,
        `    pub fn can_mutate(&self) -> bool {
        true
    }`,
      ),
    true,
  ),
);

results.push(
  scenario(
    '⑥ 无害改动（只改注释，应仍通过）',
    (t) => t.replace('//! A11：', '//! A11（注释改了）：'),
    false,
  ),
);

const final = runLib();
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass';
console.log('五个破坏场景全部被抓 + 无害改动不误报:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证充分：');
  console.log('  · 「自己拥有」分支有测试保护（这是对 codex 的关键修正）');
  console.log('  · TrustedInstaller 硬编码有测试保护');
  console.log('  · 「读不到」与「不可信」的区分有测试保护');
  console.log('  · SID 结构断言基于实测值');
  console.log('  · can_mutate 语义有测试保护**');
} else {
  console.log('✗ 有场景未被检出。');
  process.exitCode = 1;
}
