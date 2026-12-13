const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: Windows quoting rules (item 88)

const SRC = 'sandbox/src/win_quote.rs';
const MAIN = 'sandbox/src/main.rs';
const BACKUP = '.loop/fusion/.bt-backup-winq';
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
  const r = spawnSync('cargo', ['test', '--lib', 'win_quote'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 900000, killSignal: 'SIGKILL',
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
  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out) || /STATUS_ACCESS_VIOLATION/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : 'compile failed/ICE', names: [] };
  }
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: ['exit ' + r.status] };
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  let last = runTestsOnce();
  for (let a = 0; a < 2; a++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, from, to, expectFail) {
  if (from === to) { console.log("  X [" + label + "] from===to"); return false; }
  const modified = norm.replace(from, to);
  if (modified === norm) { console.log('  X [' + label + '] anchor mismatch'); return false; }
  const writeBack = usesCrlf ? modified.replace(/\n/g, '\r\n') : modified;

  const r = withFile(writeBack, () => runTests());
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'hang' || r.kind === 'compile_error') : r.kind === 'pass';

  console.log('  [' + label + ']');
  if (r.kind === 'pass') console.log('    ' + r.passed + ' passed');
  else if (r.kind === 'crashed') console.log('    crashed -> caught');
  else if (r.kind === 'hang') console.log('    hang -> caught');
  else if (r.kind === 'test_fail') {
    console.log('    ' + r.passed + '/' + r.failed + ' failed');
    if (r.names.length) console.log('    failed: ' + [...new Set(r.names)].slice(0, 3).join(', '));
  } else if (r.kind === 'compile_error') console.log('    compile error: ' + r.detail);
  console.log('    ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('=== break test: Windows quoting ===');

const base = runTests();
console.log('[baseline] ' + (base.kind === 'pass' ? base.passed + ' passed' : base.kind));
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }

console.log('[scenarios]');
const results = [];

// 1 empty arg not quoted (old bug)
results.push(scenario(
  '1 empty arg not quoted',
  "    let needs_quotes = arg.is_empty()",
  "    let needs_quotes = false",
  true,
));

// 2 newline not quoted (old bug)
results.push(scenario(
  '2 newline not quoted',
  "            .any(|c| matches!(c, ' ' | '\\t' | '\\n' | '\\r' | '\"'));",
  "            .any(|c| matches!(c, ' ' | '\\t' | '\"'));",
  true,
));

// 3 quote escape drops the backslash rule (2n+1 -> 1)
results.push(scenario(
  '3 quote escape uses 1 backslash',
  "                quoted.push_str(&\"\\\\\".repeat(backslashes * 2 + 1));",
  "                let _ = backslashes;\n                quoted.push('\\\\');",
  true,
));

// 4 trailing backslash not doubled (2n -> n)
results.push(scenario(
  '4 trailing backslash not doubled',
  "        quoted.push_str(&\"\\\\\".repeat(backslashes * 2));",
  "        quoted.push_str(&\"\\\\\".repeat(backslashes));",
  true,
));

// 5 cmd line drops /s
results.push(scenario(
  '5 cmd line drops /s',
  "    Some(format!(r#\"\"{program}\" /s /c \"{script}\"\"#))",
  "    Some(format!(r#\"\"{program}\" /c \"{script}\"\"#))",
  true,
));

// 6 cmd rejects nothing (accepts quote in program)
results.push(scenario(
  '6 cmd accepts quote in program',
  "        || program.contains(['\"', '\\0'])",
  "        || false",
  true,
));

// 7 switch check removed
results.push(scenario(
  '7 switch check removed',
  "        || !switch.eq_ignore_ascii_case(\"/c\")",
  "        || false",
  true,
));

// 8 harmless
results.push(scenario(
  '8 harmless comment change',
  "pub fn quote_windows_arg(arg: &str) -> String {",
  "pub fn quote_windows_arg(arg: &str) -> String { /* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + (final.kind === 'pass' ? final.passed + ' passed' : final.kind));
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

/* ★★★★★ 接线验证：main.rs 是否真的用库 */
const mainSrc = fs.readFileSync(MAIN, 'utf8');
const usesQuote = hasCode(mainSrc, "jlc_sandbox::win_quote::quote_windows_arg(s)");
const usesCmd = hasCode(mainSrc, "jlc_sandbox::win_quote::cmd_script_command_line");
/*
 * ★★★★★ 只检查**代码行**（跳过注释）—— 校验脚本自身的坑。
 *
 * 〔★★★★ 原本用裸 includes/regex〕会命中 main.rs 注释里**记录旧实现**的说明文字
 * -> **误报**「旧实现还在」。
 */
function hasCode(src, needle) {
  return src.split("\n").some((line) => {
    const s = line.trim();
    if (s.startsWith("//") || s.startsWith("*") || s.startsWith("/*")) return false;
    return line.includes(needle);
  });
}
const noOldImpl = !hasCode(mainSrc, "s.replace('\"',");
console.log('[wiring] quote: ' + usesQuote + ', cmd: ' + usesCmd + ', old impl gone: ' + noOldImpl);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && len === origLen && usesQuote && usesCmd;
console.log('7 caught + harmless pass + integrity + wiring: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
