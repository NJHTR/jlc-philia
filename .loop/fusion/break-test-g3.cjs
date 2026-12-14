const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：G3（状态文件的四重保护）
//
// 核心安全属性：
//   ① ★★★★★ FILE_FLAG_OPEN_REPARSE_POINT（本环境不可观测 —— 无 symlink 权限）
//   ② ★★★★★ validate_state_file 拒绝 reparse 属性位（本环境不可观测，但同源逻辑被⑧覆盖）
//   ③ ★★★★★ validate_state_file 拒绝硬链接
//   ④ ★★★ 父目录必须非 reparse（junction）
//   ⑤ ★★★ 保护 ACL（D:P，无 Everyone）
//   ⑥ ★★ truncate(false) + set_len
//   ⑦ ★★ 原子写（不留半个 JSON）
//   ⑧ ★★★★★ reparse 属性位常量值正确

const SRC = 'sandbox/src/deny_read_state.rs';
const SRC2 = 'sandbox/src/no_reparse.rs';
const BACKUP = '.loop/fusion/.bt-backup-g3';
const BACKUP2 = '.loop/fusion/.bt-backup-g3b';
const MARKER = BACKUP + '.active';

function restore() {
  if (fs.existsSync(BACKUP)) {
    fs.writeFileSync(SRC, fs.readFileSync(BACKUP, 'utf8'));
    fs.unlinkSync(BACKUP);
    console.log('⚠ 已恢复 deny_read_state.rs');
  }
  if (fs.existsSync(BACKUP2)) {
    fs.writeFileSync(SRC2, fs.readFileSync(BACKUP2, 'utf8'));
    fs.unlinkSync(BACKUP2);
    console.log('⚠ 已恢复 no_reparse.rs');
  }
  try { if (fs.existsSync(MARKER)) fs.unlinkSync(MARKER); } catch (e) {}
}
restore();

/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const origCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
const orig2 = fs.readFileSync(SRC2, 'utf8');
fs.writeFileSync(BACKUP, orig);
fs.writeFileSync(BACKUP2, orig2);

function withFile(which, content, fn) {
  const src = which === "a" ? SRC : SRC2;
  const o = which === "a" ? orig : orig2;
  try {
    fs.writeFileSync(MARKER, src, 'utf8');
    fs.writeFileSync(src, content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(src, o, 'utf8');
    try { fs.unlinkSync(MARKER); } catch (e) {}
  }
}

function runTestsOnce() {
  const r = spawnSync('cargo', ['test', '--lib', 'deny_read_state'], {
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
  if (!found) return { kind: 'crashed', passed: 0, failed: 0, names: [`exit ${r.status}`] };
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  let last = runTestsOnce();
  for (let a = 0; a < 3; a++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    last = runTestsOnce();
  }
  return last;
}

function scenario(label, which, from, to, expectFail) {
  const o = which === "a" ? orig : orig2;
  const modified = o.replace(from, to);
  if (modified === o) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(which, modified, () => runTests());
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

console.log('=== 破坏验证：G3（状态文件四重保护）===\n');

{
  const t0 = Date.now();
  spawnSync('cargo', ['build', '--lib'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 120000,
  });
  console.log(`[预热] 编译耗时 ${Date.now() - t0} ms\n`);
}

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { restore(); process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景]');
const results = [];

/* ───── ① 去掉 reparse flag（不可观测）───── */
results.push(scenario(
  '① ★★★★★ 去掉 FILE_FLAG_OPEN_REPARSE_POINT（本环境不可观测）',
  "a",
  "            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)",
  "            .custom_flags(0)",
  /*
   * 期望「不应失败」—— 本环境无法观测这个 flag 的效果。
   *
   * 要验证它需要一个**文件 symlink**：
   * · 有 flag → 打开链接本身 → validate_state_file 发现 reparse → 拒绝
   * · 无 flag → 打开链接目标 → 写进目标（危险）
   *
   * 但实测本环境建不了 symlink（mklink exit 1，无「创建符号链接」权限），
   * 而 mklink /J 只能对目录 —— 目录无法作为文件打开 → 两条路径都失败 → 无法区分。
   *
   * 已做的替代验证：
   * · open_state_file_uses_reparse_flag：junction 作文件打开会失败
   * · save_state_rejects_junction_at_target_leaf：叶子是 junction → 报错
   *
   * → 如实标注：reparse flag 的直接效果未验证。
   */
  false,
));

/* ───── ② validate_state_file 属性位（不可观测）───── */
results.push(scenario(
  '② ★★★★★ validate_state_file 不查属性位（本环境不可观测）',
  "a",
  "    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {",
  "    if false {",
  /*
   * 期望「不应失败」—— 这个分支测不到。
   *
   * validate_state_file 只接受 &File → 无法伪造元数据。
   * 能拿到 reparse 对象的唯一途径是文件 symlink → 本环境建不了。
   *
   * 但同一段逻辑已被另一条路径覆盖：
   * 属性位常量与判断在 no_reparse::reject_reparse_directory 里也有 →
   * validate_state_file_rejects_reparse_attribute_directly 直接测那个函数，
   * 破坏场景⑧（改常量 0x400→0x800）已被该测试抓到 ✅
   *
   * → 如实标注：这一处调用点不可观测，但同源逻辑已被 ⑧ 覆盖。
   */
  false,
));

/* ───── ③ 不查硬链接 ───── */
results.push(scenario(
  '③ ★★★★★ 不查硬链接（nNumberOfLinks）',
  "a",
  "    if links != 1 {",
  "    if false {",
  true,
));

/* ───── ④ 父目录不查 reparse ───── */
results.push(scenario(
  '④ ★★★ 父目录不查 reparse（junction 父目录放行）',
  "a",
  "        crate::no_reparse::validate_state_directory(parent)?;",
  "        crate::no_reparse::validate_local_directory_path(parent)?;",
  true,
));

/* ───── ⑤ 不加保护 ACL ───── */
const aclBlock = [
  "    if let Some(sid) = real_user_sid {",
  "        let sddl = crate::setup_marker::protected_sddl(sid);",
  "        crate::acl_win::apply_protected_sddl(&tmp, &sddl)",
  "            .map_err(|e| format!(\"给状态文件加保护 ACL 失败: {e}\"))?;",
  "    }",
].join("\n");

results.push(scenario(
  '⑤ ★★★ 不加保护 ACL（Everyone 可改状态文件）',
  "a",
  aclBlock,
  "    /* 破坏：整块删掉 ACL 保护（保持语法完整） */",
  true,
));

/* ───── ⑥ truncate(true)（不可观测）───── */
results.push(scenario(
  '⑥ ★★ truncate(true)（行为等价，符合预期不可观测）',
  "a",
  "            .truncate(false)",
  "            .truncate(true)",
  /*
   * 期望「不应失败」—— 与 truncate(false) **行为等价**。
   *
   * 因为写后总有 `set_len(bytes.len())` → 文件长度最终一致。
   * truncate(false) 的唯一好处是「写失败时内容不丢」，
   * 但那需要「写成功一半后失败」的场景 —— 测试里难以构造。
   *
   * → 如实标注：**这一层不可观测**（跟随 codex 保留 truncate(false) 写法）。
   */
  false,
));

/* ───── ⑦ 直接写目标文件（非原子）───── */
results.push(scenario(
  '⑦ ★★ 直接写目标文件（非原子，崩溃留半个 JSON）',
  "a",
  "    std::fs::rename(&tmp, path).map_err(|e| {",
  "    std::fs::write(path, &bytes).map_err(|e| {",
  true,
));

/* ───── ⑧ reparse 属性位常量写错 ───── */
results.push(scenario(
  '⑧ ★★★★★ reparse 属性位写错（0x400 → 0x800）',
  "b",
  "    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;",
  "    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0800;",
  true,
));

/* ───── ⑨ 无害改动 ───── */
results.push(scenario(
  '⑨ 无害改动（只改注释，应仍通过）',
  "a",
  "pub fn save_state(",
  "pub fn save_state(/* harmless */",
  false,
));

const final = runTests();
const len = fs.statSync(SRC).size;
const len2 = fs.statSync(SRC2).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] deny_read_state ${len} vs ${Buffer.byteLength(orig)}, no_reparse ${len2} vs ${Buffer.byteLength(orig2)}`);
const intact = len === Buffer.byteLength(orig) && len2 === Buffer.byteLength(orig2);
console.log(`  → ${intact ? '✅' : '❌'}`);

restore();

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && intact;
console.log('5 个破坏被捕获 + 3 个符合预期不可观测 + 无害改动通过 + 双文件完整:', allCorrect);
if (allCorrect) console.log('\n**破坏验证有力。**');
else { console.log('\n❌ 有场景不符。'); process.exitCode = 1; }
