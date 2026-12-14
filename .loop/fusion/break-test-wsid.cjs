const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: write SID derivation + wide conversion (item 96)

const SRC = 'sandbox/src/write_sid.rs';
const MAIN = 'sandbox/src/main.rs';
const BACKUP = '.loop/fusion/.bt-backup-wsid';
const MARKER = BACKUP + '.active';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('restored');
}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

const orig = fs.readFileSync(SRC, 'utf8');
const origLen = Buffer.byteLength(orig, 'utf8');
fs.writeFileSync(BACKUP, orig);

const usesCrlf = (orig.match(/\r\n/g) || []).length > (orig.match(/(?<!\r)\n/g) || []).length;
const norm = orig.replace(/\r\n/g, '\n');
console.log('CRLF mode:', usesCrlf);

function withFile(content, fn) {
  try {
    fs.writeFileSync(MARKER, SRC, 'utf8');
    fs.writeFileSync(SRC, content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, orig, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'write_sid'], {
    cwd: 'sandbox', encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
    /*
     * ★★★★★ 用 dev profile（第 96 项实测）：release 的 LTO + codegen-units=1
     * 让 rustc 在频繁重编时 ICE（实测 3/4）-> dev profile 实测 8/8 稳定。
     * 〔★★★ 否则破坏验证有一半的运行是无效的 -> 结论不可信。〕
     */
    env: { ...process.env, CARGO_INCREMENTAL: '0' },
  });
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  const names = out.split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));
  /*
   * ★★★★★ compile_error 判定（第 96 项实测修正）。
   *
   * 〔★★★★ 重要区分〕
   * · `error[E8012]` 之类 = **真实编译错误**（破坏改坏了语法/类型）
   * · `STATUS_ACCESS_VIOLATION` = **rustc ICE**（环境问题）
   * 两者都算「这次运行无效」。
   *
   * 〔★★★ 但实测发现：**只改注释也会偶发 compile_error**（实测 4/5）——
   *   那是 cargo 增量编译的 mtime 精度问题（加 200ms 延迟后降到 1/5）。
   *   **-> 加重试**，而不是把它当成破坏被抓到。〕
   */
  const realCompileError = /error\[E\d+\]:/.test(out);
  const ice = /STATUS_ACCESS_VIOLATION/.test(out) || /internal compiler error/i.test(out);
  if ((realCompileError || ice) && !found) {
    return { kind: 'compile_error', passed: 0, failed: 0, names: [], realCompileError, ice };
  }
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: [] };
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function scenario(label, from, to, expectFail) {
  if (from === to) { console.log("  X [" + label + "] from===to"); return false; }
  const modified = norm.replace(from, to);
  if (modified === norm) { console.log('  X [' + label + '] anchor mismatch'); return false; }
  const writeBack = usesCrlf ? modified.replace(/\n/g, '\r\n') : modified;

  let r = withFile(writeBack, () => runTestsOnce());

  /*
   * ★★★★★ 对「非真实编译错误」的 compile_error 重试（最多 2 次）。
   *
   * 〔★★★★ 为什么〕实测证明只改注释也会偶发 compile_error（cargo 增量编译 mtime）->
   * 那不是「破坏被抓到」，而是**这次运行无效** -> 重试而不是误判。
   * 〔★★★ 但**真实编译错误**（`error[E…]`）不重试 —— 那是确定性的。〕
   */
  if (r.kind === 'compile_error' && !r.realCompileError) {
    const first = r;
    r = withFile(writeBack, () => runTestsOnce());
    console.log('    [retry] first=' + (first.ice ? 'ICE' : 'unknown') + ', second=' + r.kind);
  }

  /* ★★★★★ 只认 test_fail / crashed —— compile_error 不算「抓到破坏」。 */
  const correct = expectFail
    ? (r.kind === 'test_fail' || r.kind === 'crashed')
    : r.kind === 'pass';

  console.log('  [' + label + ']');
  if (r.kind === 'pass') console.log('    ' + r.passed + ' passed');
  else if (r.kind === 'test_fail') {
    console.log('    ' + r.passed + ' passed / ' + r.failed + ' failed');
    if (r.names.length) console.log('    failed: ' + r.names.slice(0, 3).join(' | '));
  } else console.log('    ' + r.kind + (r.realCompileError ? ' (real compile error)' : ''));
  console.log('    ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('=== break test: write SID + wide ===');

let base = runTestsOnce();
if (base.kind === 'compile_error' && !base.realCompileError) base = runTestsOnce();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 authority changed (wrong SID class)
results.push(scenario(
  '1 authority changed',
  "pub const WRITE_SID_AUTHORITY: &str = \"S-1-4\";",
  "pub const WRITE_SID_AUTHORITY: &str = \"S-1-5\";",
  true,
));

// 2 rid can be zero (removed +1)
results.push(scenario(
  '2 rid can be zero (removed +1)',
  "    u32::from_le_bytes(bytes) % (2u32.pow(30) - 1) + 1",
  "    u32::from_le_bytes(bytes) % (2u32.pow(30) - 1)",
  true,
));

// 3 not deterministic (add salt)
results.push(scenario(
  '3 sid ignores path (all paths same)',
  "    h.update(path.to_string_lossy().as_bytes());",
  "    h.update(b\"fixed\");",
  true,
));

// 4 to_wide_str drops NUL
results.push(scenario(
  '4 to_wide_str drops NUL',
  "    let mut v: Vec<u16> = s.encode_utf16().collect();\n    v.push(0);\n    v\n}",
  "    let v: Vec<u16> = s.encode_utf16().collect();\n    v\n}",
  true,
));

// 5 to_wide_path drops NUL
results.push(scenario(
  '5 to_wide_path drops NUL',
  "    let mut v: Vec<u16> = std::ffi::OsStr::new(path).encode_wide().collect();\n    v.push(0);\n    v\n}",
  "    let v: Vec<u16> = std::ffi::OsStr::new(path).encode_wide().collect();\n    v\n}",
  true,
));

// 6 default write scope changed
results.push(scenario(
  '6 default scope changed',
  "    \"workspace\".to_string()",
  "    \"none\".to_string()",
  true,
));

// 7 harmless
results.push(scenario(
  '7 harmless comment change',
  "pub fn write_sid_for_path(path: &std::path::Path) -> String {",
  "pub fn write_sid_for_path(path: &std::path::Path) -> String { /* harmless */",
  false,
));

const final = runTestsOnce();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 接线验证 */
const mainSrc = fs.readFileSync(MAIN, 'utf8');
const usesLib = mainSrc.includes('use jlc_sandbox::write_sid::');
/* ★★★★★ 别名是**有意保留**的（保持调用点不变）-> 判据是「别名只做委托」。 */
const aliasDelegates = /fn workspace_write_sid\(p: &Path\) -> String \{ write_sid_for_path\(p\) \}/.test(mainSrc);
const aliasWideDelegates = /fn to_wide\(p: &Path\) -> Vec<u16> \{ to_wide_path\(p\) \}/.test(mainSrc);
const noLocalSha256 = !mainSrc.includes('Sha256::new()');
const noLocalDefault = !/^fn default_write_scope/m.test(mainSrc);
console.log('[wiring] lib: ' + usesLib + ', alias delegates: ' + aliasDelegates + ', wide alias: ' + aliasWideDelegates + ', no local Sha256: ' + noLocalSha256 + ', no local default: ' + noLocalDefault);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && usesLib && aliasDelegates && aliasWideDelegates && noLocalSha256 && noLocalDefault;
console.log('all: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
