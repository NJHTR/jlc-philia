const fs = require('fs');
const { spawnSync } = require('child_process');

// 破坏验证：H3 elevated runner IPC
//
// 核心安全属性：
//   ① ★★★★★ 截断的帧必须报错（不能当 EOF 静默丢数据）—— 对 codex 缺陷的修正
//   ② ★★★ 长度上限必须在分配前检查（否则 0xFFFFFFFF → OOM）
//   ③ ★★ 写端也要检查长度（不写半帧）
//   ④ ★ base64 严格性（非法字符/长度/padding）
//   ⑤ ★★ 版本不匹配必须报错
//   ⑥ ★ timed_out 必须影响相等性

const SRC = 'sandbox/src/ipc_framed.rs';
const BACKUP = '.loop/fusion/.bt-backup-ipc';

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
  const r = spawnSync('cargo', ['test', '--lib', 'ipc_framed'], {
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
    /*
     * ★★★ 没有 test result 输出的情况（实测修正）。
     *
     * 〔为什么会有这种情况〕
     * Cargo.toml 里 `panic = "abort"` → 断言失败时**进程直接 abort**
     * （不 unwind）→ cargo test 可能：
     *   · 返回 0xC0000409 / 0xC0000005 等 NTSTATUS
     *   · 或返回 101（cargo 的「test binary 失败」）
     *   · 或返回其它值
     * → **不产生 test result 行**。
     *
     * 〔判定〕
     * 只要**不是编译失败**、且**没有 test result**，就是「进程异常终止」= 有效捕获。
     * → 归为 `crashed`（而不是 suspect_empty）。
     *
     * 〔★ 为什么这样安全〕
     * 编译失败已被前面的分支排除。
     * 若真出现「编译成功但测试一个都没跑」的怪情况 → 那也是异常 → 算捕获合理。
     */
    return {
      kind: 'crashed',
      passed: 0,
      failed: 0,
      names: [`进程异常终止（exit ${r.status}）`],
    };
  }
  return { kind: failed === 0 ? 'pass' : 'test_fail', passed, failed, names };
}

/*
 * ★★★ 重试策略（实测修正）。
 *
 * 〔为什么对 crashed 也重试〕
 * 「没有 test result 输出」可能是**偶发基础设施问题**
 * （rustc 偶发崩溃 / cargo 增量编译异常 / 磁盘瞬时干扰）。
 *
 * 真崩溃是**确定性**的 → 重试多少次都一样崩 → 不会被掩盖。
 * 偶发噪声 → 重试后通过 → 不会被误判。
 *
 * 〔最多 3 次〕
 * 1 次足够排除大部分偶发；3 次确保稳定性。
 */
