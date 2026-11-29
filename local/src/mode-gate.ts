/**
 * 工具层的模式闸门（§17 第 20 步）。
 *
 * ══════════════════════════════════════════════════
 * 解决什么问题
 * ══════════════════════════════════════════════════
 *
 * `sandbox-mode.ts`（第 7+8 步，25 条测试）实现了：
 *   · `resolveMode` —— 不指定就用 read-only
 *   · `checkEscalation` —— 阶梯校验 + justification
 *   · `EscalationLedger` —— 一条命令只能升权一次
 *
 * **但实测：零调用者。** 所以：
 *   · 没有"不指定模式就用 read-only"的默认（验收 19）
 *   · 没有升权阶梯校验
 *   · 没有"只能升权一次"
 *
 * ══════════════════════════════════════════════════
 * 为什么单独一个模块而不是塞进 tools.ts
 * ══════════════════════════════════════════════════
 *
 * ① `tools.ts` 已经 757 行，再塞进来会难读
 * ② 这道闸门的输入是**请求上下文**（请求的模式、理由、是否要写），
 *    与工具定义无关 —— 它可以在工具层之外被复用
 * ③ 便于单独做破坏验证
 *
 * ══════════════════════════════════════════════════
 * ★★ 与审批的分工（容易混）
 * ══════════════════════════════════════════════════
 *
 * ```text
 * 模式闸门（本模块）：这条命令**能不能用这个模式**？
 *                     → 不合法就拒绝（语义错/越梯/重复升权）
 *                     → 合法就交给审批去问"谁来批"
 * 审批（approval.ts）：这个模式**要不要人批**、批不批
 * ```
 *
 * **两者是串联的，不是替代关系。**
 * 模式闸门先跑（快、纯逻辑），通过后再走审批（可能慢、要等人）。
 * 顺序反过来会让"非法的升权请求"也去打扰人。
 */

import {
  EscalationLedger,
  isWider,
  resolveMode,
  checkEscalation,
  type EscalationDecision,
} from './sandbox-mode.js';
import type { SandboxMode } from './sandbox-seam.js';

/*
 * 〔为什么 re-export EscalationLedger〕
 * 调用方要持有 ledger，但不必再多 import 一次 sandbox-mode。
 * 把"闸门 + 它需要的状态"作为一个整体暴露出去，接口更小。
 */
export { EscalationLedger } from './sandbox-mode.js';

// ── 闸门结果 ────────────────────────────────────────

export type ModeGateResult =
  /** 用这个模式执行。 */
  | { kind: 'use'; mode: SandboxMode; escalated: boolean }
  /** 拒绝（语义错 / 不在阶梯 / 缺理由 / 重复升权）。 */
  | { kind: 'deny'; code: ModeGateCode; reason: string };

export type ModeGateCode =
  /** 请求的模式名非法。 */
  | 'invalid-mode'
  /** 目标模式比当前窄（应直接用更窄的模式）。 */
  | 'narrower'
  /** 目标不在阶梯里。 */
  | 'not-in-ladder'
  /** 升权缺 justification。 */
  | 'missing-justification'
  /** 同一条命令已经升过权。 */
  | 'already-escalated';

// ── 闸门输入 ────────────────────────────────────────

export interface ModeGateInput {
  /** 当前生效的模式（会话级）。 */
  current: SandboxMode;
  /** 调用方请求的模式名（可能是任意字符串，来自模型或配置）。 */
  requested?: string;
  /** 升权理由（升权必填）。 */
  justification?: string;
  /**
   * 这条命令的 argv。
   *
   * 〔为什么需要〕"一条命令只能升权一次"要按命令识别。
   * 若不给，则**不做**一次限制 —— 但那意味着放弃防试探。
   * 调用方应当给。
   */
  argv?: readonly string[];
}

export interface ModeGateOptions {
  /**
   * 一次限制的记录器。
   *
   * 〔为什么要外部传入〕它的生命周期是"一个 turn"或"一个会话"，
   * 由调用方持有 —— 闸门本身无状态才能被复用。
   *
   * 〔不给时怎么办〕不做一次限制，但**返回 escalated 标记**让调用方能自己记。
   */
  ledger?: EscalationLedger;
}

// ── ★★ 闸门 ─────────────────────────────────────────

