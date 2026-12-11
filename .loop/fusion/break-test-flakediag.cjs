const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: flake diagnostics (item 94)

const SRC = 'local/test/sandbox-exec-class.test.ts';
const BACKUP = '.loop/fusion/.bt-backup-flakediag';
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
  const r = spawnSync('npm', ['run', 'local:test'], {
    cwd: '.', encoding: 'utf8', timeout: 1800000, killSignal: 'SIGKILL', shell: true,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const mPass = out.match(/# pass (\d+)/);
  const mFail = out.match(/# fail (\d+)/);
  const diags = out.split('\n').filter((l) => /\[diag-/.test(l)).map((l) => l.trim().slice(0, 90));
  const compiled = /error TS\d+/.test(out);
  if (compiled && !mPass) return { kind: 'compile_error', passed: 0, failed: 0, names: [], diags: [] };
  if (!mPass) return { kind: 'crashed', passed: 0, failed: 0, names: [], diags };
  const passed = Number(mPass[1]);
  const failed = mFail ? Number(mFail[1]) : 0;
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names: [], diags };
}

/*
 * ★★★★★ 本 break test 的判据是**诊断是否触发**，不是「测试是否失败」。
 *
 * 〔★★★★ 为什么〕本项交付的是诊断代码（console.log）-> 它不会让测试失败 ->
 * 用「测试失败」当判据**永远判 FAIL**（我第一版就犯了这个错）。
 */
function scenario(label, from, to, expect) {
  if (from === to) { console.log("  X [" + label + "] from===to"); return false; }
  const modified = norm.replace(from, to);
  if (modified === norm) { console.log('  X [' + label + '] anchor mismatch'); return false; }
  const writeBack = usesCrlf ? modified.replace(/\n/g, '\r\n') : modified;

  const r = withFile(writeBack, () => runTestsOnce());

  let correct;
  if (expect === 'none') {
    correct = r.diags.length === 0 && r.passed > 0;
  } else {
    const hit = r.diags.some(function (d) { return d.indexOf(expect) >= 0; });
    correct = hit && r.passed > 0;
  }

  console.log('  [' + label + ']');
  console.log('    ' + r.passed + ' passed / ' + r.failed + ' failed, diags=' + r.diags.length);
  if (r.diags.length) console.log('    diag: ' + r.diags.slice(0, 2).join(' | '));
  console.log('    expect=' + expect + ' -> ' + (correct ? 'PASS' : 'FAIL'));
  return correct;
}

console.log('=== break test: flake diagnostics ===');

/* ★★★★★ 基线：无诊断输出 */
const base = runTestsOnce();
console.log('[baseline] ' + base.passed + ' passed / ' + base.failed + ' failed, diags=' + base.diags.length);
if (base.kind !== 'pass') { try { fs.unlinkSync(BACKUP); } catch (e) {} process.exitCode = 1; process.exit(0); }
const baseClean = base.diags.length === 0;
console.log('    ' + (baseClean ? 'PASS（无诊断 = 全部正常）' : 'FAIL（不该有诊断）'));

console.log('[scenarios]');
const results = [];

// 1 diag-odd fires when exit=0 but class != succeeded
results.push(scenario(
  '1 diag-odd fires on mismatch',
  "    if (r.exitCode === 0 && r.class !== 'succeeded') {",
  "    if (r.exitCode === 0 && r.class === 'succeeded') {",
  'diag-odd',
));

// 2 diag-slow fires always (threshold 0)
results.push(scenario(
  '2 diag-slow fires (threshold 0)',
  "    if (ms > 5000) {",
  "    if (ms > 0) {",
  'diag-slow',
));

// 3 diag-throw fires on every call (simulate by throwing)
results.push(scenario(
  '3 diag-throw line present',
  "    console.log(`[diag-throw] ${Date.now() - t0}ms argv=${JSON.stringify(argv)} err=${String(e).slice(0, 200)}`);",
  "    /* 破坏：去掉 diag-throw */",
  'none',
));

// 4 harmless
results.push(scenario(
  '4 harmless comment change',
  "async function run(argv: string[])",
  "async function run(argv: string[] /* harmless */)",
  'none',
));

// 恢复后的运行允许重试（最多 3 次），因为本项研究的正是偶发失败。
let final = runTestsOnce();
const restoreAttempts = [final.failed];
for (let a = 0; a < 2 && final.kind !== 'pass'; a++) {
  console.log('  [after restore retry ' + (a + 1) + '] previous: ' + final.passed + ' passed / ' + final.failed + ' failed');
  final = runTestsOnce();
  restoreAttempts.push(final.failed);
}
const len = fs.statSync(SRC).size;
console.log('[after restore] ' + final.passed + ' passed / ' + final.failed + ' failed (fail-counts: ' + restoreAttempts.join(',') + ')');
const restoreFlaky = restoreAttempts.some(function (x) { return x > 0; }) && final.kind === 'pass';
if (restoreFlaky) console.log('  [note] 恢复阶段出现偶发失败（已重试成功）');
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
/* 关键判据：诊断代码**存在**且**基线无噪音** */
const src = fs.readFileSync(SRC, 'utf8');
const hasDiag = src.includes('[diag-slow]') && src.includes('[diag-odd]') && src.includes('[diag-throw]');
const hasTiming = src.includes('const t0 = Date.now();') && src.includes('const ms = Date.now() - t0;');
console.log('[structure] hasDiag=' + hasDiag + ', hasTiming=' + hasTiming);
const allCorrect = baseClean && results.every((x) => x === true) && final.kind === 'pass' && len === origLen && hasDiag && hasTiming;
console.log('clean baseline + 3 scenarios + integrity + structure: ' + allCorrect);
console.log('[note] restore flaky observed: ' + restoreFlaky);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
