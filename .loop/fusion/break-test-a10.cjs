const fs = require('fs');
const { spawnSync } = require('child_process');

/*
 * 破坏验证（第 3 版）：分别跑 --lib 与 --test。
 *
 * 〔为什么第 2 版失败〕
 * 我用了 `cargo test --release no_reparse` —— 那个 filter 只匹配**测试名**含 no_reparse 的，
 * lib 单测名是 `no_reparse::tests::reject_ads`（含），
 * 集成测试名是 `rejects_junction_in_parent_chain`（**不含** no_reparse）
 * → 集成测试被过滤掉了。
 *
 * **→ 又是验证脚本本身的问题（第 15 次方法误报）。**
 *
 * 正确做法：显式跑两个目标。
 */

const SRC = 'sandbox/src/no_reparse.rs';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const origCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');

function runTarget(args) {
  const r = spawnSync('cargo', ['test', ...args], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox',
    encoding: 'utf8',
    timeout: 300000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const results = [...out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)];
  let passed = 0;
  let failed = 0;
  for (const m of results) {
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  const names = out
    .split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));
  return { passed, failed, names, out };
}

/** 跑 lib + integration，返回汇总 */
function runAll() {
  const lib = runTarget(['--lib']);
  const integ = runTarget(['--test', 'no_reparse']);
  return {
    passed: lib.passed + integ.passed,
    failed: lib.failed + integ.failed,
    libPassed: lib.passed,
    integPassed: integ.passed,
    names: [...lib.names, ...integ.names],
    ok: lib.failed === 0 && integ.failed === 0 && lib.passed > 0 && integ.passed > 0,
  };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) {
    console.log(`  ✗ [${label}] 替换没生效（锚点不匹配）`);
    return false;
  }
  fs.writeFileSync(SRC, origCrlf ? modified.replace(/\n/g, '\r\n') : modified, 'utf8');
  const r = runAll();
  fs.writeFileSync(SRC, origCrlf ? orig.replace(/\n/g, '\r\n') : orig, 'utf8');

  const caught = r.failed > 0;
  const correct = expectFail ? caught : !caught;
  console.log(`  [${label}]`);
  console.log(`    lib ${r.libPassed} + integ ${r.integPassed}，失败 ${r.failed} → ${caught ? '抓到' : '未抓到'}`);
  if (r.names.length) console.log(`    失败测试: ${r.names.join(', ')}`);
  console.log(`    ${correct ? '✅' : '❌ 不符合预期（应' + (expectFail ? '失败' : '通过') + '）'}`);
  return correct;
}

console.log('=== 破坏验证：A10（lib 单测 + 集成测试分别跑）===\n');

const base = runAll();
console.log(`[基线] lib ${base.libPassed} + integ ${base.integPassed}，失败 ${base.failed} → ${base.ok ? '✅' : '❌'}`);
if (!base.ok) {
  console.log('基线失败（注意：集成测试需要能创建 junction），中止');
  process.exitCode = 1;
  process.exit(0);
}

console.log('\n[破坏场景]');
const results = [];

/* ① 去掉 OBJ_DONT_REPARSE → **集成测试**必须失败 */
results.push(
  scenario(
    '① 去掉 OBJ_DONT_REPARSE（应被集成测试抓到）',
    (t) =>
      t.replace(
        'attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,',
        'attributes: OBJ_CASE_INSENSITIVE,',
      ),
    true,
  ),
);

/* ② 去掉 ADS 检查 → **单测**必须失败 */
results.push(
  scenario(
    '② 去掉 ADS（含冒号）检查（应被单测抓到）',
    (t) =>
      t.replace(
        "Component::Normal(name) if !name.to_string_lossy().contains(':') => {}",
        "Component::Normal(name) if true => { let _ = name; }",
      ),
    true,
  ),
);

/* ③ 去掉绝对路径检查 → **单测**必须失败 */
results.push(
  scenario(
    '③ 去掉「必须绝对路径」检查（应被单测抓到）',
    (t) =>
      t.replace(
        'if !path.is_absolute() {\n        return Err(format!("路径必须是绝对路径: {}", path.display()));\n    }',
        '/* 破坏 */',
      ),
    true,
  ),
);

/* ④ 去掉 is_disk_volume 编号校验 → **单测**必须失败 */
results.push(
  scenario(
    '④ 去掉 is_disk_volume 编号校验（应被单测抓到）',
    (t) => t.replace('&& !number.is_empty()', ''),
    true,
  ),
);

/* ⑤ 去掉 UNC 前缀检查 → **单测**必须失败 */
results.push(
  scenario(
    '⑤ 去掉「必须是本地盘符」检查（应被单测抓到）',
    (t) =>
      t.replace(
        'if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) => {}',
        'if true => {}',
      ),
    true,
  ),
);

/* ⑥ 无害改动 → 必须仍通过 */
results.push(
  scenario(
    '⑥ 无害改动（只改注释，应仍通过）',
    (t) => t.replace('//! 无 reparse 的路径打开', '//! 无 reparse 的路径打开（注释改了）'),
    false,
  ),
);

const final = runAll();
console.log(`\n[恢复后] lib ${final.libPassed} + integ ${final.integPassed}，失败 ${final.failed} → ${final.ok ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.ok;
console.log('五个安全属性的破坏全部被抓 + 无害改动仍通过:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证充分：');
  console.log('  · OBJ_DONT_REPARSE 的回归由集成测试捕获（真实 junction）');
  console.log('  · 四个路径校验的回归由单测捕获');
  console.log('  · 无害改动不误报**');
} else {
  console.log('✗ 有场景未被正确检出。');
  process.exitCode = 1;
}
