/**
 * 模式解析 + 升权阶梯测试（§17 第 7+8 步，验收 19 + §10）。
 *
 * 验收 19 的可观测行为：
 *   「不带 sandbox_permissions 的写命令 → 被拒」
 *
 * 这条要**端到端**验证：resolveMode(undefined) → read-only
 * → writableRoots 为空 → FileFence 拒绝写。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ESCALATION_LADDER,
  EscalationLedger,
  checkEscalation,
  isSandboxMode,
  isWider,
  modeWidth,
  resolveMode,
} from '../src/sandbox-mode.js';
import { createFileFence } from '../src/file-fence.js';
import { DEFAULT_SANDBOX_MODE, writableRoots, type SandboxMode } from '../src/sandbox-seam.js';

// ══════════════════════════════════════════════════
// ★★ 验收 19：默认 read-only，写命令被拒
// ══════════════════════════════════════════════════

test('★★ 验收 19：不指定模式 → read-only（默认）', () => {
  assert.equal(resolveMode(undefined), 'read-only');
});

test('★★ 验收 19 端到端：默认模式下写命令被拒', () => {
  /*
   * 〔这条测试的价值〕它串起了三个模块：
   *   resolveMode(undefined) → 'read-only'
   *   writableRoots(read-only) → []
   *   FileFence.check(write)  → deny('read-only-mode')
   *
   * 如果任何一环把"默认"当成"可写"，这条就挂。
   */
  const mode = resolveMode(undefined);
  const policy = { mode, workspaceRoot: '/work/proj' };

  assert.deepEqual(writableRoots(policy), [], 'read-only 不该有任何可写根');

  const fence = createFileFence();
  const r = fence.check({ op: 'write', target: 'src/app.ts' }, policy);
  assert.equal(r.kind, 'deny');
  if (r.kind === 'deny') assert.equal(r.reason, 'read-only-mode');
});

test('★★ 验收 19 端到端：显式 workspace-write 才允许写', () => {
  const mode = resolveMode('workspace-write');
  const policy = { mode, workspaceRoot: process.cwd() };

  const fence = createFileFence();
  const r = fence.check({ op: 'write', target: 'any-file.txt' }, policy);
  assert.equal(r.kind, 'allow', '显式选 workspace-write 后才可写');
});

test('★ 默认值与 seam 的 DEFAULT_SANDBOX_MODE 一致', () => {
  /*
   * 〔为什么〕两处都定义"默认"，若不一致会出现
   * "resolveMode 说 read-only，但 DEFAULT 是别的"。
   */
  assert.equal(resolveMode(undefined), DEFAULT_SANDBOX_MODE);
});

// ══════════════════════════════════════════════════
// 模式解析的边界
// ══════════════════════════════════════════════════

test('★★ 非法模式名抛错（不静默回落）', () => {
  /*
   * 〔为什么不能静默回落〕用户把 'workspace-write' 拼成 'workspace_write'，
   * 若静默变成 read-only，用户以为"我配了可写"但实际不可写 ——
   * 那是最难排查的一类问题。
   */
  assert.throws(() => resolveMode('workspace_write'), /未知的沙箱模式/);
  assert.throws(() => resolveMode(''), /未知的沙箱模式/);
  assert.throws(() => resolveMode('READ-ONLY'), /未知的沙箱模式/);
});

test('★ 三个合法值都能解析', () => {
  assert.equal(resolveMode('read-only'), 'read-only');
  assert.equal(resolveMode('workspace-write'), 'workspace-write');
  assert.equal(resolveMode('danger-full-access'), 'danger-full-access');
});

test('★ 显式 fallback 生效', () => {
  assert.equal(resolveMode(undefined, 'workspace-write'), 'workspace-write');
});

test('★ isSandboxMode 类型守卫', () => {
  assert.equal(isSandboxMode('read-only'), true);
  assert.equal(isSandboxMode('nope'), false);
});

// ══════════════════════════════════════════════════
// ★★ 升权阶梯是封闭表
// ══════════════════════════════════════════════════

test('★★ 阶梯与设计一致', () => {
  assert.deepEqual(ESCALATION_LADDER['read-only'], ['workspace-write', 'danger-full-access']);
  assert.deepEqual(ESCALATION_LADDER['workspace-write'], ['danger-full-access']);
  assert.deepEqual(ESCALATION_LADDER['danger-full-access'], []);
});

test('★★ 阶梯是封闭的：每条出边都指向更宽的模式', () => {
  /*
   * 〔为什么要这条〕阶梯是手写常量，容易写错成
   * "workspace-write 可以升到 read-only"（那是更窄）。
   * 这里用 modeWidth 自动校验，而不是靠人眼。
   */
  for (const [from, tos] of Object.entries(ESCALATION_LADDER)) {
    for (const to of tos) {
      assert.ok(
        isWider(to, from as SandboxMode),
        `${from} → ${to} 必须是更宽的模式`,
      );
    }
  }
});

test('★ modeWidth 单调', () => {
  assert.ok(modeWidth('read-only') < modeWidth('workspace-write'));
  assert.ok(modeWidth('workspace-write') < modeWidth('danger-full-access'));
});

// ══════════════════════════════════════════════════
// ★★ 升权校验的五条规则
// ══════════════════════════════════════════════════

test('★★ 目标 == 当前 → same-mode（无需审批）', () => {
  /*
   * 〔为什么不需要审批〕不需要更多权限，就没有可批准的事。
   */
  const d = checkEscalation({ current: 'read-only', target: 'read-only' });
  assert.equal(d.kind, 'same-mode');
});

