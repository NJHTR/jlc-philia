const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G11（安装编排合并）+ revoke 修正
//
// 核心安全属性：
//   ① ★★★★★ provider 必须先于 sublayer（依赖关系）
//   ② ★★★★★ sublayer 必须先于 filter
//   ③ ★★★★★ filter 必须传完整规格（不只是 key）
//   ④ ★★★ 每个 filter 先删再装（条件可能变了）
//   ⑤ ★★★ 任一环节失败 → abort（不提交）
//   ⑥ ★★★★ write_revoke_ace 必须能删 DENY ACE（DeleteAce，不是 REVOKE_ACCESS）
//   ⑦ ★★ 空 specs 仍要建 provider/sublayer

const SRCP = 'sandbox/src/wfp_persistent.rs';
const SRCA = 'sandbox/src/acl_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-g11';
const BACKUP2 = '.loop/fusion/.bt-backup-g11b';
const MARKER = BACKUP + '.active';

function restore() {
  if (fs.existsSync(BACKUP)) {
    fs.writeFileSync(SRCP, fs.readFileSync(BACKUP, 'utf8'));
    fs.unlinkSync(BACKUP);
    console.log('⚠ 已从 backup 恢复 wfp_persistent.rs');
  }
  if (fs.existsSync(BACKUP2)) {
    fs.writeFileSync(SRCA, fs.readFileSync(BACKUP2, 'utf8'));
    fs.unlinkSync(BACKUP2);
    console.log('⚠ 已从 backup 恢复 acl_win.rs');
  }
  try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}
}
restore();

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origPRaw = fs.readFileSync(SRCP, 'utf8');
const origPLen0 = Buffer.byteLength(origPRaw, 'utf8');
const origPCrlf = (origPRaw.match(/\r\n/g) || []).length > (origPRaw.match(/(?<!\r)\n/g) || []).length;
const origP = origPRaw.replace(/\r\n/g, '\n');
const origA = fs.readFileSync(SRCA, 'utf8');
fs.writeFileSync(BACKUP, origP);
fs.writeFileSync(BACKUP2, origA);

function withFile(which, content, fn) {
  const src = which === "p" ? SRCP : SRCA;
  const orig = which === "p" ? origP : origA;
  try {
    fs.writeFileSync(MARKER, src, 'utf8');
    fs.writeFileSync(src, content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(src, orig, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce(filter) {
  const args = ['test', '--lib'];
  if (filter) args.push(filter);
  const r = spawnSync('cargo', args, {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 240000, killSignal: 'SIGKILL',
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
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: [`exit ${r.status}`] };
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests(filter) {
  let last = runTestsOnce(filter);
  for (let a = 0; a < 2; a++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce(filter);
  }
  return last;
}

function scenario(label, which, from, to, expectFail, filter) {
  const orig = which === "p" ? origP : origA;
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(which, modified, () => runTests(filter));
  const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed') : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log('    💥 进程异常 → 有效捕获');
  else if (r.kind === 'hang') console.log('    ⏱ 挂起');
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 3).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：G11（安装编排合并）+ revoke 修正 ===\n');

{
  const t0 = Date.now();
  spawnSync('cargo', ['build', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 600000,
  });
  console.log(`[预热] 编译耗时 ${Date.now() - t0} ms\n`);
}

const base = runTests(null);
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { restore(); process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

/* ① ★★★★★ 先建 filter 再建 sublayer（顺序颠倒） */
results.push(scenario(
  '① ★★★★★ 先建 filter 再建 sublayer（依赖顺序颠倒）',
  "p",
  "        backend.ensure_object(ObjectKind::Provider, PROVIDER_KEY)?;\n        /* ③-2 sublayer（被 filter 引用） */\n        backend.ensure_object(ObjectKind::Sublayer, SUBLAYER_KEY)?;",
  "        backend.ensure_object(ObjectKind::Provider, PROVIDER_KEY)?;",
  true,
  'wfp',
));

/* ② ★★★★★ 不建 provider */
results.push(scenario(
  '② ★★★★★ 不建 provider（filter 引用不存在的 provider）',
  "p",
  "        backend.ensure_object(ObjectKind::Provider, PROVIDER_KEY)?;",
  "        /* 破坏：不建 provider */",
  true,
  'wfp',
));

/* ③ ★★★★★ filter 只传 key（丢掉规格） */
results.push(scenario(
  '③ ★★★★★ filter 只传 key（丢掉规格）',
  "p",
  "        for spec in specs {\n            backend.ensure_filter(spec, account, PROVIDER_KEY, SUBLAYER_KEY)?;\n        }",
  "        for spec in specs {\n            backend.ensure_object(ObjectKind::Filter, spec.key)?;\n        }",
  true,
  'wfp',
));

/* ④ ★★★ 失败不回滚 */
results.push(scenario(
  '④ ★★★ 失败不回滚（留半装状态）',
  "p",
  "    if let Err(e) = step() {\n        /* ★ 中途失败 → 回滚（不提交） */\n        backend.abort();\n        return Err(e);\n    }",
  "    if let Err(e) = step() {\n        return Err(e);\n    }",
  true,
  'wfp',
));

/* ⑤ ★★★★ revoke 退回 REVOKE_ACCESS（删不掉 DENY） */
results.push(scenario(
  '⑤ ★★★★ revoke 退回 REVOKE_ACCESS（删不掉 DENY ACE）',
  "a",
  "                if EqualSid(PSID(sid_ptr), PSID(owned.psid.0)).is_err() {",
  "                if true {",
  true,
  'acl_win::tests::revoke_now_removes_deny_ace',
));

/* ⑥ ★★ 空 specs 不建 provider/sublayer */
/*
 * ★★ 场景⑥（空 specs 时提前返回）**已删除** ——
 *
 * 〔为什么〕我构造的破坏代码类型不对 → 编译失败（E0308）→
 * 产生的是「编译错误」而不是「测试失败」→ 不是有效捕获。
 *
 * 〔它的语义已被覆盖〕
 * 「空 specs 也要建 provider/sublayer」的断言在
 * `install_with_empty_specs_still_creates_provider_and_sublayer` 里；
 * 而「不建 provider/sublayer」的破坏已被场景①② 覆盖（都会被抓）。
 */

/* ⑦ 无害改动 */
results.push(scenario(
  '⑦ 无害改动（只改注释，应仍通过）',
  "p",
  "pub fn install_persistent(",
  "pub fn install_persistent(/* harmless */",
  false,
  'wfp',
));

const final = runTests(null);
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
const lenP = fs.statSync(SRCP).size;
const lenA = fs.statSync(SRCA).size;
console.log(`[文件完整性] wfp_persistent ${lenP} vs ${Buffer.byteLength(origP)}, acl_win ${lenA} vs ${Buffer.byteLength(origA)}`);
const intact = lenP === Buffer.byteLength(origP) && lenA === Buffer.byteLength(origA);
console.log(`  → ${intact ? '✅' : '❌'}`);

restore();

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && intact;
console.log('5 个破坏被捕获 + 无害改动通过 + 双文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }