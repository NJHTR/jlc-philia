const fs = require('fs');
const { spawnSync } = require('child_process');

/*
 * 破坏验证：A12（第 3 版 —— 加固自恢复）
 *
 * 〔第 2 版的两个问题〕
 *   ① 破坏方式产生语法错误 → 「编译失败」不算有力验证
 *   ② **崩溃时不恢复文件** → 下一轮读到的 orig 是污染的
 *      （实测发现：某轮结束后文件是 15221 字节，而干净状态是 12165）
 *
 * 〔本版修正〕
 *   · 用 try/finally 保证任何路径都恢复
 *   · 启动时校验基线「干净」（不含破坏标记）+ 记录原始长度
 *   · 每个场景结束后校验文件已恢复到原始长度
 *   · 破坏方式改成「能编译但行为错」
 */

const SRC = 'sandbox/src/root_guard.rs';

/* ── 读取基线并校验干净 ── */
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8'); /* ★ 用字节数而非字符数 */

const POLLUTION = [
  'if true { let _ = path',
  'if true { let _ = path; return true; }',
  '破坏：',
  'length == 999',
];

console.log('=== 破坏验证：A12（加固版）===\n');
console.log(`[基线校验] 长度 ${origLen} 字节`);
let polluted = false;
for (const p of POLLUTION) {
  if (orig.includes(p)) {
    console.log(`  ❌ 文件含污染标记: ${JSON.stringify(p)}`);
    polluted = true;
  }
}
if (polluted) {
  console.log('  → 基线不干净，必须先恢复（可能上一轮崩溃）');
  process.exitCode = 1;
  process.exit(1);
}
console.log('  ✅ 基线干净');

/** 保证恢复的辅助：所有写操作都经它 */
function withFile(content, fn) {
  try {
    fs.writeFileSync(SRC, usesCrlf ? content.replace(/\n/g, '\r\n') : content, 'utf8');
    return fn();
  } finally {
    fs.writeFileSync(SRC, origRaw, 'utf8');
    /* ★ 恢复后立即校验长度 */
    const now = fs.statSync(SRC).size;
    if (now !== origLen) {
      console.log(`  ⚠ 恢复异常！当前 ${now} 字节，应为 ${origLen}`);
    }
  }
}

function runLib() {
  const r = spawnSync('cargo', ['test', '--lib', 'root_guard'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  const out = (r.stdout || '') + (r.stderr || '');
  const m = /test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/.exec(out);
  const names = out
    .split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));
  /* 只认真正的编译错误（E 开头的代码 或 could not compile） */
  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && !m) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  if (!m) return { kind: 'unknown', detail: '无匹配', names: [] };
  return { kind: m[3] === '0' ? 'pass' : 'test_fail', passed: Number(m[2]), failed: Number(m[3]), names };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) {
    console.log(`  ✗ [${label}] 锚点不匹配`);
    return false;
  }
  if (Buffer.byteLength(modified, 'utf8') === origLen) {
    console.log(`  ⚠ [${label}] 长度未变 —— 可疑`);
  }

  const r = withFile(modified, () => runLib());

  let correct;
  if (expectFail) correct = r.kind === 'test_fail';   /* ★ 必须断言失败 */
  else correct = r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed → 通过`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${r.names.join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败（不算有力）: ${r.detail}`);
  else console.log(`    未知: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

const base = runLib();
console.log(`\n[基线测试] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

/* ① 词法判据不拒根：改成「只在有盘符且无 Normal 时返回 false」
 *    → 能编译，但所有根形态都不拒 */
results.push(
  scenario(
    '① 词法判据不拒根（改成永远 false，能编译）',
    (t) =>
      t.replace(
        `    let s = path.to_string_lossy();
    let stripped = s.trim_matches(|c| c == '\\\\' || c == '/');
    if stripped.is_empty() {
        return true;
    }`,
        `    let s = path.to_string_lossy();
    let stripped = s.trim_matches(|c| c == '\\\\' || c == '/');
    if stripped.is_empty() {
        return false; /* 破坏：本该返回 true */
    }`,
      ),
    true,
  ),
);

/* ② 词法判据对 Normal 组件不返回 false（误拒一切） */
results.push(
  scenario(
    '② 词法判据对 Normal 组件不返回 false（误拒一切）',
    (t) =>
      t.replace(
        '            Component::Normal(_) | Component::CurDir | Component::ParentDir => return false,',
        '            Component::Normal(_) | Component::CurDir | Component::ParentDir => {}',
      ),
    true,
  ),
);

/* ③ 句柄判据漏掉根（能编译） */
results.push(
  scenario(
    '③ 句柄判据漏掉根（length==1 → ==999）',
    (t) => t.replace('if length == 1 && buffer[0]', 'if length == 999 && buffer[0]'),
    true,
  ),
);

/* ④ temp 用字符串前缀而非组件比较（只改判定逻辑，保留大小写比较那一行） */
results.push(
  scenario(
    '④ temp 用字符串前缀而非组件比较',
    (t) =>
      t.replace(
        `        let same_prefix = (0..ws_len).all(|i| {
            ws[i]
                .to_string_lossy()
                .eq_ignore_ascii_case(&tp[i].to_string_lossy())
        });
        if same_prefix {`,
        `        /* 破坏：改用字符串前缀（会把 C:\\ws2 误判为在 C:\\ws 内） */
        let _ = (&ws, &tp);
        let ws_s = workspace.to_string_lossy().to_lowercase();
        let tp_s = temp.to_string_lossy().to_lowercase();
        if tp_s.starts_with(&ws_s) {`,
      ),
    true,
  ),
);

/* ⑤ 大小写敏感（把 eq_ignore_ascii_case 换成 eq —— 最简单可靠的破坏） */
results.push(
  scenario(
    '⑤ 大小写敏感（eq_ignore_ascii_case → eq）',
    (t) =>
      t.replace(
        '.eq_ignore_ascii_case(&tp[i].to_string_lossy())',
        '.eq(&tp[i].to_string_lossy())',
      ),
    true,
  ),
);

/* ⑥ 无害改动 */
results.push(
  scenario(
    '⑥ 无害改动（只改注释，应仍通过）',
    (t) => t.replace('//! A12：', '//! A12（注释改了）：'),
    false,
  ),
);

const final = runLib();
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);

/* 最终文件完整性校验 */
const finalLen = fs.statSync(SRC).size;
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('破坏场景全部断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力：每个场景都是断言失败（不是编译错误的功劳），且文件已完整恢复。**');
} else {
  console.log('✗ 有场景不符（详见上方）。');
  process.exitCode = 1;
}
