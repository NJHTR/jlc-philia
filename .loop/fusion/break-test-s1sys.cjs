const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：S1 系统调用层
//
// 〔★★★ 为什么只测「参数构造 + 判定逻辑」〕
// 真实启动会弹 UAC → 阻塞 90+ 秒 → 测试挂死。
// → 本模块的破坏验证只能覆盖**纯逻辑部分**。
// → 真实启动路径标记 INCONCLUSIVE。
//
// 核心安全属性：
//   ① ★★★ verb 必须是 runas（否则不提权）
//   ② ★★★ fMask 必须含 NOCLOSEPROCESS（否则拿不到 hProcess）
//   ③ ★★★ fMask 必须含 NOASYNC（否则无消息循环线程可能挂起）
//   ④ ★ nShow 必须是 0（SW_HIDE）
//   ⑤ ★★★ 用户取消（1223）必须与普通失败区分
//   ⑥ ★ quote_arg：引号/反斜杠/空格转义正确

const SRC = 'sandbox/src/setup_helper_win.rs';
const BACKUP = '.loop/fusion/.bt-backup-setup_helper_win';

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
  /* ★ 超时 180 秒（I5 那一轮的教训：每轮破坏要重新编译约 20 秒） */
  const r = spawnSync('cargo', ['test', '--lib', 'setup_helper_win'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 180000, killSignal: 'SIGKILL',
  });
  if (r.error && r.error.code === 'ETIMEDOUT') {
    return { kind: 'hang', passed: 0, failed: 0, names: [] };
  }
  const out = (r.stdout || '') + (r.stderr || '');
  let passed = 0, failed = 0, found = false;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    found = true; passed += Number(m[2]); failed += Number(m[3]);
  }
  const names = out.split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));

  const compileFailed = /error\[E\d+\]/.test(out)
    || /could not compile .* due to/.test(out)
    || /failed to load bitcode/.test(out);
  if (compileFailed && !found) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }

  if (!found) {
    const crashed = r.status === 3221225477
      || /0xC0000005/.test(out)
      || /ACCESS_VIOLATION/i.test(out)
      || (typeof r.status === 'number' && r.status >= 0xC0000000);
    if (crashed) return { kind: 'crashed', passed: 0, failed: 0, names: [`ACCESS_VIOLATION (exit ${r.status})`] };
    return { kind: 'suspect_empty', passed: 0, failed: 0, names: [] };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function runTests() {
  const a = runTestsOnce();
  if (a.kind === 'pass' || a.kind === 'test_fail' || a.kind === 'crashed') return a;
  return runTestsOnce();
}

function scenario(label, from, to, expectFail) {
  const modified = orig.replace(from, to);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }

  const r = withFile(modified, () => runTests());
  const correct = expectFail
    ? (r.kind === 'test_fail' || r.kind === 'crashed')
    : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'crashed') console.log(`    💥 进程崩溃 → 有效捕获`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：S1 系统调用层 ===\n');

/* ★ 预热（避免首场景承担编译开销） */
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

// ① verb 改成 open
results.push(scenario(
  '① ★★★ verb 改成 open（不提权）',
  '            verb: "runas".to_string(),',
  '            verb: "open".to_string(),',
  true,
));

// ② fMask 去掉 NOCLOSEPROCESS
results.push(scenario(
  '② ★★★ fMask 去掉 NOCLOSEPROCESS',
  '            mask_flags: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,',
  '            mask_flags: SEE_MASK_NOASYNC,',
  true,
));

// ③ fMask 去掉 NOASYNC
results.push(scenario(
  '③ ★★★ fMask 去掉 NOASYNC',
  '            mask_flags: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,',
  '            mask_flags: SEE_MASK_NOCLOSEPROCESS,',
  true,
));

// ④ show 改成 1
results.push(scenario(
  '④ ★ show 改成 1（窗口可见）',
  '            show: 0, /* SW_HIDE */',
  '            show: 1,',
  true,
));

// ⑤ 用户取消不再区分
results.push(scenario(
  '⑤ ★★★ 用户取消不再区分（当成普通失败）',
  'pub fn is_user_cancelled(last_error: u32) -> bool {\n    last_error == ERROR_CANCELLED\n}',
  'pub fn is_user_cancelled(_last_error: u32) -> bool {\n    false\n}',
  true,
));

// ⑥ quote_arg 不处理引号转义（直接返回）
results.push(scenario(
  '⑥ ★★★ quote_arg 不做转义（直接返回原串）',
  'pub fn quote_arg(arg: &str) -> String {\n    let needs_quotes = arg.is_empty()',
  'pub fn quote_arg(arg: &str) -> String {\n    return arg.to_string();\n    #[allow(unreachable_code)]\n    let needs_quotes = arg.is_empty()',
  true,
));

// ⑦ quote_arg 结尾反斜杠不翻倍
results.push(scenario(
  '⑦ ★★ quote_arg 结尾反斜杠不翻倍',
  '    if backslashes > 0 {\n        out.push_str(&"\\\\".repeat(backslashes * 2));\n    }',
  '    if backslashes > 0 {\n        out.push_str(&"\\\\".repeat(backslashes));\n    }',
  true,
));

// ⑧ 空参数不引号包裹
results.push(scenario(
  '⑧ ★ 空参数不引号包裹',
  '    let needs_quotes = arg.is_empty()\n        || arg',
  '    let needs_quotes = false\n        || arg',
  true,
));

// ⑨ validate 不检查 verb
results.push(scenario(
  '⑨ ★★ validate 不检查 verb',
  '        if !self.uses_runas() {\n            return Err(format!(\n                "verb 必须是 \\"runas\\"（请求提权），实际 {:?}",\n                self.verb\n            ));\n        }',
  '        /* 破坏：不检查 verb */',
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  '//! S1 的系统调用层',
  '//! S1 的系统调用层（注释改了）',
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

try { if (fs.existsSync(BACKUP)) fs.unlinkSync(BACKUP); } catch (e) {}

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('9 个破坏断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力（仅覆盖参数构造与判定逻辑 —— 真实启动未验证）。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
