/**
 * 钩子注册表（五种事件）。
 *
 * 〔为什么单独一个模块，而不是塞进 tool-pipeline〕
 * 第 13 轮（阶段二第 1 步）把 pre/post 工具钩子放在 `tool-pipeline.ts` 里，
 * 那是**工具级**的。但 codex 的 hooks 是**跨层**的 —— 它有十种事件，
 * 其中 PreToolUse / PostToolUse 只是两种，另外还有会话级、提示级、压缩级。
 *
 * 所以这里做一张统一的注册表：所有事件共用一套注册/匹配/执行/留痕语义，
 * `ToolPipeline` 只负责把工具级的两个事件接进来。
 *
 * 〔源码依据〕
 *   codex:codex-rs/hooks/src/registry.rs:1
 *     列出全部事件：PreToolUse / PostToolUse / SessionStart / SessionEnd /
 *     Stop / PreCompact + PostCompact / UserPromptSubmit /
 *     PermissionRequest / ModelRequest / Interrupt
 *
 *   codex:codex-rs/hooks/src/events/pre_tool_use.rs:43
 *     Outcome 三字段：should_block / block_reason / additional_contexts
 *     —— 「阻不阻」与「补充什么」正交。
 *
 *   codex:codex-rs/hooks/src/engine/discovery.rs
 *     钩子的发现（从配置读）—— 本轮不做，依赖配置分层（A45，第 7 步）。
 */

import type { FailureCode } from './tools.js';
import type { ToolHook, ToolHookInput, ToolHookOutcome } from './tool-pipeline.js';

// ── 事件 ──────────────────────────────────────────

/**
 * 本轮实现的五种事件。
 *
 * 〔为什么只做五种，不做十种〕
 * codex 有十种，但其中四种（实时语音相关的 RealtimeConversation*）属外围簇，
 * ModelRequest 与 guardian 重叠（已 INCONCLUSIVE），Interrupt 语义我方尚未定。
 * 剩下五种是内核必需的，先做这五个。
 *
 * 对应 codex 的：PreToolUse / PostToolUse / SessionStart /
 *                UserPromptSubmit / PreCompact
 */
export type HookEvent =
  | 'PreToolUse'
  | 'PostToolUse'
  | 'SessionStart'
  | 'UserPromptSubmit'
  | 'PreCompact';

/** 全部事件（顺序即执行顺序，同一事件内按注册顺序）。 */
export const HOOK_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
] as const satisfies readonly HookEvent[];

/**
 * 钩子请求。
 *
 * 〔为什么是一个宽结构而不是每种事件一个类型〕
 * codex 每种事件有独立的 Request 结构（PreToolUseRequest 13 字段等）。
 * 但那需要 13×5 个类型，而**大部分字段是可选的**。
 * 这里用一个宽结构，字段按事件可选 —— 代价是类型安全弱一点，
 * 收益是注册表只有一套代码。等某个事件的字段稳定后再拆。
 *
 * 未来拆分的触发条件：某个事件的字段超过 10 个且互斥。
 */
export interface HookRequest {
  event: HookEvent;
  /** 哪个 agent（所有事件都有）。 */
  agentId: string;

  // ── 工具事件（PreToolUse / PostToolUse）──
  toolName?: string;
  toolUseId?: string;
  args?: unknown;
  /** 只有 PostToolUse 有。 */
  result?: { ok: boolean; code: string | null };

  // ── 会话事件（SessionStart）──
  conversationId?: string;

  // ── 提示事件（UserPromptSubmit）──
  /** 人刚说的话。 */
  promptText?: string;

  // ── 压缩事件（PreCompact）──
  tokensBefore?: number;
  windowTokens?: number;
}

// ── 注册 ──────────────────────────────────────────

/**
 * 一条注册。
 *
 * 〔为什么有 id〕
 * 留痕要能回答「是哪条钩子做的决定」。没有 id 就只有「某个钩子」。
 * id 由注册方给（调用方知道自己的钩子叫什么）。
 */
