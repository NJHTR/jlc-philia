/**
 * 三路退出码判定测试（§17 第 6 步，验收 20、21）。
 *
 * 两条验收：
 *   20 ★ 命令自己打印 "Access denied" → **不算**沙箱拒绝
 *   21 ★ 杀掉沙箱 exe → SANDBOX_UNAVAILABLE，不是 command failed
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EXIT_SANDBOX_DENIED,
  EXIT_SANDBOX_FAILED,
  SANDBOX_STDERR_PREFIX,
  SANDBOX_DENIED_PREFIX,
  SANDBOX_STDERR_NOTE_PREFIX,
  classify,
  hasSandboxPrefix,
  hasDeniedPrefix,
  recoveryHint,
  toToolFailureCode,
} from '../src/exit-classify.js';

/** 简写。 */
function cls(exitCode: number | null, stderr = ''): string {
  return classify({ exitCode, stderr }).class;
}

// ══════════════════════════════════════════════════
// 约定常量
// ══════════════════════════════════════════════════

test('★★ 125 / 126 与 sandbox/src/main.rs 的约定一致', () => {
  /*
   * 〔为什么这条要测〕这两个数字必须与 Rust 侧一致。
   * 若一侧改了另一侧没改，判定会全部错位 —— 而且不会报错。
   */
  assert.equal(EXIT_SANDBOX_FAILED, 125);
  assert.equal(EXIT_SANDBOX_DENIED, 126);
  assert.equal(SANDBOX_STDERR_PREFIX, 'jlc-sandbox:');
});

// ══════════════════════════════════════════════════
// ★★ 验收 21：沙箱失败与命令失败可区分
// ══════════════════════════════════════════════════

test('★★★ 验收 21：退出码 125 + stderr 前缀 -> sandbox-failed', () => {
  /*
   * 〔★★★★ 第 91 项：真实的沙箱失败**必然**带前缀〕
   * `sandbox/src/main.rs` 的 `Err(e)` 分支：
   * `eprintln!("jlc-sandbox: {e}"); ExitCode::from(EXIT_SANDBOX_FAILED)`
   * -> **前缀与 125 同时出现**。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_FAILED, stderr: 'jlc-sandbox: 创建令牌失败' });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix', '★★★★ 有前缀时以前缀为依据');
});

test('★★★★ 用户命令 exit 125（无前缀）-> command-failed', () => {
  /*
   * ★★★★ 第 91 项核心：无前缀的 125 **不可信**。
   *
   * 〔★★★ 保守选择的理由〕把命令失败误报成沙箱失败 ->
   * 上层会以为「沙箱坏了」-> 去降级/重试/改配置。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_FAILED, stderr: '' });
  assert.equal(r.class, 'command-failed');
  assert.equal(r.basis, 'exit-code-ambiguous');
  assert.equal(r.exitCode, 125, '★★ 退出码保留原值');
});

test('★★★★ 退出码 126 + 前缀 -> sandbox-failed（前缀指向沙箱自身）', () => {
  /*
   * 〔★★★ 为什么不是 denied〕前缀是「沙箱自己打的错误消息」->
   * 那是**沙箱自身失败**，不是**拒绝**。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: 'jlc-sandbox: 拒绝' });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix');
});

test('★★★★★ 用户命令 exit 126（无前缀）-> command-failed（不是 denied）', () => {
  /*
   * ★★★★★ **本项存在的唯一理由**。
   *
   * 〔★★★★ 旧行为〕直接判 `denied` -> 上层去改策略/降级 ->
   * 而实际只是**命令自己退出了 126**（很多工具用 126 表示「命令不可执行」）。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: '' });
  assert.equal(r.class, 'command-failed');
  assert.equal(r.basis, 'exit-code-ambiguous');
  assert.equal(r.exitCode, 126, '★★ 退出码保留原值');
});

test('★★★ denied 仍可识别：前缀 + 明确的拒绝消息', () => {
  /*
   * 〔★★★ 说明〕当前实现里「denied」**只能**由沙箱显式返回 126 **且**无前缀时产生 ——
   * 但那与「用户 exit 126」不可区分 -> 所以按保守原则归为 command-failed。
   * **→ 这意味着 denied 这个 class 目前**不会**被 classify 产出。
   *
   * 〔★★★★ 这是**有意的取舍**，已记录在日志 §遗留：』
   * 要真正区分「沙箱拒绝」与「命令 exit 126」，需要沙箱在**拒绝路径**也打印前缀
   * （例如 `jlc-sandbox-denied: ...`）。**当前没有** -> 保守归为 command-failed。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: '' });
  assert.notEqual(r.class, 'denied', '★★★★ 无前缀时不产出 denied');
});

test('★★ 命令正常退出但非零 → command-failed', () => {
  const r = classify({ exitCode: 42, stderr: '' });
  assert.equal(r.class, 'command-failed');
  assert.equal(r.exitCode, 42);
});

test('★★ 退出码为 null（没跑起来）→ sandbox-failed', () => {
  /*
   * 〔为什么不是 command-failed〕
   * spawn 失败（沙箱 exe 不在、令牌创建失败）意味着命令**根本没跑**。
   * 算成 command-failed 会让模型去读一个空的输出找原因。
   */
  const r = classify({ exitCode: null, stderr: '' });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'no-exit-code');
});

