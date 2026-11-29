/**
 * 模式解析与升权阶梯（§17 第 7+8 步，设计 §6.1 / §10）。
 *
 * ══════════════════════════════════════════════════
 * 为什么这两件事放一起
 * ══════════════════════════════════════════════════
 *
 * "默认是 read-only"（§6.1）和"可以升权"（§10）是**同一个机制的两端**：
 *   · 不指定模式 → 用默认（read-only）
 *   · 指定更宽的模式 → 走升权阶梯 + 审批
 *
 * 分开实现会重复"目标是否更宽"这个判断 —— 那是漂移的源头。
 *
 * ══════════════════════════════════════════════════
 * ★★ 验收 19 的可观测行为
 * ══════════════════════════════════════════════════
 *
 * > 不带 sandbox_permissions 的写命令 → 被拒
 *
 * 落到这里就是：`resolveMode(undefined)` → `read-only`，
 * 而 `read-only` 下 `writableRoots` 为空 → `FileFence` 拒绝一切写。
 *
 * ══════════════════════════════════════════════════
 * ★ 升权阶梯是**封闭表**，且在**执行时**检查
 * ══════════════════════════════════════════════════
 *
 * DSH 原文：
 * > 阶梯是封闭表 —— read-only 可升权到 workspace-write 或
 * > danger-full-access，workspace-write 只能升权到 danger-full-access ——
 * > **在执行时检查，绝不写入工具 schema**，schema 的枚举保持封闭的目标词汇。
 *
 * 〔为什么不在 schema 里放阶梯〕
 * schema 是给模型看的。把阶梯写进去等于告诉模型"你可以这样升级"，
 * **会诱发试探**。放执行时 = 模型必须先被拒，才知道有升级途径。
 */

import { type SandboxMode } from './sandbox-seam.js';

// ── ★ 升权阶梯（封闭表） ──────────────────────────────

/**
 * 从某个模式可以升到哪些更宽的模式。
 *
 * 〔为什么是封闭表〕封闭表可以穷举校验；开放表无法论证。
 *
 * 〔为什么 danger-full-access 没有出边〕它已经是最宽的，没有"更宽"。
 */
export const ESCALATION_LADDER: Readonly<Record<SandboxMode, readonly SandboxMode[]>> = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
  'danger-full-access': [],
};

/** 模式的"宽度"。越大越宽。 */
export function modeWidth(mode: SandboxMode): number {
  switch (mode) {
    case 'read-only':
      return 0;
    case 'workspace-write':
      return 1;
    case 'danger-full-access':
      return 2;
  }
}

/** 判断 `target` 是否严格比 `current` 宽。 */
export function isWider(target: SandboxMode, current: SandboxMode): boolean {
  return modeWidth(target) > modeWidth(current);
}

// ── 模式解析 ────────────────────────────────────────

/**
 * 解析请求的模式。
 *
 * 〔不指定就用默认（read-only）〕这是验收 19 的落点。
 *
 * 〔非法值怎么办〕抛错而不是回落到默认。
 * 一个拼错的模式名（`'workspace_write'`）若静默变成 read-only，
 * 用户会以为"我配了可写"但实际不可写 —— 那是最难排查的一类问题。
 */
export function resolveMode(
  requested: string | undefined,
  fallback: SandboxMode = 'read-only',
): SandboxMode {
  if (requested === undefined) return fallback;
  if (isSandboxMode(requested)) return requested;
  throw new Error(
    `未知的沙箱模式：${JSON.stringify(requested)}（合法值：read-only / workspace-write / danger-full-access）`,
  );
}

/** 类型守卫。 */
export function isSandboxMode(value: string): value is SandboxMode {
  return value === 'read-only' || value === 'workspace-write' || value === 'danger-full-access';
}

// ── ★★ 升权请求的校验 ────────────────────────────────

/** 升权请求的判定结果。 */
export type EscalationDecision =
  /** 目标与当前相同：不需要审批，直接用。 */
  | { kind: 'same-mode'; mode: SandboxMode }
  /** 目标更窄：拒绝（应直接用更窄的模式，不是"升权"）。 */
  | { kind: 'narrower'; reason: string }
  /** 目标不在阶梯里：拒绝。 */
  | { kind: 'not-in-ladder'; reason: string }
  /** 缺 justification：拒绝。 */
  | { kind: 'missing-justification'; reason: string }
  /** 合法升权：需要审批。 */
  | { kind: 'needs-approval'; from: SandboxMode; to: SandboxMode; justification: string };

