const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G1（A8 ↔ GrantedPaths 接线）
//
// 核心安全属性：
//   ① ★★★★★ 授权时写持久日志（否则重启后卸载无法撤销 → 用户目录永久留 ACE）
//   ② ★★★ 已有 ACE（SkipAlreadyGranted）不记成我们的（否则误撤别人的）
//   ③ ★★★★★ 撤销成功后删记录（否则下次误撤别人）
//   ④ ★★★ 撤销失败保留记录（否则永久泄漏）
//   ⑤ ★★ 路径不存在 → 跳过不算失败
//   ⑥ ★★ 不短路（一条失败继续撤其它）
//   ⑦ ★ standing 路径不在 dispose 撤销、记录保留

const SRC_UNINSTALL = 'sandbox/src/uninstall.rs';
const SRC_GRANT = 'sandbox/src/acl_grant.rs';
const BACKUP = '.loop/fusion/.bt-backup-g1';
const BACKUP2 = '.loop/fusion/.bt-backup-g1b';

for (const [b, s] of [[BACKUP, SRC_UNINSTALL], [BACKUP2, SRC_GRANT]]) {
  if (fs.existsSync(b)) {
    fs.writeFileSync(s, fs.readFileSync(b, 'utf8'));
    fs.unlinkSync(b);
    console.log('⚠ 检测到上次异常中断，已从 backup 恢复\n');
  }
}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origURaw = fs.readFileSync(SRC_UNINSTALL, 'utf8');
const origULen0 = Buffer.byteLength(origURaw, 'utf8');
const origUCrlf = (origURaw.match(/\r\n/g) || []).length > (origURaw.match(/(?<!\r)\n/g) || []).length;
const origU = origURaw.replace(/\r\n/g, '\n');
const origG = fs.readFileSync(SRC_GRANT, 'utf8');
fs.writeFileSync(BACKUP, origU);
fs.writeFileSync(BACKUP2, origG);

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000, killSignal: 'SIGKILL',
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

function runTests() {
  let last = runTestsOnce();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, which, from, to, expectFail) {
  const src = which === 'grant' ? SRC_GRANT : SRC_UNINSTALL;
  const orig = which === 'grant' ? origG : origU;

  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  try {
    fs.writeFileSync(src, modified, 'utf8');
    const r = runTests();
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
  } finally {
    fs.writeFileSync(src, orig, 'utf8');
  }
}

console.log('=== 破坏验证：G1（A8 ↔ GrantedPaths 接线）===\n');

{
  const t0 = Date.now();
  spawnSync('cargo', ['build', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000,
  });
  console.log(`[预热] 编译耗时 ${Date.now() - t0} ms\n`);
}

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

// ① ★★★★★ 撤销失败也删记录（永久泄漏）
results.push(scenario(
  '① ★★★★★ 撤销失败也删记录（永久泄漏）',
  'uninstall',
  '                /* ★★★ 撤销失败 → **保留记录**（下次还能再试） */',
  '                /* 破坏：失败也删记录 */\n                journal.remove(&rec.path, &rec.capability_sid, rec.kind);',
  true,
));

// ② ★★★★★ 撤销成功后不删记录（下次误撤别人）
results.push(scenario(
  '② ★★★★★ 撤销成功后不删记录（下次误撤别人）',
  'uninstall',
  '                /* ★ 撤销成功后从日志里删掉 */\n                journal.remove(&rec.path, &rec.capability_sid, rec.kind);',
  '                /* 破坏：不删记录 */',
  true,
));

// ③ ★★ 路径不存在时算失败
results.push(scenario(
  '③ ★★ 路径不存在时算失败（应为跳过）',
  'uninstall',
  '            Err(e) if e == REVOKE_PATH_MISSING => {',
  '            Err(e) if false => {',
  true,
));

// ④ ★★ 短路（一条失败就返回）
results.push(scenario(
  '④ ★★ 短路（一条失败就返回，不撤其它）',
  'uninstall',
  '            Err(e) => {\n                report.outcomes.push(RevokeOutcome {\n                    path: rec.path.clone(),\n                    result: RevokeStep::Failed { message: e },\n                });',
  '            Err(e) => {\n                report.outcomes.push(RevokeOutcome {\n                    path: rec.path.clone(),\n                    result: RevokeStep::Failed { message: e },\n                });\n                break;',
  true,
));

// ⑤ ★★★ 不传 capability SID（传空）
results.push(scenario(
  '⑤ ★★★ 不传 capability SID（传空字符串）',
  'uninstall',
  '        match backend.revoke_path(Path::new(&rec.path), &rec.capability_sid) {',
  '        match backend.revoke_path(Path::new(&rec.path), "") {',
  true,
));

// ⑥ ★ 不排序（顺序不定）
results.push(scenario(
  '⑥ ★ 不排序（撤销顺序不定）',
  'uninstall',
  '    records.sort_by(|a, b| a.path.cmp(&b.path).then(a.capability_sid.cmp(&b.capability_sid)));',
  '    /* 破坏：不排序 */',
  true,
));

// ⑦ ★★★ A8：授权时不写持久日志
results.push(scenario(
  '⑦ ★★★ A8 授权时不写持久日志',
  'grant',
  '        if outcome == GrantOutcome::Added {\n            if let Some(home) = &self.journal_home {\n                crate::uninstall::GrantedPaths::record_grant(',
  '        if false {\n            if let Some(home) = &self.journal_home {\n                crate::uninstall::GrantedPaths::record_grant(',
  true,
));

// ⑧ ★★★ 已有 ACE 也记成我们的
results.push(scenario(
  '⑧ ★★★ 已有 ACE 也记成我们的（会误撤别人）',
  'grant',
  '        if outcome == GrantOutcome::Added {',
  '        if true {',
  true,
));

// ⑨ ★★★ A8：dispose 撤销后不删记录
results.push(scenario(
  '⑨ ★★★ A8 dispose 撤销后不删记录',
  'grant',
  '                                if let Err(e) =\n                                    crate::uninstall::GrantedPaths::forget_path(home, &g.path)\n                                {',
  '                                if let Err(e) =\n                                    Ok::<usize, String>(0)\n                                {',
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  'uninstall',
  '//! U1：',
  '//! U1（注释改了）：',
  false,
));

const final = runTests();
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);

let integrity = true;
for (const [f, o] of [[SRC_UNINSTALL, origU], [SRC_GRANT, origG]]) {
  const now = fs.readFileSync(f, 'utf8');
  const same = Buffer.byteLength(now, 'utf8') === Buffer.byteLength(o, 'utf8');
  console.log(`[文件完整性] ${f.split('/').pop()} → ${same ? '✅' : '❌'}`);
  if (!same) integrity = false;
}

try { fs.unlinkSync(BACKUP); } catch (e) {}
try { fs.unlinkSync(BACKUP2); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && integrity;
console.log('9 个破坏被捕获 + 无害改动通过 + 双文件完整性:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n✗ 有场景不符。'); process.exitCode = 1; }
