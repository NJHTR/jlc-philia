const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G2（W1 filter 改用固定 key）
//
// 核心安全属性：
//   ① ★★★★★ 每个 filter 必须有固定非零 key（否则卸载无法按 key 删）
//   ② ★★★ 两个 filter 的 key 必须不同（否则删一个删两个）
//   ③ ★★★ key 必须稳定（不能每次生成新的）
//   ④ ★★ filter key 不能与 provider/sublayer 冲突
//   ⑤ ★★ 与 codex 的 GUID 隔离
//   ⑥ ★★★★★ GUID 字节布局必须一致（否则装/卸用不同 GUID → filter 永远删不掉）
//   ⑦ ★ 名字与 key 的对应稳定

const SRC = 'sandbox/src/wfp.rs';
const BACKUP = '.loop/fusion/.bt-backup-wfp-fixedkey';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复\n');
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
  const r = spawnSync('cargo', ['test', '--lib', 'wfp'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL',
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

  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  if (!found) {
    return { kind: 'crashed', passed: 0, failed: 0, names: [`进程异常终止（exit ${r.status}）`] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

/* ★ 含 crashed 重试 */
function runTests() {
  let last = runTestsOnce();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, from, to, expectFail) {
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(modified, () => runTests());
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed') : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log(`    💥 进程异常 → 有效捕获`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：G2（filter 固定 key）===\n');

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

// ① ★★★★★ filter key 改回零 GUID（回到原缺陷）
results.push(scenario(
  '① ★★★★★ filter key 改回零 GUID（原缺陷）',
  `                /* ★★★★★ 固定 key（不是零 GUID） */
                key: BLOCK_ALL_V4_KEY,`,
  `                /* 破坏：零 GUID（原缺陷） */
                key: FilterKey::from_u128(0),`,
  true,
));

// ② ★★★ 两个 filter 用同一个 key
results.push(scenario(
  '② ★★★ 两个 filter 用同一个 key',
  `                key: BLOCK_ALL_V6_KEY,`,
  `                key: BLOCK_ALL_V4_KEY,`,
  true,
));

// ③ ★★★ key 每次生成新的（不稳定）
results.push(scenario(
  "③ ★★★ key 每次随机生成（不稳定的常量）",
  // 锚点只匹配代码行 key: BLOCK_ALL_V4_KEY, （源码里唯一出现）
  "                key: BLOCK_ALL_V4_KEY,",
  "                /* 破坏：每次生成不同的 key（不稳定） */\n                key: FilterKey::from_u128(\n                    std::time::SystemTime::now()\n                        .duration_since(std::time::UNIX_EPOCH)\n                        .map(|d| d.as_nanos())\n                        .unwrap_or(1)\n                ),",
  true,
));

// ④ ★★ filter key 与 provider key 相同
results.push(scenario(
  '④ ★★ filter key 与 provider key 相同（身份冲突）',
  `pub const BLOCK_ALL_V4_KEY: FilterKey =
    FilterKey::from_u128(0x4d2a_8f17_c635_4b90_8e27_1a63_d85f_2c74);`,
  `pub const BLOCK_ALL_V4_KEY: FilterKey =
    FilterKey::from_u128(0x7c4a_9e21_b583_4f6d_a8e2_3b91_5d47_c60f);`,
  true,
));

// ⑤ ★★ filter key 与 codex 相同
results.push(scenario(
  '⑤ ★★ filter key 与 codex 的 provider key 相同',
  `pub const BLOCK_ALL_V4_KEY: FilterKey =
    FilterKey::from_u128(0x4d2a_8f17_c635_4b90_8e27_1a63_d85f_2c74);`,
  `pub const BLOCK_ALL_V4_KEY: FilterKey =
    FilterKey::from_u128(0x2e31_d31c_3948_4753_9117_e5d1_a649_6f41);`,
  true,
));

// ⑥ ★★★★★ GUID 字节布局错（data1 用大端读）
results.push(scenario(
  '⑥ ★★★★★ GUID 字节布局错（data1 用大端读）',
  `        data1: u32::from_le_bytes([b[0], b[1], b[2], b[3]]),`,
  `        data1: u32::from_be_bytes([b[0], b[1], b[2], b[3]]),`,
  true,
));

// ⑦ ★ data3 字节序错
results.push(scenario(
  '⑦ ★ data3 字节序错',
  `        data3: u16::from_le_bytes([b[6], b[7]]),`,
  `        data3: u16::from_le_bytes([b[7], b[6]]),`,
  true,
));

// ⑧（空）

// ⑨ 无害改动
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  '//! W1：',
  '//! W1（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('7 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
