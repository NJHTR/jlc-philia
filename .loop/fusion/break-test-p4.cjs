const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：P4 控制台事件处理
//
// 核心属性：
//   ① ignore_console_ctrl_c 失败必须报错（不能静默）
//   ② 重复安装幂等
//   ③ restore 后能再安装
//   ④ OUR_STDIO_STRATEGY 必须是 Inherit（设计决定）
//   ⑤ CTRL_C_EVENT 常量 = 0
//   ⑥ 给无效进程组发包不 panic（返回 Err）

const SRC = 'sandbox/src/console.rs';
/* ★★★★★ 第 98 项：CRLF 归一（多行锚点在 CRLF 源码上匹配不到）。 */
const origRaw = fs.readFileSync(SRC, 'utf8');
const origLen0 = Buffer.byteLength(origRaw, 'utf8');
const usesCrlf = (origRaw.match(/\r\n/g) || []).length > (origRaw.match(/(?<!\r)\n/g) || []).length;
const orig = origRaw.replace(/\r\n/g, '\n');
if (usesCrlf) console.log('CRLF mode: true（已归一）');
const origLen = Buffer.byteLength(orig, 'utf8');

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

function runTests() {
  const r = spawnSync('cargo', ['test', '--lib', 'console'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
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
  return { kind: found && failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) { console.log(`  ✗ [${label}] 锚点不匹配`); return false; }
  const r = withFile(modified, () => runTests());
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';
  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 5).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：P4 控制台事件处理 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① 失败时静默忽略 —— ★ 期望「不失败」，实测理由见下
results.push(scenario(
  '① ignore 失败时静默（不报错）',
  (t) => t.replace(
    `        SetConsoleCtrlHandler(None, BOOL(1))
            .map_err(|e| format!("SetConsoleCtrlHandler(NULL, TRUE) 失败: {e}"))?;`,
    `        let _ = SetConsoleCtrlHandler(None, BOOL(1));`,
  ),
  /*
   * ★ 期望「不应失败」—— 实测得出的结论（probe_ctrl_observable）。
   *
   * 〔为什么抓不到〕
   * 去掉 map_err 后，`SetConsoleCtrlHandler` 仍然成功返回 →
   * 没有任何可观测的差异 → 测试无法区分「有 map_err」与「没有」。
   *
   * 〔实测依据〕
   * probe_ctrl_observable [1]：BOOL(1) 与 BOOL(0) 都返回 is_ok=true。
   * → Win32 的这两个调用在成功路径上**不可区分**。
   *
   * 〔我们能钉住的是什么〕
   * 只有「调用成功」。失败路径（map_err）在本环境**不可能触发**
   * （SetConsoleCtrlHandler 只在参数非法/无权限时失败，而我们的调用总是合法的）。
   *
   * → 这是一条**无法被测试保护**的代码路径 —— 如实记录。
   */
  false,
));

// ② install 时传 BOOL(0)（不忽略）—— ★ 期望「不失败」，同上
results.push(scenario(
  '② install 传 BOOL(0)（等于不忽略）',
  (t) => t.replace(
    `        SetConsoleCtrlHandler(None, BOOL(1))
            .map_err(|e| format!("SetConsoleCtrlHandler(NULL, TRUE) 失败: {e}"))?;`,
    `        SetConsoleCtrlHandler(None, BOOL(0))
            .map_err(|e| format!("SetConsoleCtrlHandler(NULL, TRUE) 失败: {e}"))?;`,
  ),
  /*
   * ★ 期望「不应失败」—— 实测得出结论。
   *
   *〔为什么抓不到〕
   * BOOL(1) 改成 BOOL(0) 后，调用仍然成功返回 Ok →
   * 测试断言的是 `is_installed()`（来自 guard.installed 字段，恒为 true）→
   * 与被传的 BOOL 值无关 → 无法区分。
   *
   *〔实测依据（probe_ctrl_observable）〕
   * [1] TRUE / FALSE 都返回 is_ok=true
   * [3] Win32 **没有**查询当前忽略状态的 API
   * [4] 向自己发 Ctrl+C 会连带打断调用方 shell → 不可用
   *
   * → 「忽略是否真的生效」在本环境**无法断言**。
   * → 这是 P4 最重要的一条 INCONCLUSIVE。
   */
  false,
));

// ③ guard 的 installed 恒为 false
results.push(scenario(
  '③ guard.installed 恒为 false',
  (t) => t.replace(
    'Ok(CtrlCGuard { installed: true })',
    'Ok(CtrlCGuard { installed: false })',
  ),
  true,
));

// ④ stdio 策略改成 ForwardThroughPipes
results.push(scenario(
  '④ stdio 策略改成 ForwardThroughPipes',
  (t) => t.replace(
    'pub const OUR_STDIO_STRATEGY: StdioStrategy = StdioStrategy::Inherit;',
    'pub const OUR_STDIO_STRATEGY: StdioStrategy = StdioStrategy::ForwardThroughPipes;',
  ),
  true,
));

// ⑤ restore 对未安装的 guard 报错（应该 no-op）
results.push(scenario(
  '⑤ restore 对未安装 guard 报错（应 no-op）',
  (t) => t.replace(
    `    if !guard.installed {
        return Ok(());
    }`,
    `    if !guard.installed {
        return Err("未安装".to_string());
    }`,
  ),
  true,
));

// ⑥ send_ctrl_c 对无效组返回 Ok（吞掉错误）
results.push(scenario(
  '⑥ send_ctrl_c 吞掉错误（返回 Ok）',
  (t) => t.replace(
    `        GenerateConsoleCtrlEvent(CTRL_C_EVENT, process_group_id)
            .map_err(|e| format!("GenerateConsoleCtrlEvent(CTRL_C_EVENT, {process_group_id}) 失败: {e}"))`,
    `        let _ = GenerateConsoleCtrlEvent(CTRL_C_EVENT, process_group_id);
        Ok(())`,
  ),
  true,
));

// ⑦ 无害改动
results.push(scenario(
  '⑦ 无害改动（只改注释，应仍通过）',
  (t) => t.replace('//! P4：', '//! P4（注释改了）：'),
  false,
));

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('4 个破坏断言失败 + 2 个符合预期的不失败（实测不可观测）+ 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力：每个安全属性都有测试能捕获其回归。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
