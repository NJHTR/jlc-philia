/**
 * 工具执行管线（十段）。
 *
 * 〔为什么单独一个模块〕
 * `executeTool` 原本是「校验 + 执行 + 收尾」的单函数，加 hook / 生命周期 /
 * 追踪 / 记录 / 指标会把它撑成一坨。管线抽出来之后：
 *   · 十段的顺序是**结构**，不是散落的调用；
 *   · 每段可单独测；
 *   · 不给管线时行为与原来完全一致（向后兼容）。
 *
 * 〔源码依据（逐段）〕
 *   codex:codex-rs/core/src/tools/registry.rs:1
 *     registry.rs 的 import 列表就是这条管线：
 *       ToolInvocation → run_pre_tool_use_hooks → ControlToolCallGuard
 *       → notify_tool_start → 执行 → notify_tool_finish
 *       → run_post_tool_use_hooks → ToolDispatchTrace
 *       → executed_tool_calls → emit_metric
 *
 *   codex:codex-rs/core/src/tools/registry.rs:26
 *     ControlToolCallGuard 的来源。
 *
 *   codex:codex-rs/hooks/src/events/pre_tool_use.rs:43
 *     PreToolUseOutcome { should_block, block_reason, additional_contexts }
 *     —— 「不阻止，只补充」的语义来自这里。
 *
 *   codex:codex-rs/hooks/src/events/pre_tool_use.rs:38
 *     tool_use_id —— 前后 hook 配对用的身份。
 */

import type { FailureCode } from './tools.js';

// ── 十段 ──────────────────────────────────────────

/**
 * 管线的十个阶段。
 *
 * 〔顺序不能改〕
 * pre-hook 在 guard 之前：hook 是策略注入，guard 是控制类工具的硬约束。
 * hook 先跑才能让用户插件有机会阻止；guard 后跑是因为它只关心控制类工具。
 */
export type ToolPhase =
  | 'invocation' // ① 构造调用记录
  | 'pre-hook' // ② 前置 hook
  | 'guard' // ③ 控制类工具守卫
  | 'start' // ④ 生命周期：开始
  | 'execute' // ⑤ 执行
  | 'finish' // ⑥ 生命周期：结束
  | 'post-hook' // ⑦ 后置 hook
  | 'trace' // ⑧ 调度追踪
  | 'record' // ⑨ 已执行调用记录
  | 'metric'; // ⑩ 指标

/**
 * hook 的裁决。
 *
 * 〔为什么是「三态 + 追加」而不是四态〕
 * codex 的 PreToolUseOutcome 是 { should_block, block_reason, additional_contexts }
 * —— 它不是 allow/deny/cancel/ask 四态，而是：
 *   · 阻不阻（布尔 + 理由）
 *   · 补充什么（additional_contexts，独立于阻不阻）
 *
 * 我方把「阻不阻」映射到既有三态（allow/deny/ask），
 * 把「补充什么」独立成 additionalContexts —— **两者正交**。
 * 这正是 codex 的设计：hook 可以既不阻止、又补充信息。
 */
export interface ToolHookOutcome {
  /** 裁决；不给表示这个 hook 没有意见。 */
  decision?: 'allow' | 'deny' | 'ask';
  /** 裁决理由（deny/ask 必填，allow 可省）。 */
  reason?: string;
  /**
   * ★ 追加的上下文（照 codex 的 additional_contexts）。
   *
   * 〔为什么要它〕没有它，hook 只能「拒绝」——那是纯门禁。
   * 有了它，hook 可以「提醒」：不改结论，只给模型更多信息。
   * 这与判据 5「结构约束形状，不约束结论」一致。
   */
  additionalContexts?: readonly string[];
}

export interface ToolHookInput {
  phase: 'pre' | 'post';
  toolName: string;
  agentId: string;
  toolUseId: string;
  args: unknown;
  /** post hook 才有：执行结果。 */
  result?: { ok: boolean; code: FailureCode | null };
}

/** 一段 hook。 */
export interface ToolHook {
  /** `pre` = 执行前，`post` = 执行后。 */
  event: 'pre' | 'post';
  /** 只对某些工具生效；`undefined` 表示全部。 */
  matcher?: (toolName: string) => boolean;
  /** 跑这一段。 */
  run: (input: ToolHookInput) => ToolHookOutcome | Promise<ToolHookOutcome>;
}

// ── 追踪 ──────────────────────────────────────────

/** 一条追踪记录。 */
export interface ToolTraceEntry {
  /** 单调递增序号（从 0 开始）。 */
  seq: number;
  /** 阶段。 */
  phase: ToolPhase;
  /** ★ 同一次调用的前后记录共享同一个 id（照 codex 的 tool_use_id）。 */
  toolUseId: string;
  toolName: string;
  agentId: string;
  /** 发生时刻（由调用方的时钟给，不在本模块里取 Date.now）。 */
  atMs: number;
  /** 附加信息（裁决理由、失败码等）。 */
  detail?: string;
}