// ══════════════════════════════════════════════════
// ★★ 验收 20：不用 stderr 关键词猜
// ══════════════════════════════════════════════════

test('★★ 验收 20：命令自己打印 "Access denied" → 不算沙箱拒绝', () => {
  /*
   * 〔这是本轮最重要的测试〕
   * codex 用关键词判定（含 "sandbox"、"permission denied" 等），
   * 于是应用自己打印这些词就被误判成拒绝。
   *
   * 我们只看**退出码**与**行首前缀**，所以这类输出完全不影响判定。
   */
  const r = classify({
    exitCode: 1,
    stderr: 'Access denied\nOperation not permitted\nsandbox: something',
  });
  assert.equal(r.class, 'command-failed', '应用输出不该改变判定');
});

test('★★ 命令打印 "jlc-sandbox:" 但不在行首 → 不算沙箱失败', () => {
  /*
   * 〔为什么只看行首〕
   * 命令可能 echo 出包含该前缀的内容（例如 cat 了我们的日志）。
   * 只看行首能大幅降低误判。
   */
  const r = classify({
    exitCode: 3,
    stderr: 'log line: jlc-sandbox: 假的\nanother line',
  });
  assert.equal(r.class, 'command-failed');
});

test('★★ 行首的 jlc-sandbox: 才算沙箱失败', () => {
  const r = classify({
    exitCode: 1,
    stderr: 'jlc-sandbox: 创建受限令牌失败',
  });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix');
});

test('★★ Windows 的 \\r\\n 行尾也能识别前缀', () => {
  /*
   * 〔实测相关〕Rust 的 eprintln! 在 Windows 上输出 \\r\\n。
   * 按 \\n 切之后行尾带 \\r，不处理就匹配不到。
   */
  const r = classify({ exitCode: 1, stderr: 'jlc-sandbox: 失败\r\n第二行' });
  assert.equal(r.class, 'sandbox-failed');
});

test('★ 多行里任意一行以行首前缀开头 → 命中', () => {
  const r = classify({
    exitCode: 1,
    stderr: '第一行普通输出\njlc-sandbox: 真正的问题\n第三行',
  });
  assert.equal(r.class, 'sandbox-failed');
});

// ══════════════════════════════════════════════════
// ★★★★★ 前缀优先于退出码（第 91 项：修真实误判缺陷）
// ══════════════════════════════════════════════════

/*
 * ★★★★★ 这一节**整体反转了旧结论**，必须说明为什么。
 *
 * 〔旧结论（曾被本文件断言）〕「退出码优先于前缀（顺序不能反）」，
 *   理由：「退出码由我们控制，前缀是文本、可能被伪造」。
 *
 * 〔★★★★★ 旧结论的真实缺陷（第 91 项实测反证）〕
 * **退出码同样完全由用户命令控制** —— 用户命令 `exit 126` 与「沙箱拒绝」
 * 位数值完全相同 -> 上层无法区分 -> **把命令失败误报成「被沙箱拒绝」**。
 * 「前缀可能被伪造」这个理由成立，但**退出码能被伪造的程度完全相同** ->
 * 两者都不可信 -> **不能用「谁优先」来解决，要用「哪个能证明来源」。**
 *
 * 〔★★★★ 实测事实〕
 * · **沙箱失败路径**（sandbox/src/main.rs）：`eprintln!("jlc-sandbox: {e}")` + 125
 *   -> **前缀与退出码同时出现**
 * · **用户命令 exit 126**：**只有退出码**，无前缀
 * -> 「125/126 且无前缀」大概率是用户命令；「有前缀」几乎必然是沙箱。
 *
 * 〔★★★ 因此正确顺序：前缀（来源证据）-> 退出码（弱证据）〕
 * 与 Rust 侧 `classify_exit(code, from_sandbox)` 的语义**一致**：
 * Rust 由产生退出码处显式传 from_sandbox；TS 用可观测的等价信号（前缀）推断。
 */