export interface HookRegistration {
  /** 稳定身份，用于留痕与注销。 */
  id: string;
  event: HookEvent;
  /**
   * 只对匹配的请求生效。
   *
   * 〔为什么用函数而不是字符串〕
   * codex 用 `matcher_aliases`（字符串别名）；
   * 但那要求先有一套别名体系。函数更直接，等别名体系建好再换。
   */
  matcher?: (req: HookRequest) => boolean;
  /**
   * 跑这条钩子。
   *
   * 〔允许抛异常〕注册表会把它当作 fail closed（deny），见 `run`。
   */
  run: (req: HookRequest) => ToolHookOutcome | Promise<ToolHookOutcome>;
}

/** 一条已执行的钩子记录（留痕用）。 */
export interface HookRunRecord {
  hookId: string;
  event: HookEvent;
  agentId: string;
  /** 这次运行的结论；`undefined` 表示「没有意见」。 */
  decision: 'allow' | 'deny' | 'ask' | undefined;
  reason?: string;
  additionalContextCount: number;
  /** 是否抛了异常（抛异常按 deny 处理）。 */
  threw: boolean;
}

// ── 结果 ──────────────────────────────────────────

/**
 * 钩子合并结果。
 *
 * 〔合并规则：取更严〕`deny > ask > allow`
 * 与 `executeTool` 里「工具声明 vs 调用方闸门」一致。
 *
 * 〔additionalContexts 全部保留〕
 * 即使最终 deny，前面钩子追加的上下文也不丢 —— 「为什么被拒」本身是信息。
 */
export interface HookResult {
  decision?: 'allow' | 'deny' | 'ask';
  reason?: string;
  additionalContexts: readonly string[];
  /** 本次跑了哪些钩子（留痕用）。 */
  records: readonly HookRunRecord[];
  /**
   * ★ 被跳过但**本该跑**的钩子（例如 deny 短路后的）。
   *
   * 〔为什么要记〕判据 6「一切留痕，包括沉默」——
   * 「这个钩子没跑」与「这个钩子跑了但没意见」是两件事。
   */
  skipped: readonly string[];
}

// ── 注册表 ────────────────────────────────────────

/**
 * 钩子注册表。
 *
 * 〔为什么注册表是内存态〕
 * 钩子的**来源**应该是配置（codex 从 hooks 配置读），但配置分层是 A45（第 7 步）。
 * 本轮先做内存态注册表：接口稳定，来源可换。
 * 这样第 7 步做配置分层时，只需要加一个「从配置构造注册表」的工厂，
 * 不用改注册表本身。
 */
export class HookRegistry {
  private readonly byEvent = new Map<HookEvent, HookRegistration[]>();

  /** 注册一条钩子。重复 id 报错（不静默覆盖）。 */
  register(reg: HookRegistration): void {
    if (!reg.id.trim()) throw new Error('钩子必须有 id');
    const list = this.byEvent.get(reg.event) ?? [];
    if (list.some((r) => r.id === reg.id)) {
      throw new Error(`钩子 id 重复：${reg.event}/${reg.id}`);
    }
    list.push(reg);
    this.byEvent.set(reg.event, list);
  }

  /** 注销；返回是否真的注销了。 */
  unregister(event: HookEvent, id: string): boolean {
    const list = this.byEvent.get(event);
    if (list === undefined) return false;
    const i = list.findIndex((r) => r.id === id);
    if (i < 0) return false;
    list.splice(i, 1);
    return true;
  }

  /** 某个事件的全部钩子（只读快照）。 */
  list(event?: HookEvent): readonly HookRegistration[] {
    if (event !== undefined) return this.byEvent.get(event) ?? [];
    const all: HookRegistration[] = [];
    for (const e of HOOK_EVENTS) all.push(...(this.byEvent.get(e) ?? []));
    return all;
  }

  /** 某事件是否有钩子（调用方据此省掉无意义的调用）。 */
  has(event: HookEvent): boolean {
    return (this.byEvent.get(event)?.length ?? 0) > 0;
  }

