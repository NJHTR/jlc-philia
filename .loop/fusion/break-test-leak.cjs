const fs = require('fs');
const { spawnSync } = require('child_process');

// break test: temp-leak detector must actually detect a leak

const SRC = 'sandbox/src/root_guard.rs';
const BACKUP = '.loop/fusion/.bt-backup-leak';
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

/* 找一个测试函数，在它开头注入「创建临时目录且不清理」 */
const testAnchor = "    fn root_drive_backslash_is_root() {"
if (!norm.includes(testAnchor)) {
  console.log('FAIL: test anchor not found');
  try { fs.unlinkSync(BACKUP); } catch (e) {}
  process.exit(1);
}

const injected = norm.replace(
  testAnchor,
  testAnchor + "\n" +
    "        /* ★★★★★ 破坏：故意泄漏一个临时目录 */\n" +
    "        let _leak = std::env::temp_dir().join(format!(\"jlc-leaktest-{}\", std::process::id()));\n" +
    "        let _ = std::fs::create_dir_all(&_leak);\n"
);

const writeBack = usesCrlf ? injected.replace(/\n/g, '\r\n') : injected;

/* item103: spawn timeout 120000 -> 600000 -- check-temp-leaks.cjs runs the
 * full cargo test suite; cold build exceeds 2 minutes, which made the
 * spawned check time out (status=null) and the leak never got detected. */
function runLeakCheck() {
  const r = spawnSync('node', ['.loop/fusion/check-temp-leaks.cjs'], {
    encoding: 'utf8', timeout: 600000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const detected = /TEMP LEAKS DETECTED/.test(out);
  const prefixFound = /jlc-leaktest/.test(out);
  return { status: r.status, detected, prefixFound, out };
}

console.log('=== break test: temp leak detector ===');

/* ① 基线：无泄漏 -> 应报 OK */
const base = runLeakCheck();
console.log('[baseline] detected=' + base.detected + ' status=' + base.status);
const baseOk = !base.detected && base.status === 0;
console.log('    ' + (baseOk ? 'PASS' : 'FAIL'));

/* ② 注入泄漏 -> 必须检测到 */
let caught = false;
try {
  fs.writeFileSync(MARKER, 'active', 'utf8');
  fs.writeFileSync(SRC, writeBack, 'utf8');
  const r = runLeakCheck();
  console.log('[with injected leak] detected=' + r.detected + ' prefixFound=' + r.prefixFound + ' status=' + r.status);
  caught = r.detected && r.prefixFound && r.status !== 0;
  console.log('    ' + (caught ? 'PASS' : 'FAIL'));
  if (!caught) {
    console.log("    --- output ---");
    for (const l of r.out.split('\n').slice(-15)) console.log('    ' + l);
  }
} finally {
  fs.writeFileSync(SRC, orig, 'utf8');
  try { fs.unlinkSync(MARKER); } catch (e) {}
}

/* ③ 恢复后 -> 应恢复 OK */
const after = runLeakCheck();
console.log('[after restore] detected=' + after.detected + ' status=' + after.status);
const afterOk = !after.detected && after.status === 0;
console.log('    ' + (afterOk ? 'PASS' : 'FAIL'));

const len = fs.statSync(SRC).size;
console.log('[integrity] ' + len + ' vs ' + origLen + ' -> ' + (len === origLen ? 'OK' : 'BAD'));

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}

console.log('[verdict]');
const allCorrect = baseOk && caught && afterOk && len === origLen;
console.log('baseline ok + leak caught + restored ok + integrity: ' + allCorrect);
if (allCorrect) console.log('BREAK TEST OK');
else { console.log('SCENARIO MISMATCH'); process.exitCode = 1; }
