const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G1-partial（Deny ACE 持久化）
//
// 核心安全属性：
//   ① ★★★★★ Write deny 掩码必须含 DELETE + FILE_DELETE_CHILD（否则删不掉文件仍能删）
//   ② ★★★★★ DENY_ACCESS(3) ≠ SET_ACCESS(2)
//   ③ ★★★ 已存在 → 不写 DACL、不写日志（防撤销别人的 ACE）
//   ④ ★★★ 真的加了 → 写持久日志
//   ⑤ ★★ 先写日志再写 DACL（失败方向无害）
//   ⑥ ★★ 撤销后删该路径所有记录
//   ⑦ ★ deny-read 掩码不该含 DELETE

const SRC = 'sandbox/src/deny_ace.rs';
const BACKUP = '.loop/fusion/.bt-backup-denyace';

{
  const MARKER = BACKUP + '.active';
  if (fs.existsSync(BACKUP)) {
    fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
    fs.unlinkSync(BACKUP);
    console.log('⚠ 检测到上次异常中断，已从 backup 恢复源文件\n');
  }
  try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}
}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');

/*
 * ★★★★★ 第 100 项：按行号取源码切片（带 marker 自检）。
 *
 * 〔★★★★ 为什么需要〕字符串锚点在源码插入注释后会**漏行** -> 匹配不到。
 * 按行号切片能整段取到（含注释），不受注释数量影响。
 *
 * 〔★★★ marker 自检〕若切片首行不含 marker -> 说明行号漂移 ->
 * 返回空串 -> scenario 会报「锚点不匹配」（而不是静默替换错位置）。
 */
function sliceLines(from, to, marker) {
  const srcLines = orig.split('\n');
  const slice = srcLines.slice(from - 1, to);
  if (marker && !slice.join('\n').includes(marker)) return '';
  return slice.join('\n');
}

if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(origRaw, 'utf8');
fs.writeFileSync(BACKUP, orig);