  /**
   * 跑某个事件的全部钩子。
   *
   * 语义：
   *   · 按注册顺序跑；
   *   · matcher 不匹配 → 跳过（记进 skipped，不算「没跑」）；
   *   · 抛异常 → **fail closed**，当作 deny 并短路；
   *   · deny → 立即短路，后面的记进 skipped；
   *   · ask → 继续跑（后面的可能 deny），最终取更严。
   */
  async run(event: HookEvent, req: Omit<HookRequest, 'event'>): Promise<HookResult> {
    const full: HookRequest = { ...req, event };
    const list = this.byEvent.get(event) ?? [];

    const contexts: string[] = [];
    const records: HookRunRecord[] = [];
    const skipped: string[] = [];
    let pendingAsk: { reason?: string } | undefined;

    for (let i = 0; i < list.length; i++) {
      const reg = list[i]!;

      if (reg.matcher !== undefined && !reg.matcher(full)) {
        skipped.push(`${reg.id}(matcher)`);
        continue;
      }

      let outcome: ToolHookOutcome;
      try {
        outcome = await reg.run(full);
      } catch (e) {
        /*
         * 〔为什么抛异常等于 deny〕
         * 钩子是安全机制。「跑挂了」不能等于「放行」——
         * 那会让「让钩子崩溃」变成绕过检查的手段。
         */
        const reason = `钩子 ${reg.id} 抛异常：${e instanceof Error ? e.message : String(e)}`;
        records.push({
          hookId: reg.id, event, agentId: full.agentId,
          decision: 'deny', reason, additionalContextCount: 0, threw: true,
        });
        /* 把短路掉的记进 skipped */
        for (const rest of list.slice(i + 1)) skipped.push(`${rest.id}(short-circuit)`);
        return { decision: 'deny', reason, additionalContexts: contexts, records, skipped };
      }

      if (outcome.additionalContexts !== undefined) {
        contexts.push(...outcome.additionalContexts);
      }

      records.push({
        hookId: reg.id, event, agentId: full.agentId,
        decision: outcome.decision,
        ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        additionalContextCount: outcome.additionalContexts?.length ?? 0,
        threw: false,
      });

      if (outcome.decision === 'deny') {
        const reason = outcome.reason ?? `钩子 ${reg.id} 拒绝`;
        for (const rest of list.slice(i + 1)) skipped.push(`${rest.id}(short-circuit)`);
        return { decision: 'deny', reason, additionalContexts: contexts, records, skipped };
      }

      if (outcome.decision === 'ask') {
        pendingAsk = { ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}) };
      }
    }

    return {
      ...(pendingAsk !== undefined ? { decision: 'ask' as const } : {}),
      ...(pendingAsk?.reason !== undefined ? { reason: pendingAsk.reason } : {}),
      additionalContexts: contexts,
      records,
      skipped,
    };
  }
}

// ── 与 tool-pipeline 的桥接 ────────────────────────

/** 工具阶段 → 钩子事件。 */
export function toolPhaseToHookEvent(phase: 'pre' | 'post'): HookEvent {
  return phase === 'pre' ? 'PreToolUse' : 'PostToolUse';
}

/**
 * 把 `ToolPipeline` 的 {@link ToolHook} 适配成注册项。
 *
 * 〔为什么需要〕第 13 轮已有的 `hooks: ToolHook[]` 写法不能破坏 ——
 * 既有测试与调用方都在用。适配之后两套写法都能用。
 *
 * 〔为什么 index 参与 id〕ToolHook 没有 id（它是匿名数组元素），
 * 但留痕需要 id —— 用下标造一个稳定 id（同一数组内稳定）。
 */
export function adaptToolHook(hook: ToolHook, index: number): HookRegistration {
  const event = toolPhaseToHookEvent(hook.event);
  return {
    id: `tool-hook-${hook.event}-${index}`,
    event,
    ...(hook.matcher !== undefined
      ? { matcher: (req: HookRequest) => hook.matcher!(req.toolName ?? '') }
      : {}),
    run: (req) => {
      const input: ToolHookInput = {
        phase: hook.event,
        toolName: req.toolName ?? '',
        agentId: req.agentId,
        toolUseId: req.toolUseId ?? '',
        args: req.args,
      };
      if (req.result !== undefined) {
        input.result = { ok: req.result.ok, code: req.result.code as FailureCode | null };
      }
      return hook.run(input);
    },
  };
}
