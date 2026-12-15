/**
 * 会话协议（SQ / EQ 双向）。
 *
 * 〔为什么需要它〕
 * 第 13、14 轮做的是**内部**留痕（ToolTrace / HookRunRecord）——
 * 那是运行时给自己记的账。但 codex 的协议是**对外**的：
 * 客户端与 Agent 之间的异步通信。
 *
 * 两者的区别：
 *   · trace 是「我做了什么」（内部审计）
 *   · 协议事件是「我说给你听」（对外契约）
 * 判据 6「一切留痕」两者都要 —— 而对外协议是**可被第三方观察**的那一半。
 *
 * 〔源码依据〕
 *   codex:codex-rs/protocol/src/protocol.rs:1
 *     //! Uses a SQ (Submission Queue) / EQ (Event Queue) pattern to asynchronously
 *     //! communicate between user and agent.
 *     Op      28 个变体（客户端 → Agent）
 *     EventMsg 84 个变体（Agent → 客户端）
 *
 *   codex:codex-rs/protocol/src/protocol.rs:1665
 *     ExecCommandBegin —— 工具执行有 Begin/End 配对事件。
 *     这是「留痕」在**协议层**的结构保证：不是靠实现自觉上报，
 *     而是协议本身就要求成对出现。
 */

// ── SQ：Op（客户端 → Agent）─────────────────────────

/**
 * 提交队列里的操作。
 *
 * 〔为什么只做 8 个变体，不做 codex 的 28 个〕
 * codex 的 28 个里有：6 个实时语音、4 个动态工具、MCP 刷新、配置重载、
 * 用户 shell 命令等。那些依赖还没做的子系统。
 * 这里只做**与我方动作闭集对应**的 8 个 —— 先让协议跑起来，再逐族补。
 *
 * codex 的 28 个变体见 `codex:codex-rs/protocol/src/protocol.rs:698`。
 */
export type Op =
  /** 中断当前 turn。 */
  | { kind: 'Interrupt'; reason?: string }
  /** 回答「需要人输入」的请求。 */
  | { kind: 'UserInputAnswer'; text: string }
  /** 回答审批请求（对应 codex 的 ExecApproval / PatchApproval）。 */
  | { kind: 'ApprovalResponse'; toolUseId: string; decision: 'allow' | 'deny'; reason?: string }
  /** 显式发起压缩（对应 codex 的 Compact，protocol.rs:902）。 */
  | { kind: 'Compact' }
  /** 关闭。 */
  | { kind: 'Shutdown' }
  /** Agent 之间的通信（对应 codex 的 InterAgentCommunication，protocol.rs:813）。 */
  | { kind: 'InterAgent'; from: string; to: string; text: string }
  /** 挂起当前 turn 并关闭（对应 SuspendTurnAndShutdown）。 */
  | { kind: 'SuspendTurn' }
  /** 恢复一个中断的 turn（对应 RecoverTurn）。 */
  | { kind: 'RecoverTurn'; turnId: string };

export const OP_KINDS = [
  'Interrupt', 'UserInputAnswer', 'ApprovalResponse', 'Compact',
  'Shutdown', 'InterAgent', 'SuspendTurn', 'RecoverTurn',
] as const satisfies readonly Op['kind'][];

// ── EQ：EventMsg（Agent → 客户端）───────────────────

/**
 * 事件队列里的消息。
 *
 * 〔三类配对事件是重点〕
 *   ToolBegin / ToolDelta / ToolEnd —— 工具执行
 * 配对是**协议约束**，不是约定：`ToolEnd` 必须有一个未关闭的 `ToolBegin`，
 * 反之 turn 结束时任何未关闭的 `ToolBegin` 都是「漏报」。
 *
 * codex 的 84 个变体见 `codex:codex-rs/protocol/src/protocol.rs:1550`；其中执行类配对见
 * ExecCommandBegin（:1665）/ ExecCommandOutputDelta（:1668）/ TerminalInteraction（:1671）。
 */