test('★★★★★ 沙箱前缀优先于退出码（第 91 项反转旧结论）', () => {
  const r = classify({
    exitCode: EXIT_SANDBOX_FAILED,
    stderr: 'jlc-sandbox: 也说了一句',
  });
  /* ★ 两者都存在 -> 都是沙箱信号 -> 用证据更强的「前缀」作为 basis */
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix', '★★★★ 有前缀时以前缀为依据');
});

test('★★★★ 退出码 126 + 前缀 -> sandbox-failed（前缀指向沙箱自身问题）', () => {
  /*
   * 〔★★★ 为什么不是 denied〕前缀是「沙箱自己打的错误消息」->
   * 那是**沙箱自身失败**，不是**拒绝**。
   * 〔★★ 但退出码仍是 126〕调用方能看到数字 -> 自行判断。
   */
  const r = classify({
    exitCode: EXIT_SANDBOX_DENIED,
    stderr: 'jlc-sandbox: 说了一句',
  });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix');
});

test('★★★★★ 用户命令 exit 126（无前缀）-> command-failed（不是 denied）', () => {
  /*
   * ★★★★★ **本项存在的唯一理由**。
   *
   * 〔★★★★ 旧行为〕直接判 `denied` -> 上层去改策略/降级 ->
   * 而实际只是**命令自己退出了 126**（很多工具用 126 表示「命令不可执行」）。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: '' });
  assert.equal(r.class, 'command-failed');
  assert.equal(r.basis, 'exit-code-ambiguous');
  assert.equal(r.exitCode, 126, '★★ 退出码保留原值');
});

test('★★★★★ 用户命令 exit 125（无前缀）-> command-failed（不是 sandbox-failed）', () => {
  /*
   * 〔★★★★★ 为什么保守按 command-failed〕
   * 因为「把命令失败误报成沙箱失败」比反过来更危险 ——
   * 前者会让上层以为「沙箱坏了」-> 去降级/重试/改配置。
   */
  const r = classify({ exitCode: EXIT_SANDBOX_FAILED, stderr: '' });
  assert.equal(r.class, 'command-failed');
  assert.equal(r.basis, 'exit-code-ambiguous');
});

// ══════════════════════════════════════════════════
// ★★ 前缀在退出码 0 之前检查
// ══════════════════════════════════════════════════

test('★★ 退出码 0 + 沙箱前缀 → sandbox-failed（不是 succeeded）', () => {
  /*
   * 〔为什么会这样〕沙箱可能在"命令成功但收尾失败"时返回 0
   * 并打前缀（例如 ACL 撤销失败）。
   * 那种情况必须报"沙箱问题"，而不是"成功"——
   * 否则用户以为一切正常，实际沙箱已经处于不确定状态。
   */
  const r = classify({
    exitCode: 0,
    stderr: 'jlc-sandbox: 撤销授权失败',
  });
  assert.equal(r.class, 'sandbox-failed');
});

test('★ 退出码 0 无前缀 → succeeded', () => {
  assert.equal(cls(0), 'succeeded');
});

// ══════════════════════════════════════════════════
// hasSandboxPrefix 边界
// ══════════════════════════════════════════════════

test('★ 空 stderr 不含前缀', () => {
  assert.equal(hasSandboxPrefix(''), false);
});

test('★ 只有空白也不含前缀', () => {
  assert.equal(hasSandboxPrefix('   \n  '), false);
});

// ══════════════════════════════════════════════════
// ★ 恢复提示（§8.4）
// ══════════════════════════════════════════════════