export interface EscalationRequest {
  /** 当前生效的模式。 */
  current: SandboxMode;
  /** 请求的目标模式。 */
  target: SandboxMode;
  /** 模型给的理由（升权必填）。 */
  justification?: string;
}

/**
 * ★★ 校验一次升权请求（§10.1 / §10.2）。
 *
 * 四条规则（顺序即优先级）：
 *   ① 目标 == 当前 → `same-mode`（**无需审批**）
 *   ② 目标更窄     → `narrower`（拒绝）
 *   ③ 目标不在阶梯 → `not-in-ladder`（拒绝）
 *   ④ 缺 justification → `missing-justification`（拒绝）
 *   ⑤ 否则         → `needs-approval`
 *
 * 〔为什么 ① 不需要审批〕不需要更多权限，就没有可批准的事。
 * DSH："`approveEscalation` 在请求重复当前模式时无需审批就返回该模式。"
 *
 * 〔为什么 ② 拒绝〕更窄应该直接用更窄的模式，而不是"升权"。
 * 把它当成升权会让审批流程处理一件根本不需要审批的事。
 *
 * 〔为什么 ④ 必填〕审批人没有理由就无法判断。
 */
export function checkEscalation(req: EscalationRequest): EscalationDecision {
  const { current, target, justification } = req;

  // ① 同模式：不需要审批
  if (target === current) {
    return { kind: 'same-mode', mode: current };
  }

  // ② 更窄：拒绝
  if (!isWider(target, current)) {
    return {
      kind: 'narrower',
      reason: `目标 ${target} 不比当前 ${current} 更宽；更窄应该直接用更窄的模式`,
    };
  }

  // ③ 不在阶梯里：拒绝
  const allowed = ESCALATION_LADDER[current];
  if (!allowed.includes(target)) {
    return {
      kind: 'not-in-ladder',
      reason: `${current} 只能升到 ${allowed.join(' / ')}，不能升到 ${target}`,
    };
  }

  // ④ 缺理由：拒绝
  if (justification === undefined || justification.trim() === '') {
    return {
      kind: 'missing-justification',
      reason: '升权必须给 justification（审批人需要知道为什么）',
    };
  }

  // ⑤ 合法升权
  return {
    kind: 'needs-approval',
    from: current,
    to: target,
    justification,
  };
}

// ── ★ 一次限制（§10.2） ──────────────────────────────

/**
 * 记录"已经升权过的命令"，用于"同一条命令只能升权一次"。
 *
 * 〔为什么要这个〕防模型反复试探不同模式。
 *
 * 〔"同一条命令"的定义〕`argv` 数组逐项相等。
 * 不含 cwd、不含 justification —— 理由是"换一个说法再试"不该绕过限制。
 */
export class EscalationLedger {
  private readonly seen = new Set<string>();

  /**
   * 登记一次升权。返回 false 表示"这条命令已经升过权了"。
   *
   * 〔为什么失败时不登记〕已升过的命令不该再消耗一次额度。
   */
  tryRecord(argv: readonly string[]): boolean {
    const key = keyOf(argv);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  /** 这条命令是否已经升过权。 */
  has(argv: readonly string[]): boolean {
    return this.seen.has(keyOf(argv));
  }

  /** 清空（新一轮 turn 时调用）。 */
  reset(): void {
    this.seen.clear();
  }

  /** 已登记的数量（诊断用）。 */
  get size(): number {
    return this.seen.size;
  }
}

/**
 * 命令的键。
 *
 * 〔为什么用 `\u0000` 分隔〕`argv` 元素里不会有 NUL 字符，
 * 用它做分隔可以避免 `['a b', 'c']` 与 `['a', 'b c']` 撞键。
 * 用空格分隔就会撞。
 */
function keyOf(argv: readonly string[]): string {
  return argv.join('\u0000');
}