export type EventMsg =
  // ── turn 生命周期 ──
  | { kind: 'TurnStarted'; turnId: string }
  | { kind: 'TurnComplete'; turnId: string; lastMessage?: string; error?: string }
  /**
   * ★ turn 被中止（对应 `codex:codex-rs/protocol/src/protocol.rs:1601` 附近的 TurnAborted）。
   *
   * 〔为什么必须补这个变体〕
   * AgentStatus 的 `Interrupted` 状态只能从「中止」事件派生。
   * 我方原来只有 Op 里的 Interrupt（客户端发起），但**没有事件**告诉观察者
   * 「这次 turn 真的被中止了」—— 于是 Interrupted 永远推不出来。
   *
   * 〔reason 的三个值〕
   *   'user'    —— 人主动中断
   *   'budget'  —— 预算耗尽（对应 codex 的 BudgetLimited）
   *   'other'   —— 其他（内部取消等）
   */
  | { kind: 'TurnAborted'; turnId: string; reason: 'user' | 'budget' | 'other' }
  // ── 内容 ──
  | { kind: 'AgentMessage'; turnId: string; text: string }
  | { kind: 'TokenCount'; turnId: string; promptTokens: number; completionTokens: number }
  // ── ★ 工具执行（Begin/End 配对）──
  | { kind: 'ToolBegin'; toolUseId: string; toolName: string; agentId: string }
  | { kind: 'ToolDelta'; toolUseId: string; chunk: string }
  | { kind: 'ToolEnd'; toolUseId: string; ok: boolean; code: string | null }
  // ── 上下文 ──
  | { kind: 'ContextCompacted'; conversationId: string; shadowedSeqs: readonly number[] }
  // ── 错误 ──
  | { kind: 'Error'; message: string };

export const EVENT_KINDS = [
  'TurnStarted', 'TurnComplete', 'TurnAborted', 'AgentMessage', 'TokenCount',
  'ToolBegin', 'ToolDelta', 'ToolEnd', 'ContextCompacted', 'Error',
] as const satisfies readonly EventMsg['kind'][];

// ── 配对 ──────────────────────────────────────────

/** 一对配对的关系：哪些 Begin 必须有 End。 */
const PAIRED_BEGIN: ReadonlySet<EventMsg['kind']> = new Set(['ToolBegin']);
const PAIRED_END: ReadonlySet<EventMsg['kind']> = new Set(['ToolEnd']);
const PAIRED_DELTA: ReadonlySet<EventMsg['kind']> = new Set(['ToolDelta']);

/**
 * 配对违规。
 *
 * 〔为什么违规也要留痕〕
 * 判据 6。一个「有 Begin 没 End」的流，事后必须能查出它漏了 ——
 * 而不是悄悄消失。所以违规本身是一条记录。
 */
export interface PairViolation {
  /** 违规种类。 */
  kind: 'orphan-end' | 'unpaire-begin' | 'orphan-delta';
  /** 相关的事件。 */
  event: EventMsg;
  /** 人可读的说明。 */
  detail: string;
}

/**
 * 配对追踪器。
 *
 * 〔为什么不在类型层强制〕TypeScript 的类型系统表达不了
 * 「每 N 个 Begin 必须跟一个 End」这种跨消息约束。
 * 所以用运行时校验 + 留痕，而不是假装编译期能保证。
 *
 * codex 用 Rust 也没有在类型层强制 —— 它靠事件序列的构造保证。
 * 我方多一层运行时校验，因为我们的调用方（工具、worker）比较散。
 */
export class PairTracker {
  /** toolUseId → Begin 事件（未关闭的）。 */
  private readonly open = new Map<string, EventMsg>();

  /** 记录一个 Begin。 */
  opened(event: EventMsg & { kind: 'ToolBegin' }): void {
    this.open.set(event.toolUseId, event);
  }

  /**
   * 关闭一个 Begin。
   * @returns 违规（若没有对应的 Begin）或 null。
   */
  closed(event: EventMsg & { kind: 'ToolEnd' }): PairViolation | null {
    const had = this.open.delete(event.toolUseId);
    if (had) return null;
    return {
      kind: 'orphan-end',
      event,
      detail: `ToolEnd(${event.toolUseId}) 没有对应的 ToolBegin`,
    };
  }

  /** 检查 delta 是否有对应的 Begin。 */
  checkDelta(event: EventMsg & { kind: 'ToolDelta' }): PairViolation | null {
    if (this.open.has(event.toolUseId)) return null;
    return {
      kind: 'orphan-delta',
      event,
      detail: `ToolDelta(${event.toolUseId}) 没有对应的 ToolBegin`,
    };
  }

  /** 当前仍未关闭的 id（用于 turn 结束时报漏）。 */
  pending(): readonly string[] {
    return [...this.open.keys()];
  }

  /**
   * 收尾：把还开着的 Begin 全部报成违规并清空。
   *
   * 〔为什么必须显式收尾〕
   * 一个 turn 结束时如果不收尾，漏报的 Begin 会跨 turn 累积，
   * 后续 turn 的 id 又不同，永远查不出来。
   */
  drainUnpaired(): readonly PairViolation[] {
    const out: PairViolation[] = [];
    for (const [id, ev] of this.open) {
      out.push({
        kind: 'unpaire-begin',
        event: ev,
        detail: `ToolBegin(${id}) 在收尾时仍没有对应的 ToolEnd`,
      });
    }
    this.open.clear();
    return out;
  }