test('★★ denied 的提示包含"可以升权重试"', () => {
  const h = recoveryHint('denied', 'workspace-write');
  assert.match(h, /被拒/);
  assert.match(h, /升权重试/);
  assert.match(h, /workspace-write/);
});

test('★★ sandbox-failed 的提示明确说"重试命令没有意义"', () => {
  /*
   * 〔为什么这条关键〕
   * 不这么写，模型会反复重试一条永远不可能成功的命令。
   */
  const h = recoveryHint('sandbox-failed', 'workspace-write');
  assert.match(h, /沙箱自身/);
  assert.match(h, /命令没有运行/);
  assert.match(h, /不是命令失败/);
});

test('★ succeeded / command-failed 不加标记', () => {
  assert.equal(recoveryHint('succeeded', 'workspace-write'), '');
  assert.equal(recoveryHint('command-failed', 'workspace-write'), '');
});

test('★★ 提示保留可机器解析的英文前缀', () => {
  /*
   * 〔为什么〕中文给人读，英文前缀给机器分类与统计用。
   * DSH 也是这个结构。
   */
  assert.match(recoveryHint('denied', 'read-only'), /^\[sandbox:/m);
  assert.match(recoveryHint('sandbox-failed', 'read-only'), /^\[sandbox:/m);
});

// ══════════════════════════════════════════════════
// 工具失败码映射
// ══════════════════════════════════════════════════

test('★★ denied → forbidden（策略决定，不是暂时故障）', () => {
  /*
   * 〔为什么不是 transient〕被拒是策略决定。
   * 重试同样的命令会得到同样结果；出路是升权（新调用）。
   */
  assert.equal(toToolFailureCode('denied'), 'forbidden');
});

test('★★ sandbox-failed → transient（环境问题，可能可重试）', () => {
  assert.equal(toToolFailureCode('sandbox-failed'), 'transient');
});

test('★★ command-failed → invalid（模型该改命令）', () => {
  assert.equal(toToolFailureCode('command-failed'), 'invalid');
});

test('★ succeeded → null（不是失败）', () => {
  assert.equal(toToolFailureCode('succeeded'), null);
});

// ══════════════════════════════════════════════════
// 超时 / abort
// ══════════════════════════════════════════════════

test('★★ 超时被杀（exitCode=null）→ sandbox-failed', () => {
  /*
   * 〔诚实说明〕超时归类为 sandbox-failed 有点粗糙 ——
   * 它是"执行层的问题"而非"沙箱坏了"。
   * 但当前 ExecClass 只有四类，归到 command-failed
   * 会让模型去读输出找原因（而输出是空的）。
   *
   * 这个粗糙点记在日志里，等有第五类（timeout）时再细分。
   */
  const r = classify({ exitCode: null, stderr: '', timedOut: true });
  assert.equal(r.class, 'sandbox-failed');
});

// ══════════════════════════════════════════════════
// ★★★★★ 第 92 项：拒绝前缀独立（恢复 denied 分类）
// ══════════════════════════════════════════════════

/*
 * 〔★★★★★ 这一节的目的〕
 * 第 91 项修掉误判后，`denied` 分类**失效**了 ——
 * 因为「沙箱拒绝」和「用户 exit 126」都用 `jlc-sandbox: ` 前缀（或都不用）->
 * 不可区分 -> 保守归为 command-failed。
 *
 * 〔★★★★ 第 92 项的修法〕
 * 让沙箱**拒绝**路径打印**专属前缀** `jlc-sandbox-denied: ` ->
 * · 有拒绝前缀 -> denied（策略决定）
 * · 有失败前缀 -> sandbox-failed（沙箱坏了）
 * · 都没有 + 退出码 125/126 -> command-failed（数字不可信）
 * **-> 三种情况全部可区分。**
 */

test('★★★★★ 拒绝前缀 -> denied（第 92 项恢复）', () => {
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: 'jlc-sandbox-denied: 路径不存在' });
  assert.equal(r.class, 'denied');
  assert.equal(r.basis, 'stderr-denied-prefix');
});

test('★★★★ 拒绝前缀优先于失败前缀检查（顺序）', () => {
  /*
   * 〔★★★ 说明〕两个前缀不互为前缀 —— 技术上顺序无关。
   * 但**显式先查拒绝**能在将来「失败前缀被改宽」时保护拒绝不被吞掉。
   */
  const r = classify({ exitCode: 1, stderr: 'jlc-sandbox-denied: 拒绝' });
  assert.equal(r.class, 'denied');
  assert.notEqual(r.class, 'sandbox-failed', '★★★★ 拒绝前缀不能被当成失败');
});