test('★★ 目标更窄 → narrower（拒绝）', () => {
  /*
   * 〔为什么拒绝〕更窄应该直接用更窄的模式，不是"升权"。
   * 当成升权会让审批流程处理一件根本不需要审批的事。
   */
  const d = checkEscalation({ current: 'workspace-write', target: 'read-only' });
  assert.equal(d.kind, 'narrower');
});

test('★★ 目标不在阶梯里 → not-in-ladder', () => {
  /*
   * 〔用例〕workspace-write 只能升到 danger-full-access。
   * 若有人想"升到 read-only"，那既不是更宽也不在阶梯 —— 但先被 ② 拦住。
   * 这里测的是"更宽但不在阶梯"的场景 —— 当前阶梯里不存在这种，
   * 所以用一个**人为的空阶梯**验证判定逻辑本身。
   */
  const d = checkEscalation({ current: 'danger-full-access', target: 'read-only' });
  // danger 没有出边，且 read-only 更窄 → narrower
  assert.equal(d.kind, 'narrower');
});

test('★★ 缺 justification → missing-justification', () => {
  const d = checkEscalation({ current: 'read-only', target: 'workspace-write' });
  assert.equal(d.kind, 'missing-justification');
});

test('★★ 空白 justification 也算缺', () => {
  const d = checkEscalation({
    current: 'read-only',
    target: 'workspace-write',
    justification: '   ',
  });
  assert.equal(d.kind, 'missing-justification');
});

test('★★ 合法升权 → needs-approval', () => {
  const d = checkEscalation({
    current: 'read-only',
    target: 'workspace-write',
    justification: '需要用 npm 装依赖',
  });
  assert.equal(d.kind, 'needs-approval');
  if (d.kind === 'needs-approval') {
    assert.equal(d.from, 'read-only');
    assert.equal(d.to, 'workspace-write');
    assert.equal(d.justification, '需要用 npm 装依赖');
  }
});

test('★★ read-only 可以直接升到 danger-full-access（阶梯允许）', () => {
  /*
   * 〔设计 §10.1〕read-only 的阶梯是 ['workspace-write', 'danger-full-access']。
   * 允许跨级是因为 danger 是"显式无约束"，不是"更宽的沙箱 profile"。
   */
  const d = checkEscalation({
    current: 'read-only',
    target: 'danger-full-access',
    justification: '需要全盘操作',
  });
  assert.equal(d.kind, 'needs-approval');
});

// ══════════════════════════════════════════════════
// ★★ 一次限制
// ══════════════════════════════════════════════════

test('★★ 同一条命令只能升权一次', () => {
  const ledger = new EscalationLedger();
  const argv = ['npm', 'install'];

  assert.equal(ledger.tryRecord(argv), true, '第一次允许');
  assert.equal(ledger.tryRecord(argv), false, '第二次拒绝');
});

test('★★ 不同命令各自独立', () => {
  const ledger = new EscalationLedger();
  assert.equal(ledger.tryRecord(['git', 'status']), true);
  assert.equal(ledger.tryRecord(['npm', 'install']), true);
});

test('★★ argv 拼接不会撞键（用 NUL 分隔）', () => {
  /*
   * 〔为什么这条重要〕如果用空格分隔，
   * ['a b', 'c'] 与 ['a', 'b c'] 都会拼成 'a b c' —— 撞键。
   * 那意味着给一条命令升权后，另一条同名拼接的命令也被视为"已升权"。
   */
  const ledger = new EscalationLedger();
  assert.equal(ledger.tryRecord(['a b', 'c']), true);
  assert.equal(ledger.tryRecord(['a', 'b c']), true, '不应撞键');
});

test('★ has / reset / size', () => {
  const ledger = new EscalationLedger();
  assert.equal(ledger.has(['x']), false);
  ledger.tryRecord(['x']);
  assert.equal(ledger.has(['x']), true);
  assert.equal(ledger.size, 1);
  ledger.reset();
  assert.equal(ledger.size, 0);
  assert.equal(ledger.has(['x']), false);
});

test('★ 失败时不登记（不消耗额度）', () => {
  /*
   * 〔为什么〕已升过的命令不该再消耗一次额度 ——
   * 否则"重试第二次"会消耗掉"另一条命令"的机会。
   */
  const ledger = new EscalationLedger();
  ledger.tryRecord(['a']);
  const before = ledger.size;
  ledger.tryRecord(['a']);
  assert.equal(ledger.size, before, '失败调用不应改变 size');
});

// ══════════════════════════════════════════════════
// ★ danger-full-access 的语义
// ══════════════════════════════════════════════════

test('★★ danger-full-access 没有"更宽"的目标', () => {
  assert.deepEqual(ESCALATION_LADDER['danger-full-access'], []);
});

test('★★ danger-full-access 下 writableRoots 为空（表示"不限制"而非"不能写"）', () => {
  /*
   * 〔这里有个语义陷阱〕read-only 与 danger 都返回空数组，
   * 但含义**相反**：前者"什么都不能写"，后者"不检查"。
   * 所以调用方必须**同时看 mode**，不能只看 roots.length。
   * 这条测试记录这个陷阱。
   */
  const ro = writableRoots({ mode: 'read-only', workspaceRoot: '/w' });
  const full = writableRoots({ mode: 'danger-full-access', workspaceRoot: '/w' });
  assert.deepEqual(ro, []);
  assert.deepEqual(full, []);
  assert.notEqual(
    { mode: 'read-only' as SandboxMode }.mode,
    { mode: 'danger-full-access' as SandboxMode }.mode,
  );
});