function withFile(content, fn) {
  /*
   * ★★★ 中断标记：写入破坏内容前先标记，
   * 恢复后清除。若被强制中断，标记会留下 →
   * 下次可检测到「源文件可能处于中间态」。
   */
  const MARKER = BACKUP + '.active';
  try {
    fs.writeFileSync(MARKER, SRC, 'utf8');
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
    const now = fs.statSync(SRC).size;
    if (now !== origLen) console.log(`  ⚠ 恢复异常：${now} vs ${origLen}`);
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'deny_ace'], {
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

console.log('=== 破坏验证：G1-partial（Deny ACE 持久化）===\n');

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

// ① ★★★★★ Write 掩码去掉 DELETE（删不掉对象）
results.push(scenario(
  '① ★★★★★ Write 掩码去掉 DELETE',
  '                    | DELETE\n                    | FILE_DELETE_CHILD',
  '                    | FILE_DELETE_CHILD',
  true,
));

// ② ★★★★★ Write 掩码去掉 FILE_DELETE_CHILD（删不掉子项）
results.push(scenario(
  '② ★★★★★ Write 掩码去掉 FILE_DELETE_CHILD',
  '                    | GENERIC_WRITE_MASK\n                    | DELETE\n                    | FILE_DELETE_CHILD',
  '                    | GENERIC_WRITE_MASK\n                    | DELETE',
  true,
));

// ③ ★★★★★ Write 掩码简化成只有 FILE_GENERIC_WRITE（最典型的错误）
results.push(scenario(
  '③ ★★★★★ Write 掩码简化成只有 FILE_GENERIC_WRITE',
  '            Self::Write => {\n                FILE_GENERIC_WRITE\n                    | FILE_WRITE_DATA\n                    | FILE_APPEND_DATA\n                    | FILE_WRITE_EA\n                    | FILE_WRITE_ATTRIBUTES\n                    | GENERIC_WRITE_MASK\n                    | DELETE\n                    | FILE_DELETE_CHILD\n            }',
  '            Self::Write => FILE_GENERIC_WRITE,',
  true,
));

// ④ ★★★★★ DENY_ACCESS 改成 SET_ACCESS（语义反转）
results.push(scenario(
  '④ ★★★★★ DENY_ACCESS 改成 SET_ACCESS（权限语义反转）',
  'pub const DENY_ACCESS: i32 = 3;',
  'pub const DENY_ACCESS: i32 = 2;',
  true,
));

// ⑤ ★★★ 已存在也写日志
results.push(scenario(
  '⑤ ★★★ 已存在也写持久日志（会误撤别人）',
  '    if already {\n        /*',
  '    if already {\n        if let Some(home) = jlc_home {\n            let _ = crate::uninstall::GrantedPaths::record_grant(home, path, sid, kind.grant_kind());\n        }\n        /*',
  true,
));

// ⑥ ★★★ 真的加了但不写日志
results.push(scenario(
  '⑥ ★★★ 真的加了但不写持久日志（卸载时漏撤）',
  '    if let Some(home) = jlc_home {\n        crate::uninstall::GrantedPaths::record_grant(\n            home,\n            path,\n            sid,\n            kind.grant_kind(),\n        )\n        .map_err(|e| format!("写 Deny ACE 持久日志失败: {e}"))?;\n    }',
  '    /* 破坏：不写日志 */',
  true,
));

// ⑦ ★★ 先写 DACL 再写日志（失败方向变危险）
results.push(scenario(
  '⑦ ★★ 先写 DACL 再写日志（失败方向变危险）',
  /*
   * ★★★★★ 第 100 项：锚点改为**按行号切片**。
   *
   * 〔★★★★ 原锚点失效原因〕假设 :356 注释后直接是
   * `backend.write_deny_ace(path, sid, kind)?;` ——
   * 但源码 :357-380 新增了 **24 行注释**（解释「用返回值判断」的修复），
   * 且 :381 变成了 `let added = backend.write_deny_ace(...)?;`（表达式而非语句）。
   * **-> 字符串锚点漏行 -> 匹配不到（第三次踩这个坑）。**
   *
   * 〔★★★★ 修法〕sliceLines(345, 387) 取整段（含那 24 行注释 + 尾部 Ok）->
   * 替换成「先写 DACL 再写日志 + 单次 Ok」。
   * 〔★★★ 第 3 参数是 marker 自检：若切片首行不含它 -> 报锚点不匹配（防行号漂移）。〕
   */
  sliceLines(345, 387, '先写持久日志'),
  [
    '    /* 破坏：先写 DACL —— 若随后写日志失败，ACE 已加但没记录 */',
    '    let added = backend.write_deny_ace(path, sid, kind)?;',
    '',
    '    if let Some(home) = jlc_home {',
    '        crate::uninstall::GrantedPaths::record_grant(',
    '            home,',
    '            path,',
    '            sid,',
    '            kind.grant_kind(),',
    '        )',
    '        .map_err(|e| format!("写 Deny ACE 持久日志失败: {e}"))?;',
    '    }',
    '',
    '    Ok(if added { DenyOutcome::Added } else { DenyOutcome::AlreadyPresent })',
  ].join('\n'),
  true,
));

// ⑧ ★★ 撤销后不删记录
results.push(scenario(
  '⑧ ★★ 撤销后不删记录',
  '    if let Some(home) = jlc_home {\n        crate::uninstall::GrantedPaths::forget_path(home, path)\n            .map_err(|e| format!("删除 Deny ACE 持久记录失败: {e}"))?;\n    }',
  '    /* 破坏：不删记录 */',
  true,
));

// ⑨ ★ deny-read 掩码也含 DELETE
results.push(scenario(
  '⑨ ★ deny-read 掩码也含 DELETE（读拒绝误伤删除）',
  '            Self::Read => FILE_GENERIC_READ | GENERIC_READ_MASK,',
  '            Self::Read => FILE_GENERIC_READ | GENERIC_READ_MASK | DELETE,',
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  '//! G1-partial：',
  '//! G1-partial（注释改了）：',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('9 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n✗ 有场景不符。'); process.exitCode = 1; }
