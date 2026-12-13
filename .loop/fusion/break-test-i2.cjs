const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：I2 DPAPI
//
// 核心安全属性：
//   ① 必须带 CRYPTPROTECT_UI_FORBIDDEN（无 UI 上下文里否则挂起）
//   ② 机器级带 LOCAL_MACHINE，用户级不带
//   ③ 熵：错误熵必须解密失败（否则熵不起作用）
//   ④ SecretBytes 的 Debug 不能泄露密码
//   ⑤ 篡改 body 区必须解密失败（完整性校验）
//   ⑥ LocalFree 前清零（防明文残留）—— 无法通过测试捕获，见下
//   ⑦ 非法 blob 返回 Err 不 panic

const SRC = 'sandbox/src/dpapi_store.rs';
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
  const r = spawnSync('cargo', ['test', '--lib', 'dpapi_store'], {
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
  const r = withFile(modified, () => runTests());
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';
  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：I2 DPAPI ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① 去掉 UI_FORBIDDEN
results.push(scenario(
  '① 去掉 CRYPTPROTECT_UI_FORBIDDEN',
  (t) => t.replace(
    'DpapiScope::Machine => CRYPTPROTECT_UI_FORBIDDEN | CRYPTPROTECT_LOCAL_MACHINE,',
    'DpapiScope::Machine => CRYPTPROTECT_LOCAL_MACHINE,',
  ),
  true,
));

// ② 用户级也带上 LOCAL_MACHINE
results.push(scenario(
  '② 用户级也带 LOCAL_MACHINE',
  (t) => t.replace(
    'DpapiScope::User => CRYPTPROTECT_UI_FORBIDDEN,',
    'DpapiScope::User => CRYPTPROTECT_UI_FORBIDDEN | CRYPTPROTECT_LOCAL_MACHINE,',
  ),
  true,
));

// ③ 熵不参与加密（忽略 entropy 参数）
results.push(scenario(
  '③ 加密时忽略熵（等于无熵）',
  (t) => t.replace(
    '    let mut entropy_blob = entropy.map(make_blob);\n    let entropy_opt: Option<*const CRYPT_INTEGER_BLOB> = entropy_blob.as_ref().map(|b| b as *const _);',
    '    let mut entropy_blob: Option<CRYPT_INTEGER_BLOB> = None;\n    let entropy_opt: Option<*const CRYPT_INTEGER_BLOB> = None;',
  ),
  true,
));

// ④ 熵派生忽略账号名（所有账号同一熵）
results.push(scenario(
  '④ 熵派生忽略账号名',
  (t) => t.replace(
    '    out.extend_from_slice(account_name.as_bytes());',
    '    out.extend_from_slice(b"fixed");',
  ),
  true,
));

// ⑤ Debug 泄露密码
results.push(scenario(
  '⑤ SecretBytes 的 Debug 泄露密码',
  (t) => t.replace(
    '        write!(f, "SecretBytes(<{} 字节，已隐藏>)", self.0.len())',
    '        write!(f, "SecretBytes({:?})", String::from_utf8_lossy(&self.0))',
  ),
  true,
));

// ⑥ 非法 blob 时 panic（而不是返回 Err）
results.push(scenario(
  '⑥ 非法 blob 时 panic',
  (t) => t.replace(
    '        return Err(format!("CryptUnprotectData 失败: err={}", e.0));',
    '        panic!("CryptUnprotectData 失败: err={}", e.0);',
  ),
  true,
));

// ⑦ 无害改动
results.push(scenario(
  '⑦ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! I2：', '//! I2（注释改了）：'),
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('6 个破坏断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
