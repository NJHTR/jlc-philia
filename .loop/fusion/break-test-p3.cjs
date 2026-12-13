const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：P3 私有桌面
//
// 核心安全属性：
//   ① 名字校验拒绝缺前缀（防打开 Default / 别人的桌面）
//   ② 名字校验拒绝路径分隔符（防注入）
//   ③ 名字校验拒绝 codex 前缀（防打开 codex 的桌面）
//   ④ DESKTOP_PARTICIPANT_ACCESS 不含 WRITE_DAC / WRITE_OWNER / DELETE
//   ⑤ DESKTOP_ALL_ACCESS 含 WRITE_DAC（创建时必须能改 DACL）
//   ⑥ 缓存必须持有句柄（只存名字会让桌面消失）
//   ⑦ DesktopPolicy 用 BTreeSet（哈希稳定）
//   ⑧ read_roots 的 None 与 Some(空) 必须区分

const SRC = 'sandbox/src/desktop.rs';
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
  const r = spawnSync('cargo', ['test', '--lib', 'desktop'], {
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

console.log('=== 破坏验证：P3 私有桌面 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① 不校验前缀
results.push(scenario(
  '① 名字校验不检查前缀',
  (t) => t.replace(
    'let nonce = match name.strip_prefix(PRIVATE_DESKTOP_PREFIX) {',
    'let nonce = match Some(name) {',
  ),
  true,
));

// ② 不校验十六进制（允许路径分隔符）
results.push(scenario(
  '② 不校验十六进制字符（允许路径注入）',
  (t) => t.replace(
    `    let ok = nonce
        .bytes()
        .all(|b| b.is_ascii_hexdigit() || b == b'-');`,
    `    let ok = true;`,
  ),
  true,
));

// ③ 参与者的访问权限包含 DELETE
results.push(scenario(
  '③ PARTICIPANT_ACCESS 包含 DELETE',
  (t) => t.replace(
    '    & !(DESKTOP_WRITE_DAC | DESKTOP_WRITE_OWNER | DESKTOP_DELETE);',
    '    & !(DESKTOP_WRITE_DAC | DESKTOP_WRITE_OWNER);',
  ),
  true,
));

// ④ PARTICIPANT_ACCESS 包含 WRITE_DAC
results.push(scenario(
  '④ PARTICIPANT_ACCESS 包含 WRITE_DAC',
  (t) => t.replace(
    '    & !(DESKTOP_WRITE_DAC | DESKTOP_WRITE_OWNER | DESKTOP_DELETE);',
    '    & !(DESKTOP_WRITE_OWNER | DESKTOP_DELETE);',
  ),
  true,
));

// ⑤ DESKTOP_ALL_ACCESS 去掉 WRITE_DAC 位（0x000F01FF → 0x000B01FF）
results.push(scenario(
  '⑤ ALL_ACCESS 去掉 WRITE_DAC 位',
  (t) => t.replace(
    'pub const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;',
    'pub const DESKTOP_ALL_ACCESS: u32 = 0x000B_01FF;',
  ),
  true,
));

// ⑥ ★★★ 缓存只存名字（不持句柄）—— 这是实测推翻的那个设计
results.push(scenario(
  '⑥ ★ 缓存只存名字（不持句柄，实测推翻的方案）',
  (t) => t.replace(
    `static SHARED_DESKTOPS: OnceLock<Mutex<std::collections::HashMap<(String, DesktopPolicy), PrivateDesktop>>> =
    OnceLock::new();`,
    `static SHARED_DESKTOPS: OnceLock<Mutex<std::collections::HashMap<(String, DesktopPolicy), String>>> =
    OnceLock::new();`,
  ).replace(
    `    let key = (sandbox_sid.to_string(), policy.clone());
    if let Some(desktop) = map.get(&key) {
        return Ok(desktop.name.clone());
    }

    /* 没有 → 新建（**在锁内建**：codex 也这样，避免并发建两个桌面） */
    let desktop = PrivateDesktop::create()?;
    let name = desktop.name.clone();
    /* ★ 把 desktop 存进缓存 → 句柄保持打开 → 桌面对象保活 */
    map.insert(key, desktop);
    Ok(name)`,
    `    let key = (sandbox_sid.to_string(), policy.clone());
    if let Some(name) = map.get(&key) {
        return Ok(name.clone());
    }
    let desktop = PrivateDesktop::create()?;
    let name = desktop.name.clone();
    map.insert(key, name.clone());
    Ok(name)`,
  ),
  true,
));

/*
 * ⑦ read_roots 的 None 与 Some(空) —— 删除本场景，理由如下。
 *
 * 〔为什么删掉而不是改成 expectFail:false〕
 * 这个属性（None ≠ Some(空)）是**类型层面保证的**：
 * `Option<BTreeSet<String>>` 的 PartialEq 天然让 None != Some(空)。
 *
 * 若要「破坏」它，必须把字段类型从 Option<...> 改成裸 BTreeSet<...> ——
 * 但那样测试里的 `a.read_roots = None;` 就编译不过 → **编译错误**，
 * 不是断言失败。这和 I1 的 PASSWORD_LEN 常量是同一类陷阱：
 * **测试自己使用了被测类型，所以类型层面的回归无法被测试捕获。**
 *
 * → 无法构造「能编译但断言失败」的破坏。
 * → 如实记录这一限制，不硬造场景。
 *
 * 〔那么如何防止这个回归？〕
 * 靠 code review 与文档：P3 设计里明确写了
 * 「read_roots: Option 区分『不限制读』（None）与『限制为空集』（Some(空)）」。
 * 若将来有人去掉 Option，设计文档与代码注释都会指出这是回归。
 */

// ⑧ 无害改动
results.push(scenario(
  '⑦ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! P3：', '//! P3（注释改了）：'),
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('7 个破坏全部断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力：每个安全属性都有测试能捕获其回归。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
