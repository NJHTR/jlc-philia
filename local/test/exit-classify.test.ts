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
  classify,
  hasSandboxPrefix,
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

test('★★ 验收 21：退出码 125 → sandbox-failed（不是 command-failed）', () => {
  const r = classify({ exitCode: EXIT_SANDBOX_FAILED, stderr: '' });
  assert.equal(r.class, 'sandbox-failed');
  assert.equal(r.basis, 'exit-code');
});

test('★★ 验收 21：退出码 126 → denied（不是 command-failed）', () => {
  const r = classify({ exitCode: EXIT_SANDBOX_DENIED, stderr: '' });
  assert.equal(r.class, 'denied');
  assert.equal(r.basis, 'exit-code');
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
// ★ 退出码优先于前缀
// ══════════════════════════════════════════════════

test('★★ 退出码 125 优先于 stderr 前缀（顺序不能反）', () => {
  /*
   * 〔为什么离散信号优先〕退出码由我们控制，前缀是文本、可能被伪造。
   * 两者冲突时以退出码为准。
   */
  const r = classify({
    exitCode: EXIT_SANDBOX_FAILED,
    stderr: 'jlc-sandbox: 也说了一句',
  });
  assert.equal(r.basis, 'exit-code', '应以退出码为依据');
});

test('★★ 退出码 126 优先于 stderr 前缀', () => {
  const r = classify({
    exitCode: EXIT_SANDBOX_DENIED,
    stderr: 'jlc-sandbox: 也说了一句',
  });
  assert.equal(r.class, 'denied');
  assert.equal(r.basis, 'exit-code');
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
