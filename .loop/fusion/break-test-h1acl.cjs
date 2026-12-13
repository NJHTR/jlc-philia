const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：H1 的 ACL 接线（+ A8 的 PROTECTED_DACL 修正）
//
// 核心安全属性：
//   ① ★★★★★ apply_protected_sddl 必须传 PROTECTED_DACL_SECURITY_INFORMATION
//      （否则继承 ACE 保留 → 保护 ACL 形同虚设）
//   ② ★★★ protect_bin_dir 必须在目录存在时设 ACL
//   ③ ★★ 非法 SID 必须报错
//   ④ ★★ Registered 运行时不设 ACL
//   ⑤ ★ resolve_helper_protected 的顺序：先复制再设 ACL

const SRC_H1 = 'sandbox/src/helper_materialization.rs';
const SRC_A8 = 'sandbox/src/acl_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-h1acl';
const BACKUP_A8 = '.loop/fusion/.bt-backup-a8prot';

if (fs.existsSync(BACKUP)) {
  fs.writeFileSync(SRC_H1, fs.readFileSync(BACKUP, 'utf8'));
  fs.unlinkSync(BACKUP);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复 H1\n');
}
if (fs.existsSync(BACKUP_A8)) {
  fs.writeFileSync(SRC_A8, fs.readFileSync(BACKUP_A8, 'utf8'));
  fs.unlinkSync(BACKUP_A8);
  console.log('⚠ 检测到上次异常中断，已从 backup 恢复 A8\n');
}

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origH1Raw = fs.readFileSync(SRC_H1, 'utf8');
const origH1Len0 = Buffer.byteLength(origH1Raw, 'utf8');
const origH1Crlf = (origH1Raw.match(/\r\n/g) || []).length > (origH1Raw.match(/(?<!\r)\n/g) || []).length;
const origH1 = origH1Raw.replace(/\r\n/g, '\n');
const origA8 = fs.readFileSync(SRC_A8, 'utf8');
fs.writeFileSync(BACKUP, origH1);
fs.writeFileSync(BACKUP_A8, origA8);

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'helper_materialization'], {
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
    const crashed = typeof r.status === 'number' && r.status >= 0xC0000000;
    if (crashed) return { kind: 'crashed', passed: 0, failed: 0, names: [`exit ${r.status}`] };
    return { kind: 'suspect_empty', passed: 0, failed: 0, names: [] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  const a = runTestsOnce();
  if (a.kind === 'pass' || a.kind === 'test_fail' || a.kind === 'crashed') return a;
  return runTestsOnce();
}

/* 场景：可同时破坏 H1 或 A8 */
function scenario(label, from, to, expectFail, which = 'h1') {
  const srcPath = which === 'a8' ? SRC_A8 : SRC_H1;
  const srcOrig = which === 'a8' ? origA8 : origH1;

  const modified = srcOrig.replace(from, to);
  if (modified === srcOrig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  try {
    fs.writeFileSync(srcPath, modified, 'utf8');
    const r = runTests();
    const correct = expectFail ? (r.kind === 'test_fail' || r.kind === 'crashed') : r.kind === 'pass';

    console.log(`  [${label}]`);
    if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
    else if (r.kind === 'crashed') console.log(`    💥 崩溃 → 有效捕获`);
    else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
    else if (r.kind === 'test_fail') {
      console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
      if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
    } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
    console.log(`    ${correct ? '✅' : '❌'}`);
    return correct;
  } finally {
    fs.writeFileSync(srcPath, srcOrig, 'utf8');
  }
}

console.log('=== 破坏验证：H1 ACL 接线 + A8 PROTECTED_DACL 修正 ===\n');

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

// ① ★★★★★ A8：去掉 PROTECTED_DACL（继承 ACE 保留）
results.push(scenario(
  '① ★★★★★ A8 去掉 PROTECTED_DACL（继承 ACE 保留）',
  `    let security_info = windows::Win32::Security::OBJECT_SECURITY_INFORMATION(
        DACL_SECURITY_INFORMATION.0 | PROTECTED_DACL_SECURITY_INFORMATION,
    );`,
  `    let security_info = DACL_SECURITY_INFORMATION;`,
  true,
  'a8',
));

// ② ★★★ H1：protect_bin_dir 直接返回 Ok(true) 不设 ACL
results.push(scenario(
  '② ★★★ protect_bin_dir 不真正设 ACL',
  `    crate::acl_win::apply_protected_sddl(&bin, &sddl)?;

    Ok(true)`,
  `    let _ = &sddl;
    Ok(true)`,
  true,
));

// ③ ★★ H1：目录不存在时也返回 Ok(true)（语义错）
results.push(scenario(
  '③ ★★ 目录不存在时仍返回 Ok(true)',
  `    if !bin.is_dir() {
        /* 目录还没建 → 无需设置（下次复制时会建，建完再调本函数） */
        return Ok(false);
    }`,
  `    /* 破坏：不检查目录是否存在 */`,
  true,
));

// ④ ★★★ H1：非法 SID 时静默成功
results.push(scenario(
  '④ ★★★ 非法 SID 时静默成功',
  `    crate::acl_win::apply_protected_sddl(&bin, &sddl)?;`,
  `    let _ = crate::acl_win::apply_protected_sddl(&bin, &sddl);
    /* 破坏：忽略错误 */`,
  true,
));

// ⑤ ★★ H1：Registered 运行也设 ACL
results.push(scenario(
  '⑤ ★★ Registered 运行也设 ACL（多余操作）',
  `        HelperResolution::DirectSource { .. } => {
            /*
             * 〔Registered 运行时：不物化 → 不需要设 ACL〕
             * 它直接使用包内的文件（包本身由系统保护）。
             */
        }`,
  `        HelperResolution::DirectSource { .. } => {
            /* 破坏：也设 ACL */
            let _ = protect_bin_dir(jlc_home, real_user_sid);
        }`,
  true,
));

// ⑥ ★★ H1：resolve_helper_protected 不调 protect_bin_dir
results.push(scenario(
  '⑥ ★★★ resolve_helper_protected 忘了设 ACL（核心缺口）',
  `            protect_bin_dir(jlc_home, real_user_sid)?;`,
  `            /* 破坏：忘了设 ACL */`,
  true,
));

// ⑦ 无害改动
results.push(scenario(
  '⑦ 无害改动（只改注释，应仍通过）',
  '//! H1：',
  '//! H1（注释改了）：',
  false,
));

const final = runTests();
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);

/* 文件完整性 */
let integrityOk = true;
for (const [p, o] of [[SRC_H1, origH1], [SRC_A8, origA8]]) {
  const now = fs.readFileSync(p, 'utf8');
  const same = Buffer.byteLength(now, 'utf8') === Buffer.byteLength(o, 'utf8');
  console.log(`[文件完整性] ${p.split('/').pop()} → ${same ? '✅' : '❌'}`);
  if (!same) integrityOk = false;
}

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}
try { if (fs.existsSync(BACKUP_A8)) fs.unlinkSync(BACKUP_A8); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && integrityOk;
console.log('6 个破坏被捕获 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