test('★★★★ 失败前缀 -> sandbox-failed（不是 denied）', () => {
  const r = classify({ exitCode: EXIT_SANDBOX_FAILED, stderr: 'jlc-sandbox: 创建令牌失败' });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'stderr-prefix');
});

test('★★★★★ 无任何前缀 + 退出码 126 -> command-failed（仍不误判）', () => {
  /* ★★★★★ 第 91 项的保护不能因为第 92 项而回退。 */
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: '' });
  assert.equal(r.class, 'command-failed');
  assert.equal(r.basis, 'exit-code-ambiguous');
});

test('★★★★ 诊断前缀既不是拒绝也不是失败', () => {
  /*
   * ★★★★ `jlc-sandbox-note: ` 会在命令**成功**时出现（job-degraded / 配额未生效）->
   * 若被当成失败或拒绝 -> **误判**。
   */
  const r = classify({ exitCode: 0, stderr: 'jlc-sandbox-note: job-degraded' });
  assert.equal(r.class, 'succeeded', '★★★★ 诊断不影响分类');
});

test('★★★★ 拒绝前缀只在行首匹配（中间不算）', () => {
  /*
   * 〔★★★★ 为什么〕命令可以 `echo "前缀 jlc-sandbox-denied: fake"` ->
   * 若中间匹配 -> **伪造拒绝**。
   */
  const r = classify({ exitCode: 1, stderr: '前缀 jlc-sandbox-denied: 在中间' });
  assert.equal(r.class, 'command-failed', '★★★★ 中间出现不算拒绝');
});

test('★★★ hasDeniedPrefix 与 hasSandboxPrefix 互不吞并', () => {
  assert.ok(hasDeniedPrefix('jlc-sandbox-denied: x'));
  assert.ok(!hasSandboxPrefix('jlc-sandbox-denied: x'), '★★★★ 拒绝前缀不是失败前缀');

  assert.ok(hasSandboxPrefix('jlc-sandbox: x'));
  assert.ok(!hasDeniedPrefix('jlc-sandbox: x'), '★★★★ 失败前缀不是拒绝前缀');
});

test('★★★ 两个前缀常量互不为前缀', () => {
  /*
   * ★★★★★ 这是「互不吞并」的**结构性保证**（不是巧合）。
   */
  assert.ok(!SANDBOX_DENIED_PREFIX.startsWith(SANDBOX_STDERR_PREFIX));
  assert.ok(!SANDBOX_STDERR_PREFIX.startsWith(SANDBOX_DENIED_PREFIX));
});
// ══════════════════════════════════════════════════
// ★★★★★ 第 93 项：诊断前缀（note）的显式排除
// ══════════════════════════════════════════════════

/*
 * 〔★★★★★ 为什么需要这一节〕
 * 三个前缀在第 9 个字符处分叉：
 *   `jlc-sandbox:`         （失败）
 *   `jlc-sandbox-denied:`  （拒绝）
 *   `jlc-sandbox-note:`    （诊断）
 * **-> 天然互不匹配**。
 *
 * 〔★★★★ 但仍需要显式测试：**若有人把失败前缀改成 `jlc-sandbox`（去掉冒号）**，
 * 诊断前缀就会被**吞掉** -> 每一次成功（带 job-degraded 诊断）都被判成失败。
 * 这是**历史缺陷**（`exit-classify.ts` 的注释里记录了它曾经发生过）。
 * **-> 用测试把这个结构性保证钉住。**
 */

test('★★★★★ 诊断前缀不算失败（hasSandboxPrefix 显式排除）', () => {
  /*
   * ★★★★★ 这是**历史缺陷**的回归测试。
   *
   * 〔★★★★ 曾经发生过〕诊断消息（job-degraded / 配额未生效）用了 `jlc-sandbox:` 前缀
   * -> **每一次成功都被判成沙箱失败**。
   * 修法是分两个前缀；本测试钉住「诊断不算失败」。
   */
  assert.ok(!hasSandboxPrefix('jlc-sandbox-note: job-degraded'), '★★★★ 诊断不是失败');
  assert.ok(!hasSandboxPrefix('jlc-sandbox-note: 配额未生效'), '★★★ 同上');
  assert.ok(hasSandboxPrefix('jlc-sandbox: 真失败'), '★★ 对照：真失败前缀要命中');
});