/**
 * 追加式的调度追踪。
 *
 * 〔为什么是 append-only〕
 * 判据 6「一切留痕」要求事后能回答「这次调用经过了哪些段」。
 * 可变结构会丢历史；append-only 不会。
 *
 * 〔为什么时间戳由外部给〕
 * 本模块不取时间 —— 时间必须可插拔（见 02-rollout-state 的时间抽象采纳点）。
 * 调用方传 `now()`，测试就能给固定时钟。
 */
export class ToolTrace {
  private readonly entries: ToolTraceEntry[] = [];
  private readonly nowFn: () => number;
  private readonly sinkFn: ((entry: ToolTraceEntry) => void) | undefined;
  private seq = 0;

  constructor(now: () => number, sink?: (entry: ToolTraceEntry) => void) {
    this.nowFn = now;
    this.sinkFn = sink;
  }

  push(
    phase: ToolPhase,
    toolUseId: string,
    toolName: string,
    agentId: string,
    detail?: string,
  ): ToolTraceEntry {
    const entry: ToolTraceEntry = {
      seq: this.seq++,
      phase,
      toolUseId,
      toolName,
      agentId,
      atMs: this.nowFn(),
      ...(detail !== undefined ? { detail } : {}),
    };
    this.entries.push(entry);
    if (this.sinkFn !== undefined) {
      try {
        this.sinkFn(entry);
      } catch {
        /* 追踪落盘失败不影响业务 —— 与既有的审计 try/catch 一致 */
      }
    }
    return entry;
  }

  /** 全部记录（只读快照）。 */
  all(): readonly ToolTraceEntry[] {
    return this.entries;
  }

  /** 某一次调用的记录（前后配对）。 */
  forCall(toolUseId: string): readonly ToolTraceEntry[] {
    return this.entries.filter((e) => e.toolUseId === toolUseId);
  }

  /** 清空（测试用；生产不该调）。 */
  clear(): void {
    this.entries.length = 0;
    this.seq = 0;
  }
}

// ── 控制类工具守卫 ─────────────────────────────────

/**
 * 控制类工具的守卫（照 codex 的 ControlToolCallGuard）。
 *
 * 〔为什么要单独守〕
 * 控制类工具（sleep / spawn / close / interrupt）不改外部世界，
 * 但改**运行时自己的状态**。它们该有不同的约束：
 *   · 不记违规（不是外部副作用）
 *   · 但要限频（否则模型可以刷 sleep 刷爆）
 *
 * 〔默认实现〕只认名字；调用方可替换。
 */
export interface ControlToolGuard {
  /** 这个工具是否控制类。 */
  isControl: (toolName: string) => boolean;
  /** 检查是否放行。 */
  check: (toolName: string, args: unknown) => { kind: 'allow' } | { kind: 'deny'; reason: string };
}

/**
 * 我方当前的控制类工具名。
 *
 * 〔为什么用集合而不是前缀〕前缀匹配会误伤（`sleep_analysis` 不是控制工具）。
 */
const CONTROL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'sleep',
  'spawn_agent',
  'close_agent',
  'interrupt_agent',
  'wait_agent',
]);

/** 默认的控制类工具守卫：按名字判定，不做限频。 */
export const DEFAULT_CONTROL_TOOL_GUARD: ControlToolGuard = {
  isControl: (toolName) => CONTROL_TOOL_NAMES.has(toolName),
  check: () => ({ kind: 'allow' }),
};

// ── 已执行调用记录 ────────────────────────────────

/** 一次已完成调用的记录（照 codex 的 executed_tool_calls）。 */
export interface ExecutedToolCall {
  toolUseId: string;
  toolName: string;
  agentId: string;
  /** 开始的时刻。 */
  startedAtMs: number;
  /** 结束的时刻。 */
  finishedAtMs: number;
  ok: boolean;
  code: FailureCode | null;
  /** 被哪一段拦下的（成功则为 null）。 */
  blockedBy: ToolPhase | null;
}

// ── 指标 ──────────────────────────────────────────

/** 指标事件。 */
export interface ToolMetric {
  toolName: string;
  agentId: string;
  ok: boolean;
  code: FailureCode | null;
  durationMs: number;
}

// ── 管线 ──────────────────────────────────────────

export interface ToolPipelineOptions {
  hooks?: readonly ToolHook[];
  guard?: ControlToolGuard;
  /** 时钟（必须外部给，见 ToolTrace 的理由）。 */
  now: () => number;
  traceSink?: (entry: ToolTraceEntry) => void;
  executedSink?: (call: ExecutedToolCall) => void;
  metricSink?: (metric: ToolMetric) => void;
}

/**
 * 工具执行管线。
 *
 * 用法（向后兼容）：不给 pipeline 时 `executeTool` 行为与原来完全一致。
 */