/**
 * 判定这条命令该用什么模式。
 *
 * 〔顺序〕
 *   ① 解析请求的模式（非法 → deny）
 *   ② 同模式 → 直接用（无需审批）
 *   ③ 更窄 / 不在阶梯 / 缺理由 → deny
 *   ④ 一次限制 → deny
 *   ⑤ 合法升权 → use（escalated=true）
 *
 * 〔为什么 ② 在 ④ 之前〕
 * 同模式不是升权，不该消耗一次额度。
 * 若先查 ledger，重复用当前模式会被误拒。
 */
export function gateMode(
  input: ModeGateInput,
  opts: ModeGateOptions = {},
): ModeGateResult {
  // ① 解析模式
  let requested: SandboxMode;
  try {
    requested = resolveMode(input.requested, input.current);
  } catch (e) {
    return {
      kind: 'deny',
      code: 'invalid-mode',
      reason: e instanceof Error ? e.message : String(e),
    };
  }

  // ② 同模式：直接用（不需要审批，也不消耗额度）
  if (requested === input.current) {
    return { kind: 'use', mode: requested, escalated: false };
  }

  // ③ 阶梯校验
  const decision: EscalationDecision = checkEscalation({
    current: input.current,
    target: requested,
    ...(input.justification !== undefined ? { justification: input.justification } : {}),
  });

  switch (decision.kind) {
    case 'same-mode':
      /*
       * 〔为什么这里也会出现 same-mode〕checkEscalation 独立判断；
       * 上面的 ② 已经拦过，但保持两条路径一致更安全。
       */
      return { kind: 'use', mode: decision.mode, escalated: false };
    case 'narrower':
      return { kind: 'deny', code: 'narrower', reason: decision.reason };
    case 'not-in-ladder':
      return { kind: 'deny', code: 'not-in-ladder', reason: decision.reason };
    case 'missing-justification':
      return { kind: 'deny', code: 'missing-justification', reason: decision.reason };
    case 'needs-approval':
      break;
  }

  // ④ 一次限制
  if (opts.ledger !== undefined && input.argv !== undefined) {
    if (!opts.ledger.tryRecord(input.argv)) {
      return {
        kind: 'deny',
        code: 'already-escalated',
        reason: `这条命令已经升权过一次，不能重复升权：${input.argv.join(' ')}`,
      };
    }
  }

  // ⑤ 合法升权
  return { kind: 'use', mode: requested, escalated: true };
}

// ── ★ 辅助：把判定转成给模型的说明 ───────────────────

/**
 * 升权成功后给模型的提示。
 *
 * 〔为什么需要〕模型要知道自己现在在更宽的模式下跑 ——
 * 否则它不会意识到"这次能写是因为升了权"。
 */
export function escalatedNote(
  from: SandboxMode,
  to: SandboxMode,
  justification: string,
): string {
  return (
    `[sandbox: 已从 ${from} 升权到 ${to}]` +
    `[sandbox: 理由：${justification}]` +
    `[sandbox: 这条命令只能升权一次，后续同类操作需要重新申请]`
  );
}

/**
 * 拒绝时给模型的说明。
 *
 * 〔为什么要区分这几类〕
 * 模型需要知道"下次怎么做才对"：
 *   · invalid-mode         → 拼写错了，用合法值
 *   · narrower             → 直接用更窄的模式，不是升权
 *   · not-in-ladder        → 这个跨度不允许，先升到中间档
 *   · missing-justification → 补理由
 *   · already-escalated    → 换个方案，不要再试
 */
export function modeDenyHint(code: ModeGateCode): string {
  switch (code) {
    case 'invalid-mode':
      return '[sandbox: 模式名非法 —— 合法值是 read-only / workspace-write / danger-full-access]';
    case 'narrower':
      return '[sandbox: 目标模式比当前窄 —— 直接用更窄的模式即可，不需要升权]';
    case 'not-in-ladder':
      return '[sandbox: 这个升权跨度不允许 —— 阶梯是 read-only → workspace-write → danger-full-access]';
    case 'missing-justification':
      return '[sandbox: 升权必须给 justification —— 审批人需要知道为什么]';
    case 'already-escalated':
      return '[sandbox: 这条命令已经升权过一次 —— 不要再试，换方案]';
  }
}

/**
 * 判断一次"升权"是否真的是升权（而不是同模式或更窄）。
 *
 * 〔用途〕给审计/trace 用：只记真正的升权，不记同模式。
 */
export function isRealEscalation(from: SandboxMode, to: SandboxMode): boolean {
  return isWider(to, from);
}