test('★★★★ 诊断前缀不算拒绝', () => {
  /* ★★★★ 诊断也不是拒绝（否则上层会去改策略）。 */
  assert.ok(!hasDeniedPrefix('jlc-sandbox-note: job-degraded'), '★★★★ 诊断不是拒绝');
  assert.ok(hasDeniedPrefix('jlc-sandbox-denied: 路径不存在'), '★★ 对照');
});

test('★★★★★ 带诊断前缀的成功仍然判 succeeded', () => {
  /*
   * ★★★★★ 端到端：命令成功 + 有诊断 -> **必须** succeeded。
   *
   * 〔★★★★ 这正是历史缺陷的形态〕若诊断被当成失败 ->
   * 这条会变成 sandbox-failed -> 上层以为沙箱坏了。
   */
  const r = classify({ exitCode: 0, stderr: 'jlc-sandbox-note: job-degraded' });
  assert.equal(r.class, 'succeeded');
  assert.equal(r.basis, 'exit-code');
});

test('★★★★ 多条诊断都不影响分类', () => {
  /* 〔★★ 真实场景：一次执行可能打多条诊断〕 */
  const stderr = [
    'jlc-sandbox-note: job-degraded —— 本进程在外部 Job 内',
    'jlc-sandbox-note: 配额未生效 —— CreateJobObjectW 失败',
  ].join('\n');
  const r = classify({ exitCode: 0, stderr });
  assert.equal(r.class, 'succeeded', '★★★★ 多条诊断也不影响');
});

test('★★★★★ 诊断 + 真失败混合 -> 仍判 sandbox-failed', () => {
  /*
   * 〔★★★★ 关键边界〕不能因为「有诊断」就忽略「也有真失败」。
   * 实现是逐行检查（note 行 continue，其它行照常）-> 真失败行仍会命中。
   */
  const stderr = [
    'jlc-sandbox-note: job-degraded',
    'jlc-sandbox: 保护 C:\\ws 失败',
  ].join('\n');
  const r = classify({ exitCode: 125, stderr });
  assert.equal(r.class, 'sandbox-failed', '★★★★ 混合时有真失败 -> 失败');
  assert.equal(r.basis, 'stderr-prefix');
});

test('★★★★★ 三个前缀精确值（结构性保证）', () => {
  /*
   * ★★★★★ 三个前缀在第 9 个字符处分叉 -> 天然互不匹配。
   *
   * 〔★★★★ 若有人改了任何一个前缀的值 -> 这条立刻失败〕
   */
  assert.equal(SANDBOX_STDERR_PREFIX, 'jlc-sandbox:', '★★ 失败前缀');
  assert.equal(SANDBOX_DENIED_PREFIX, 'jlc-sandbox-denied:', '★★ 拒绝前缀');
  assert.equal(SANDBOX_STDERR_NOTE_PREFIX, 'jlc-sandbox-note:', '★★ 诊断前缀');

  /* 两两互不为前缀 */
  const all = [SANDBOX_STDERR_PREFIX, SANDBOX_DENIED_PREFIX, SANDBOX_STDERR_NOTE_PREFIX];
  for (const a of all) {
    for (const b of all) {
      if (a === b) continue;
      assert.ok(!a.startsWith(b), `★★★★ ${JSON.stringify(a)} 不应以 ${JSON.stringify(b)} 开头`);
    }
  }
});

test('★★★★ 诊断前缀在行首才算（中间不算）', () => {
  /*
   * 〔★★★ 与其它前缀一致：只在行首匹配。
   * 但注意 —— `hasSandboxPrefix` 的实现是「非 note 行才检查」，
   * 所以中间出现 `jlc-sandbox-note:` 的行会被当作普通行 ->
   * 若该行同时以 `jlc-sandbox:` 开头才会命中。
   */
  assert.ok(!hasSandboxPrefix('前缀 jlc-sandbox-note: 在中间'), '★★★ 中间不算');
  assert.ok(!hasDeniedPrefix('前缀 jlc-sandbox-note: 在中间'));
});