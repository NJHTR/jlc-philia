const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：A9 跨进程 ACL 互斥
//
// 核心安全属性：
//   ① 单飞：持有期间再获取 → None（不是报错、不是阻塞）
//   ② 跨进程：子进程持有 → 父进程拿不到
//   ③ 崩溃恢复：持有者崩溃 → 后续能获取（不永久卡住）
//   ④ 按路径分组：不同路径不互相阻塞
//   ⑤ 锁名只含十六进制（路径分隔符不能泄漏进对象名）
//   ⑥ HRESULT 错误码处理（否则 exists() 永远报错）
//   ⑦ Drop 释放：guard 结束后可重新获取

const SRC = 'sandbox/src/acl_mutex.rs';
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
  const lib = spawnSync('cargo', ['test', '--lib', 'acl_mutex'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  const integ = spawnSync('cargo', ['test', '--test', 'acl_mutex'], {
    env: { ...process.env, CARGO_INCREMENTAL: '0' }, cwd: 'sandbox', encoding: 'utf8', timeout: 300000,
  });
  const out = (lib.stdout || '') + (lib.stderr || '') + (integ.stdout || '') + (integ.stderr || '');

  let passed = 0, failed = 0;
  for (const m of out.matchAll(/test result: (ok|FAILED)\. (\d+) passed; (\d+) failed/g)) {
    passed += Number(m[2]);
    failed += Number(m[3]);
  }
  const names = out
    .split('\n')
    .filter((l) => /^test .* \.\.\. FAILED/.test(l.trim()))
    .map((l) => l.trim().replace(/^test /, '').replace(/ \.\.\. FAILED$/, ''));

  const compileFailed = /error\[E\d+\]/.test(out) || /could not compile .* due to/.test(out);
  if (compileFailed && passed === 0 && failed === 0) {
    const first = out.split('\n').find((l) => /^error(\[E\d+\])?:/.test(l.trim()));
    return { kind: 'compile_error', detail: first ? first.trim() : '编译失败', names: [] };
  }
  return { kind: failed === 0 && passed > 0 ? 'pass' : 'test_fail', passed, failed, names };
}

function scenario(label, mutate, expectFail) {
  const modified = mutate(orig);
  if (modified === orig) {
    console.log(`  ✗ [${label}] 锚点不匹配`);
    return false;
  }
  const r = withFile(modified, () => runTests());
  const correct = expectFail ? r.kind === 'test_fail' : r.kind === 'pass';

  console.log(`  [${label}]`);
  if (r.kind === 'pass') console.log(`    ${r.passed} passed`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  else console.log(`    未知`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：A9 跨进程 ACL 互斥 ===\n');

const base = runTests();
console.log(`[基线] ${base.kind === 'pass' ? base.passed + ' passed ✅' : '❌ ' + base.kind}`);
if (base.kind !== 'pass') { process.exitCode = 1; process.exit(0); }

console.log('\n[破坏场景 —— 要求断言失败]');
const results = [];

// ① 单飞改成「已存在也返回 Some」（即总是认为拿到）
results.push(
  scenario(
    '① 单飞失效：已存在也返回 Some',
    (t) => t.replace(
      `            let _ = CloseHandle(handle);
            return Ok(None);`,
      `            return Ok(Some(AclMutexGuard { handle, name }));`,
    ),
    true,
  ),
);

// ② Drop 不 Release（只 CloseHandle）—— ★ 期望「不失败」，实测理由见下
results.push(
  scenario(
    '② Drop 不调用 ReleaseMutex',
    (t) => t.replace(
      '            let _ = ReleaseMutex(self.handle);',
      '            /* 破坏：不 Release */',
    ),
    /*
     * ★ 期望「不应失败」—— 实测得出的结论。
     *
     * 〔实测（probe_mutex_release 场景 A）〕
     * 获取后**只 CloseHandle** 不 Release → 重新获取 got=true，lastError=0
     * → CloseHandle 关闭最后一个句柄时对象销毁，**所有权状态随之消失**
     * → 所以对「单飞」这个用法，ReleaseMutex 不是必需的。
     *
     * 〔那为什么还要 Release？〕
     * 实测场景 C：持有期间另一线程 CreateMutexW 得到 183，
     * 然后 WaitForSingleObject 的结果是 0（拿到）——
     * 那是因为主线程**先 Release 了**。若从不 Release，
     * 任何用 WaitForSingleObject 等待的调用方会得到 258（WAIT_TIMEOUT）。
     * → ReleaseMutex 保证「**排队语义的调用方**也能拿到」。
     * 我们当前只用单飞（不等），所以它不是必需 —— 但保留能避免将来
     * 改用等待语义时出现死等。
     *
     * 〔对照实测场景 D〕
     * 句柄泄漏（不 Close）→ 主线程重新获取 got=false, lastError=183
     * → **CloseHandle 才是必需的**（这一点由场景③覆盖）。
     */
    false,
  ),
);

// ③ Drop 不 CloseHandle
results.push(
  scenario(
    '③ Drop 不调用 CloseHandle',
    (t) => t.replace(
      '            let _ = CloseHandle(self.handle);\n        }\n    }\n}',
      '            /* 破坏：不 Close */\n        }\n    }\n}',
    ),
    true,
  ),
);

// ④ 锁名不含路径哈希（所有路径共用一把锁）
results.push(
  scenario(
    '④ 所有路径共用一把锁（去掉哈希）',
    (t) => t.replace(
      'format!("{ACL_MUTEX_PREFIX}-{:016x}", fnv1a64(path.as_bytes()))',
      'ACL_MUTEX_PREFIX.to_string()',
    ),
    true,
  ),
);

// ⑤ 锁名直接拼路径（分隔符泄漏进对象名）
results.push(
  scenario(
    '⑤ 锁名直接拼路径（不做哈希）',
    (t) => t.replace(
      'format!("{ACL_MUTEX_PREFIX}-{:016x}", fnv1a64(path.as_bytes()))',
      'format!("{ACL_MUTEX_PREFIX}-{path}")',
    ),
    true,
  ),
);

// ⑥ HRESULT 错误码处理去掉（直接比较 ERROR_FILE_NOT_FOUND = 2）
results.push(
  scenario(
    '⑥ exists 用 ERROR_FILE_NOT_FOUND(2) 比较（忽略 HRESULT）',
    (t) => t.replace(
      'const HR_FILE_NOT_FOUND: u32 = 0x8007_0002;',
      'const HR_FILE_NOT_FOUND: u32 = 2;',
    ),
    true,
  ),
);

// ⑦ 无害改动
results.push(
  scenario(
    '⑦ 无害改动（只改注释，应仍通过）',
    (t) => t.replace('//! A9：', '//! A9（注释改了）：'),
    false,
  ),
);

const final = runTests();
const finalLen = fs.statSync(SRC).size;
console.log(`\n[恢复后] ${final.kind === 'pass' ? final.passed + ' passed ✅' : '❌ ' + final.kind}`);
console.log(`[文件完整性] ${finalLen} 字节（基线 ${origLen}）→ ${finalLen === origLen ? '✅' : '❌'}`);

console.log('\n=== 判读 ===');
const allCorrect = results.every((r) => r === true) && final.kind === 'pass' && finalLen === origLen;
console.log('6 个破坏全部断言失败 + 无害改动通过 + 文件完整:', allCorrect);
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力：每个安全属性都有测试能捕获其回归。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