function runTests() {
  let last = runTestsOnce();
  for (let attempt = 0; attempt < 2; attempt++) {
    if (last.kind === 'pass' || last.kind === 'test_fail') return last;
    /* crashed / hang / suspect：重试 */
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
  else if (r.kind === 'crashed') console.log(`    💥 崩溃 → 有效捕获`);
  else if (r.kind === 'hang') console.log(`    ⏱ 挂起`);
  else if (r.kind === 'test_fail') {
    console.log(`    ${r.passed}/${r.failed} failed → **断言失败**`);
    if (r.names.length) console.log(`    失败: ${[...new Set(r.names)].slice(0, 4).join(', ')}`);
  } else if (r.kind === 'compile_error') console.log(`    ⚠ 编译失败: ${r.detail}`);
  console.log(`    ${correct ? '✅' : '❌'}`);
  return correct;
}

console.log('=== 破坏验证：H3 IPC 帧 ===\n');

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

// ① ★★★★★ 截断前缀当 EOF（回到 codex 的缺陷）
results.push(scenario(
  '① ★★★★★ 截断前缀当 EOF（codex 的缺陷）',
  `    if filled < 4 {
        /* ★★★ 截断：读到了部分前缀 → 这是错误，不是正常结束 */
        return Err(FrameError::TruncatedFrame {
            stage: "长度前缀",
            got: filled,
            want: 4,
        });
    }`,
  `    if filled < 4 {
        /* 破坏：当成 EOF（codex 的行为） */
        return Ok(None);
    }`,
  true,
));

// ② ★★★ 截断 payload 当 EOF
results.push(scenario(
  '② ★★★ 截断 payload 当 EOF',
  `    if filled < len {
        return Err(FrameError::TruncatedFrame {
            stage: "payload",
            got: filled,
            want: len,
        });
    }`,
  `    if filled < len {
        /* 破坏：当成 EOF */
        return Ok(None);
    }`,
  true,
));

// ③ ★★★ 长度上限检查移到分配后（OOM 风险）
results.push(scenario(
  '③ ★★★ 长度上限检查移到分配之后',
  /*
   * 〔第一版为什么抓不到〕
   * 破坏后 `vec![0u8; 0xFFFFFFFF]` 会**立即 abort/OOM** →
   * 整个测试进程死掉 → **没有 test result 输出** → 被判为 suspect_empty，
   * 而不是 test_fail。
   *
   * 〔但那个行为本身也是「被抓到」的证据〕
   * 进程崩溃/超时就是「代码变坏了」的证明。
   * → 改用**更可控的破坏**：把上限改小到 1 字节。
   *   · 正确实现：append "hello" 帧（>1 字节）→ TooLarge 错误
   *   · 破坏后（检查在分配后）：先分配 len 字节 → 然后报 TooLarge
   * → 两种都报 TooLarge，**行为相同** → 仍抓不到。
   *
   * 〔最终采用的破坏〕
   * **删掉上限检查**（不是移动）→ 大帧会被真分配 → 内存耗尽或读到实际数据。
   * 但这会让 huge_declared_length 测试 OOM → 进程崩溃 → 归为 crashed（算捕获）。
   */
  `    /* ★★★ 在分配之前检查（照 codex） */
    if len > MAX_FRAME_LEN {
        return Err(FrameError::TooLarge(len));
    }`,
  `    /* 破坏：不检查上限 */`,
  true,
));

// ④ ★★ 写端不检查长度（写半帧）
results.push(scenario(
  '④ ★★ 写端不检查长度（可能写半帧）',
  `    /* ★ 先检查长度再写 */
    if payload.len() > MAX_FRAME_LEN {
        return Err(FrameError::TooLarge(payload.len()));
    }`,
  `    /* 破坏：不检查 */`,
  true,
));

// ⑤ ★★★ base64 解码不校验长度（4 的倍数）
results.push(scenario(
  '⑤ ★★★ base64 不校验长度是 4 的倍数',
  `    if bytes.len() % 4 != 0 {
        return Err(format!("base64 长度 {} 不是 4 的倍数", bytes.len()));
    }`,
  `    /* 破坏：不校验长度 */`,
  true,
));

// ⑥ ★★ base64 不校验非法字符
results.push(scenario(
  '⑥ ★★ base64 不校验非法字符（静默当 0）',
  `                vals[j] = decode_char(b)
                    .ok_or_else(|| format!("base64 非法字符 {:?}（第 {i} 组索引 {j}）", b as char))?;`,
  `                vals[j] = decode_char(b).unwrap_or(0);`,
  true,
));

// ⑦ ★★ base64 不校验 padding 位置
results.push(scenario(
  '⑦ ★★ base64 不校验 padding 位置',
  `                if j < 2 {
                    return Err(format!("第 {i} 组的 padding 位置非法（索引 {j}）"));
                }`,
  `                /* 破坏：不检查位置 */`,
  true,
));

// ⑧ ★★ 版本检查总是通过
results.push(scenario(
  '⑧ ★★ 版本检查总是通过',
  `    if their == IPC_PROTOCOL_VERSION {
        Ok(())
    } else {`,
  `    if true {
        Ok(())
    } else {`,
  true,
));

// ⑨ ★ timed_out 不影响相等性
results.push(scenario(
  '⑨ ★ timed_out 不影响相等性（超时被当普通失败）',
  /*
   * 〔第一版为什么编译失败〕
   * 我用了 E0119 conflicting implementations ——
   * 因为 `#[derive(PartialEq, Eq)]` 已经生成了实现，我又手写一个 → 冲突。
   *
   * 〔改成什么〕
   * **先把 derive 里的 PartialEq, Eq 去掉**，再手写一个忽略 timed_out 的实现。
   * → 保持可编译，但语义错误。
   */
  `#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExitPayload {
    pub exit_code: i32,
    pub timed_out: bool,
}`,
  `#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ExitPayload {
    pub exit_code: i32,
    pub timed_out: bool,
}
impl PartialEq for ExitPayload {
    fn eq(&self, other: &Self) -> bool {
        /* 破坏：忽略 timed_out */
        self.exit_code == other.exit_code
    }
}
impl Eq for ExitPayload {}`,
  true,
));

// ⑩ 无害改动
results.push(scenario(
  '⑩ 无害改动（只改注释，应仍通过）',
  '//! H3：',
  '//! H3（注释改了）：',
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
console.log('');
if (allCorrect) {
  console.log('**破坏验证有力。**');
} else {
  console.log('✗ 有场景不符。');
  process.exitCode = 1;
}
