/**
 * Agent 状态：从事件派生。
 *
 * 〔为什么需要它 —— 与 TurnState 的区别〕
 * 我方已有 `TurnState`（QUEUED/RUNNING/DONE/FAILED/SKIPPED/CANCELLED）。
 * 但那是 **turn 级**：一次 turn 是一个工作单位，结束就结束。
 *
 * `AgentStatus` 是 **agent 级**：agent 是**持久参与者**（判据 1），
 * 它可以闲着、在跑、被中断后还能继续、或者被关掉。
 *
 * 两者正交，不打架：
 *   · 一个 agent 可以有多次 turn（每次 turn 有自己的 TurnState）
 *   · 一个 agent 的状态贯穿这些 turn
 *
 * 〔为什么「从事件派生」而不是「命令式设置」〕
 * 命令式设置（`agent.status = 'Running'`）要求每个改动点都记得设 ——
 * 漏一处就有状态永远卡住。事件派生只有一处逻辑，
 * 且**事件本身已经在协议层被强制成对上报**（第 3 步的 A35）。
 *
 * 〔源码依据〕
 *   codex:codex-rs/core/src/agent/status.rs:6
 *     pub(crate) fn agent_status_from_event(msg: &EventMsg) -> Option<AgentStatus>
 *     —— 纯函数，`None` 表示「这个事件不影响状态」。
 *     显式区分「不相关」与「相关但无变化」。
 *
 *   codex:codex-rs/core/src/agent/status.rs:24
 *     pub(crate) fn is_final(status: &AgentStatus) -> bool
 *     —— PendingInit / Running / Interrupted 都**不是**终态（可恢复）。
 */

import type { EventMsg } from './protocol.js';

// ── 状态 ──────────────────────────────────────────

/**
 * Agent 的状态。
 *
 * 〔六个状态的全部，照 codex〕
 * codex 的 AgentStatus 见 `codex:codex-rs/core/src/agent/status.rs:6` 的 match 分支。
 *
 * 〔为什么 Completed 和 Errored 带载荷〕
 * 观察者需要知道「完成时最后说了什么」与「失败的原因」——
 * 只给一个状态名，UI 就得回头再查。载荷让状态自足。
 */
export type AgentStatus =
  /** 刚创建，还没有开始任何 turn。 */
  | { kind: 'PendingInit' }
  /** 有 turn 在跑。 */
  | { kind: 'Running' }
  /**
   * 被中断（不是失败）。
   *
   * 〔为什么与 Errored 分开〕
   * 中断是**可恢复**的 —— agent 可以接着做。
   * 失败不是（至少要人介入）。混成一个状态会让「能不能继续」无从判断。
   */
  | { kind: 'Interrupted'; reason: 'user' | 'budget' | 'other' }
  /** 正常完成，带最后一条消息。 */
  | { kind: 'Completed'; lastMessage?: string }
  /** 出错。 */
  | { kind: 'Errored'; message: string }
  /** 已关闭。 */
  | { kind: 'Shutdown' };

/** 未开始时使用的初始状态。 */
export const INITIAL_STATUS: AgentStatus = { kind: 'PendingInit' };

// ── 终态判定 ──────────────────────────────────────

/**
 * 是否是终态（不可恢复）。
 *
 * 〔照 codex 的 is_final〕
 * `codex:codex-rs/core/src/agent/status.rs:24`：
 *   !matches!(status, PendingInit | Running | Interrupted)
 *
 * 〔为什么 Interrupted 不算终态〕
 * 判据 8「幂等与可重入」：中断后能接着做，是这个体系的基本要求。
 * 如果把 Interrupted 当终态，「中断」就变成了「终止」——
 * 那与判据 8 冲突。
 *
 * 〔为什么 PendingInit 不算终态〕
 * 它还没开始，谈不上结束。
 */
export function isFinal(status: AgentStatus): boolean {
  switch (status.kind) {
    case 'PendingInit':
    case 'Running':
    case 'Interrupted':
      return false;
    case 'Completed':
    case 'Errored':
    case 'Shutdown':
      return true;
  }
}

/** 可恢复（非终态且不是初始）。用于「能不能接着做」的判断。 */
export function isResumable(status: AgentStatus): boolean {
  return status.kind === 'Interrupted';
}

// ── 从事件派生 ────────────────────────────────────