export class ToolPipeline {
  private readonly hooks: readonly ToolHook[];
  private readonly guard: ControlToolGuard;
  private readonly executedSink: ((call: ExecutedToolCall) => void) | undefined;
  private readonly metricSink: ((metric: ToolMetric) => void) | undefined;
  readonly trace: ToolTrace;

  /**
   * ★ 每个 agent 的调用身份计数器。
   *
   * 〔为什么在这里而不是每次 new〕
   * 计数器必须**跨调用**存在，否则两次调用会拿到同一个 id
   * （这是实测抓到的真实缺陷：trace 无法区分调用、前后 hook 配错对）。
   */
  private readonly idGenerators = new Map<string, ToolUseIdGenerator>();

  constructor(options: ToolPipelineOptions) {
    this.hooks = options.hooks ?? [];
    this.guard = options.guard ?? DEFAULT_CONTROL_TOOL_GUARD;
    this.trace = new ToolTrace(options.now, options.traceSink);
    this.executedSink = options.executedSink;
    this.metricSink = options.metricSink;
  }

  /** ① 生成调用身份（同一 agent 单调递增）。 */
  nextToolUseId(agentId: string): string {
    let gen = this.idGenerators.get(agentId);
    if (gen === undefined) {
      gen = new ToolUseIdGenerator(agentId);
      this.idGenerators.set(agentId, gen);
    }
    return gen.next();
  }

  /** ③ 控制类工具守卫。 */
  checkControl(toolName: string, args: unknown): { kind: 'allow' } | { kind: 'deny'; reason: string } {
    if (!this.guard.isControl(toolName)) return { kind: 'allow' };
    return this.guard.check(toolName, args);
  }

  /**
   * 跑某一阶段的所有 hook。
   *
   * 〔合并规则：取更严〕
   *   deny > ask > allow
   * 与 `executeTool` 里「工具声明 vs 调用方闸门」一致。
   *
   * 〔additionalContexts 全部保留〕
   * 即使某个 hook deny，前面 hook 追加的上下文也不丢 ——
   * 因为「为什么被拒」本身是信息。但 deny 后不再跑后续 hook（短路）。
   */
  async runHooks(
    event: 'pre' | 'post',
    input: Omit<ToolHookInput, 'phase'>,
  ): Promise<ToolHookOutcome> {
    let decision: 'ask' | undefined;
    let reason: string | undefined;
    const contexts: string[] = [];

    for (const hook of this.hooks) {
      if (hook.event !== event) continue;
      if (hook.matcher !== undefined && !hook.matcher(input.toolName)) continue;

      let outcome: ToolHookOutcome;
      try {
        outcome = await hook.run({ ...input, phase: event });
      } catch (e) {
        /*
         * 〔hook 抛异常怎么办〕
         * fail closed：当作 deny。理由是 hook 是安全机制，
         * 「跑挂了」不能等于「放行」。
         */
        return {
          decision: 'deny',
          reason: `hook 抛异常：${e instanceof Error ? e.message : String(e)}`,
          additionalContexts: contexts,
        };
      }

      if (outcome.additionalContexts !== undefined) {
        contexts.push(...outcome.additionalContexts);
      }

      if (outcome.decision !== undefined && outcome.decision !== 'allow') {
        /* deny 立即短路；ask 继续跑但记住（后面的 hook 可能 deny） */
        if (outcome.decision === 'deny') {
          return {
            decision: 'deny',
            reason: outcome.reason ?? 'hook 拒绝',
            additionalContexts: contexts,
          };
        }
        decision = 'ask';
        reason = outcome.reason ?? 'hook 要求审批';
      }
    }

    return {
      ...(decision !== undefined ? { decision } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(contexts.length > 0 ? { additionalContexts: contexts } : {}),
    };
  }

  /** ⑨ 记录已执行调用。 */
  recordExecuted(call: ExecutedToolCall): void {
    if (this.executedSink !== undefined) {
      try {
        this.executedSink(call);
      } catch {
        /* 记录失败不影响业务 */
      }
    }
  }

  /** ⑩ 发指标。 */
  emitMetric(metric: ToolMetric): void {
    if (this.metricSink !== undefined) {
      try {
        this.metricSink(metric);
      } catch {
        /* 指标失败不影响业务 */
      }
    }
  }
}

// ── 调用身份 ──────────────────────────────────────

/**
 * 生成调用身份（照 codex 的 tool_use_id）。
 *
 * 〔为什么不是随机串〕前后 hook 必须能配对，所以要**同一个 id**。
 * 〔为什么带 agentId 前缀〕多 agent 并发时便于按 agent 过滤日志。
 */
export function makeToolUseId(agentId: string, counter: number): string {
  return `${agentId}::${counter}`;
}

/** 调用身份生成器（每个 agent 一个实例）。 */
export class ToolUseIdGenerator {
  private readonly agentId: string;
  private counter = 0;

  constructor(agentId: string) {
    this.agentId = agentId;
  }

  next(): string {
    return makeToolUseId(this.agentId, this.counter++);
  }
}