  /** 清空（测试用）。 */
  clear(): void {
    this.open.clear();
  }
}

// ── 发射器 ────────────────────────────────────────

export interface ProtocolEmitterOptions {
  /** 事件去向（线上/日志/内存）。不给则只做校验不留存。 */
  onEvent?: (event: EventMsg) => void;
  /** 配对违规去向。不给则丢弃（但违规仍从 emit 的返回值给出）。 */
  onViolation?: (v: PairViolation) => void;
  /** 时钟（外部给，理由同 ToolTrace）。 */
  now?: () => number;
}

/** 一条已发出的事件记录（带序号与时刻）。 */
export interface EmittedEvent {
  seq: number;
  atMs: number;
  event: EventMsg | Op;
  direction: 'out' | 'in';
}

/**
 * 协议发射器：把事件发出去，同时校验配对。
 *
 * 〔为什么发射器同时管校验〕
 * 如果校验事后做，就需要把整条事件流缓存下来再扫 —— 内存与时机都不对。
 * 边发边校验才能「一违规就留痕」，且不占内存。
 */
export class ProtocolEmitter {
  private readonly tracker = new PairTracker();
  private readonly onEvent: ((event: EventMsg) => void) | undefined;
  private readonly onViolation: ((v: PairViolation) => void) | undefined;
  private readonly nowFn: (() => number) | undefined;
  private readonly log: EmittedEvent[] = [];
  private seq = 0;

  constructor(options: ProtocolEmitterOptions = {}) {
    this.onEvent = options.onEvent;
    this.onViolation = options.onViolation;
    this.nowFn = options.now;
  }

  /**
   * 发一条事件（Agent → 客户端）。
   * @returns 本次产生的违规（若有）。调用方可以据此决定是否中断。
   */
  emit(event: EventMsg): PairViolation | null {
    let violation: PairViolation | null = null;

    if (PAIRED_BEGIN.has(event.kind) && event.kind === 'ToolBegin') {
      this.tracker.opened(event);
    } else if (PAIRED_END.has(event.kind) && event.kind === 'ToolEnd') {
      violation = this.tracker.closed(event);
    } else if (PAIRED_DELTA.has(event.kind) && event.kind === 'ToolDelta') {
      violation = this.tracker.checkDelta(event);
    }

    this.record(event, 'out');

    if (this.onEvent !== undefined) {
      try {
        this.onEvent(event);
      } catch {
        /* 事件去向失败不影响业务 —— 与既有 sink 语义一致 */
      }
    }

    if (violation !== null && this.onViolation !== undefined) {
      try {
        this.onViolation(violation);
      } catch {
        /* 同上 */
      }
    }

    return violation;
  }

  /** 收一条操作（客户端 → Agent）。只记录，不做配对。 */
  receive(op: Op): void {
    this.record(op, 'in');
  }

  /** 收尾：报出所有未配对的 Begin。 */
  finish(): readonly PairViolation[] {
    const violations = this.tracker.drainUnpaired();
    if (this.onViolation !== undefined) {
      for (const v of violations) {
        try {
          this.onViolation(v);
        } catch {
          /* 同上 */
        }
      }
    }
    return violations;
  }

  /** 仍未关闭的 Begin（供调用方查询）。 */
  pending(): readonly string[] {
    return this.tracker.pending();
  }

  /** 已发出的事件记录（只读快照）。 */
  all(): readonly EmittedEvent[] {
    return this.log;
  }

  /** 清空（测试用）。 */
  clear(): void {
    this.tracker.clear();
    this.log.length = 0;
    this.seq = 0;
  }

  private record(item: EventMsg | Op, direction: 'out' | 'in'): void {
    this.log.push({
      seq: this.seq++,
      atMs: this.nowFn === undefined ? 0 : this.nowFn(),
      event: item,
      direction,
    });
  }
}

// ── 辅助 ──────────────────────────────────────────

/** 事件的可读名（留痕与测试用）。 */
export function eventKindName(event: EventMsg | Op): string {
  return event.kind;
}

/** 这个事件是否开启一段配对。 */
export function isPairOpen(kind: EventMsg['kind']): boolean {
  return PAIRED_BEGIN.has(kind);
}

/** 这个事件是否关闭一段配对。 */
export function isPairClose(kind: EventMsg['kind']): boolean {
  return PAIRED_END.has(kind);
}