/**
 * 从一条事件派生 agent 状态。
 *
 * @returns 新状态；`undefined` 表示「这条事件不影响状态」。
 *
 * 〔为什么返回 undefined 而不是返回原状态〕
 * 调用方需要区分「没变化」与「变成了同一个值」。
 * 如果一律返回状态，调用方每次都要自己比较 —— 而且会误触发副作用
 * （比如每次 ToolEnd 都写一条「状态未变」的日志，噪音淹没信号）。
 *
 * 〔源码依据〕`codex:codex-rs/core/src/agent/status.rs:6`
 */
export function statusFromEvent(event: EventMsg): AgentStatus | undefined {
  switch (event.kind) {
    case 'TurnStarted':
      return { kind: 'Running' };

    case 'TurnComplete':
      /*
       * 〔为什么错误也算 TurnComplete〕
       * turn 结束了就是结束了 —— 只是结束方式不同。
       * codex 同样把 error 塞进 TurnComplete 的载荷里。
       */
      if (event.error !== undefined) {
        return { kind: 'Errored', message: event.error };
      }
      return {
        kind: 'Completed',
        ...(event.lastMessage !== undefined ? { lastMessage: event.lastMessage } : {}),
      };

    case 'TurnAborted':
      /*
       * 〔为什么中止要区分 reason〕
       * budget 耗尽与用户主动中断的后续动作不同：
       * 前者要报告「预算不够」，后者只是「用户不想继续」。
       */
      return { kind: 'Interrupted', reason: event.reason };

    case 'Error':
      return { kind: 'Errored', message: event.message };

    /*
     * 〔以下事件不影响 agent 状态〕
     *
     * ToolBegin / ToolDelta / ToolEnd —— 工具在跑，但 agent 已在 Running。
     * AgentMessage / TokenCount      —— 内容与用量，不是状态。
     * ContextCompacted               —— 上下文变化，不是 agent 变化。
     *
     * 「不影响」不等于「不重要」—— 它们照样被留痕（第 3 步的协议记录），
     * 只是不改变状态。
     */
    case 'ToolBegin':
    case 'ToolDelta':
    case 'ToolEnd':
    case 'AgentMessage':
    case 'TokenCount':
    case 'ContextCompacted':
      return undefined;

    /*
     * 〔为什么 Shutdown 不由事件派生〕
     * 我方 EventMsg 里还没有 ShutdownComplete 事件（codex 有）。
     * 关闭目前由调用方显式设置，不走事件。
     *
     * INCONCLUSIVE（I39）：是否加 ShutdownComplete 事件。
     * 为什么推不出：我方还没有「优雅关闭」的流程，无法验证事件时机。
     * 需要什么：先做 Shutdown 流程（Op::Shutdown 的完整处理）。
     * 本轮处理：不派生；调用方可显式构造 { kind: 'Shutdown' }。
     */
  }
}

// ── 派生器（带历史）──────────────────────────────

/** 一次状态变化。 */
export interface StatusTransition {
  /** 变化前的状态。 */
  from: AgentStatus;
  /** 变化后的状态。 */
  to: AgentStatus;
  /** 触发它的事件（可追溯：判据 6）。 */
  event: EventMsg;
}

/**
 * 状态派生器。
 *
 * 〔为什么需要它而不是直接调 statusFromEvent〕
 * 一是保存「当前状态」免得调用方各存一份；
 * 二是**记录变化历史** —— 判据 6 要求「为什么变到这个状态」可追溯。
 *
 * 〔为什么历史是 append-only〕
 * 可变历史会丢「曾经是 Errored 后来恢复」这种事。
 */
export class AgentStatusTracker {
  private current: AgentStatus;
  private readonly history: StatusTransition[] = [];

  constructor(initial: AgentStatus = INITIAL_STATUS) {
    this.current = initial;
  }

  /**
   * 喂一条事件。
   * @returns 本次产生的状态变化；`undefined` 表示没变化。
   */
  observe(event: EventMsg): StatusTransition | undefined {
    const next = statusFromEvent(event);
    if (next === undefined) return undefined;

    const transition: StatusTransition = { from: this.current, to: next, event };
    this.current = next;
    this.history.push(transition);
    return transition;
  }

  /** 当前状态。 */
  status(): AgentStatus {
    return this.current;
  }

  /** 是否终态。 */
  isFinal(): boolean {
    return isFinal(this.current);
  }

  /** 全部变化历史（只读）。 */
  transitions(): readonly StatusTransition[] {
    return this.history;
  }

  /** 清空（测试用）。 */
  reset(initial: AgentStatus = INITIAL_STATUS): void {
    this.current = initial;
    this.history.length = 0;
  }
}
