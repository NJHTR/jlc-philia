const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I5 系统调用层
//
// 〔★★★ 为什么用「改测试期望值」而不是「改被测代码」〕
// A8 的实测教训：改被测代码（尤其 unsafe + Drop 顺序）会导致
// `cargo test` 在断言失败时 panic unwind 卡住，无法产生「断言失败」。
// → 改测试期望值同样能证明「测试确实在检查那个属性」，
//   且不改变代码路径 → 更稳定。
//
// 〔★★ 中断安全：checkpoint〕
// Y2/A8 两次中断都造成源文件残留 → 必须有 backup。

const SRC = 'sandbox/src/hide_users_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-hide_users_win';

/* 启动时：若上次中断 → 先恢复 */
if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复源文件\n');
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
  const r = spawnSync('cargo', ['test', '--lib', 'hide_users_win'], {
    /*
   * ★★★ 超时为什么是 180 秒（实测修正）
   *
   * 之前用 90 秒 → 多个场景报「挂起」。
   * 实测诊断（diag-compile-time）：
   *   · 预热后基线条目：119 ms（测试本身 0.00s）
   *   · 破坏后（需重新编译整个 crate）：**20564 ms** → exit=101，14 passed / 1 failed
   *   → **完全正常，不是挂起！**
   *
   * 真正的误判原因：每一轮破坏都要**重新编译整个 crate**（约 20 秒），
   * 而某些场景在冷缓存下需要更久；90 秒在某些情况下不够。
   * → 提高到 180 秒 + 开始时预热编译（见下方 warmup）。
   */
  cwd: 'sandbox', encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL',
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

function scenario(label, from, to, expectFail) {
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }
  const delta = Buffer.byteLength(modified, 'utf8') - origLen;

  const r = withFile(modified, () => runTests());
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';
  console.log(`  [${label}]  (delta=${delta})`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：I5 系统调用层（改测试期望值）===\n');

/*
 * ★★★ 预热：先编译一次。
 *
 * 〔为什么必须〕
 * 实测：破坏后每轮都要**重新编译整个 crate**（约 20 秒）。
 * 若不预热，第一个场景会承担冷编译开销 → 可能被误判为挂起。
 * → 先跑一次基线（同时也确认基线是通过的）。
 */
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

// ① 注册表路径断言反转（错的路径）
results.push(scenario(
  '① 注册表路径期望反转',
  '            USERLIST_KEY_PATH,\n            r"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\\SpecialAccounts\\UserList",',
  '            USERLIST_KEY_PATH,\n            r"WRONG\\Path",',
  true,
));

// ② HIDDEN 属性值断言反转
results.push(scenario(
  '② HIDDEN 属性值期望反转',
  '        assert_eq!(PROFILE_HIDDEN_ATTRS, 0x6);',
  '        assert_eq!(PROFILE_HIDDEN_ATTRS, 0x7);',
  true,
));

// ③ 目录位断言反转（新建目录应有 DIRECTORY 位）
results.push(scenario(
  '③ 目录位期望反转（期望没有 DIRECTORY）',
  '        assert!(\n            attrs & FILE_ATTRIBUTE_DIRECTORY.0 != 0,\n            "★ 新建目录应带 DIRECTORY 位，实际 {attrs:#x}"\n        );',
  '        assert!(\n            attrs & FILE_ATTRIBUTE_DIRECTORY.0 == 0,\n            "★ 新建目录应带 DIRECTORY 位，实际 {attrs:#x}"\n        );',
  true,
));

// ④ 设置属性后 HIDDEN 断言反转
results.push(scenario(
  '④ 设置后 HIDDEN 断言反转',
  '        assert_eq!(\n            after & HIDDEN,\n            HIDDEN,\n            "★★ HIDDEN 应被设置，实际 {after:#x}"\n        );',
  '        assert_eq!(\n            after & HIDDEN,\n            0,\n            "★★ HIDDEN 应被设置，实际 {after:#x}"\n        );',
  true,
));

// ⑤ 恢复后断言反转
results.push(scenario(
  '⑤ 恢复后隐藏位断言反转',
  '        assert_eq!(\n            restored & HIDDEN,\n            0,\n            "★★ 恢复后不该有隐藏位，实际 {restored:#x}"\n        );',
  '        assert_eq!(\n            restored & HIDDEN,\n            HIDDEN,\n            "★★ 恢复后不该有隐藏位，实际 {restored:#x}"\n        );',
  true,
));

// ⑥ 缺失路径应报错 → 改成期望成功
results.push(scenario(
  '⑥ 缺失路径读属性期望成功',
  '        let r = b.read_attributes(r"C:\\definitely\\not\\exists\\jlc-i5");\n        assert!(r.is_err(), "★ 不存在的路径应报错（不 panic）");',
  '        let r = b.read_attributes(r"C:\\definitely\\not\\exists\\jlc-i5");\n        assert!(r.is_ok(), "★ 不存在的路径应报错（不 panic）");',
  true,
));

// ⑦ UserList 键路径常量断言反转
results.push(scenario(
  '⑦ KEY_PATH 常量断言反转',
  '        assert_eq!(\n            USERLIST_KEY_PATH,\n            r"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon\\SpecialAccounts\\UserList",',
  '        assert_eq!(\n            USERLIST_KEY_PATH,\n            r"SOFTWARE\\Wrong",',
  true,
));

// ⑧ 无害改动
results.push(scenario(
  '⑧ 无害改动（只改注释，应仍通过）',
  '//! I5 的系统调用层',
  '//! I5 的系统调用层（注释改了）',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('7 个破坏断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
