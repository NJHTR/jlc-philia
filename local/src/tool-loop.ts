/**
 * 带工具的决策：一轮里可以"调工具 → 看结果 → 再调 / 或者给终态动作"。
 *
 * **文档依据：**
 *
 *   范式 §2.4「循环层」：
 *     Observe → Plan → Act（工具） → Verify → Reflect → Output
 *     "**Agent 可以自由，但不能没有刹车。**"
 *     刹车清单：最大步数 / 超时 / 可中断 / 可恢复 / 失败显式落库 / 每步可观测
 *     "步数、超时、中断属于内核能力，必须由执行器强制。"——不写进提示词
 *
 *   范式 §7 反模式 #3：工具清单不能拼进提示词，必须结构化注入
 *     → 走 OpenAI 的 `tools` 参数，不是 messages 里的文字
 *
 *   运行时 §2.3：`actions[]` 是**终态动作**（说话/认领/完成）。
 *     工具调用是**过程**，不是终态——所以它不在 actions 闭集里，
 *     而是模型输出的一种独立形态。
 *
 *   参考项目：
 *     · DSH 的 `ToolBatchInput/ToolBatchResult`：模型发一批调用 → 执行器返回一批结果 → 下一步
 *     · codex 的 `orchestrator.rs` + `parallel.rs`：批次调度与并发上限
 */

import type { TurnDecision } from './turn.js';
import type { ModelToolSchema, ToolRegistry, ToolDefinition } from './tools.js';
import { executeTool, type PreExecuteDecision, type ExecuteResult } from './tools.js';
import type { EscalationLedger } from './mode-gate.js';
import type { ApprovalSink } from './approval.js';
import type { ViolationSink } from './violation.js';
import type { SandboxMode } from './sandbox-seam.js';
import { toModelSchemas } from './tools.js';
import type { AssembleResult } from './assemble.js';
import type { WakeRequest } from './wake.js';
import type { ChatMessage, ModelConfig, ModelResult, ToolCallRequest } from './model.js';
import { chatComplete } from './model.js';
import { chatCompleteStream, StreamError } from './model-stream.js';
import type { Broadcaster } from './broadcast.js';
import { decide, DecisionFormatError, buildMessages, parseDecision } from './decide.js';

/** 模型这一次输出的形态。 */
export type ModelTurnOutput =
  | { kind: 'actions'; decision: TurnDecision; reason: string; usage: UsageSummary }
  | { kind: 'tool_calls'; calls: ToolCallRequest[]; reason: string; usage: UsageSummary };

export interface UsageSummary {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  /** 命中上下文缓存的输入 token。 */
  cacheHitTokens: number;
  /** 未命中缓存的输入 token。 */
  cacheMissTokens: number;
  latencyMs: number;
}

export interface ToolLoopOptions {
  /** 谁在调工具——决定它能用哪些（ToolRestriction 按 agent 过滤）。 */
  agentId: string;
  /** 编辑器 / 运行时给的工具表。 */
  registry: ToolRegistry;
  /** agent 被授权的工作区根；null 表示无授权。 */
  workspaceRoot: string | null;
  /** 任务板路径；不给则任务板工具报 forbidden。 */
  boardPath?: string | null;
  /**
   * 实时广播器。给了就走流式，把推理/正文/工具的增量推给在看的人。
   * 不给则走非流式（测试用，避免网络）。
   */
  broadcaster?: Broadcaster;
  /** 这一轮的唯一 id，用于把增量归到同一条"正在生成"的消息。 */
  turnId?: string;
  /** 会话 id——广播事件要带上它，否则前端分不清是不是当前会话。 */
  conversationId?: string;
  modelConfig: ModelConfig;
  persona: Parameters<typeof decide>[2]['persona'];
  /**
   * **内核强制的最大步数**（范式 §2.4）。
   * 达到上限时返回 `steps_exhausted`，不继续。
   */
  maxSteps: number;
  /** **内核强制的总超时**。超过即中止。 */
  timeoutMs: number;
  /** 取消信号。 */
  signal: AbortSignal;
  /** 前置闸门（可接审批流）。 */
  preExecute?: (def: ToolDefinition, args: unknown) => PreExecuteDecision | Promise<PreExecuteDecision>;
  /** 是否有审批通道；false 时 ask → deny（fail-closed）。 */
  approvalAvailable?: boolean;

  /*
   * ★ 第 25 步：把模式闸门与审计需要的输入透传。
   *
   * 〔为什么这些不能由 executeTool 自己算〕
   * currentMode 是**会话状态**；risk 取决于命令语义；
   * ledger 的生命周期是一个 turn。三者都是调用方知道的。
   *
   * 〔不给时的后果〕
   *   currentMode 缺 → 模式闸门被跳过（升权阶梯失效）
   *   approvalSink 缺 → 审批不落盘
   *   violationSink 缺 → 违规不落盘
   * 三者都是"静默退化"，所以文档 §37.9 明确记为待接。
   */
  /** 当前生效的沙箱模式。 */
  currentMode?: SandboxMode;
  /** 这条命令请求的模式名（可能来自模型）。 */
  requestedMode?: string;
  /** 升权理由。 */
  justification?: string;
  /** 「一条命令只能升权一次」的记录器。 */
  escalationLedger?: EscalationLedger;
  /** 审批落盘 sink。 */
  approvalSink?: ApprovalSink;
  /** 违规落盘 sink。 */
  violationSink?: ViolationSink;
  /** 审计上下文。 */
  audit?: { agentId: string; conversationId?: string; turnId?: string; jlcHome: string };
  /** 审批路由用的用户 id。 */
  userId?: string;
  /** auto-review agent id。 */
  autoReviewerAgentId?: string;
  /**
   * 调模型的函数。**默认走真模型**；测试注入桩，避免依赖网络。
   *
   * 为什么做成注入：这个循环的核心是"刹车"（步数/超时/中断），
   * 而那部分必须能在没有网络的情况下被测到。
   */
  callModel?: typeof chatComplete;
  /** 每步的回调，用于留痕（范式 §2.4 的"每步可观测"）。 */
  onStep?: (step: ToolLoopStep) => void;
}

export interface ToolLoopStep {
  /** 第几步（1-based）。 */
  step: number;
  /** 这一步模型想干什么。 */
  kind: 'tool_calls' | 'actions' | 'invalid';
  /** 工具调用结果（kind=tool_calls 时）。 */
  results?: Array<{ call: ToolCallRequest; result: ExecuteResult }>;
  usage: UsageSummary | null;
  error: string | null;
}

export type ToolLoopOutcome =
  | {
      kind: 'actions';
      decision: TurnDecision;
      steps: ToolLoopStep[];
      usage: UsageSummary[];
      /** 整轮累积的思维链（已截断）。随消息落盘，供事后查看。 */
      reasoning: string;
    }
  | { kind: 'steps_exhausted'; steps: ToolLoopStep[]; usage: UsageSummary[] }
  | { kind: 'timeout'; steps: ToolLoopStep[]; usage: UsageSummary[] }
  | { kind: 'failed'; error: string; steps: ToolLoopStep[]; usage: UsageSummary[] };

/**
 * 跑一次"带工具的决策循环"。
 *
 * 循环体：
 *   ① 装配 messages（含历史工具结果）
 *   ② 调模型（带结构化 tools）
 *   ③ 若返回 tool_calls → 执行 → 把结果 append 进 messages → 回 ①
 *      若返回 actions     → 结束，交给 runTurn
 *   ④ 步数/超时到上限 → 中止并明确报告原因
 *
 * **为什么循环在这里而不是在 turn 里**：turn 是"一次发言"，工具循环是"想清楚再发言"。
 * 把循环塞进 turn 会让 turn 的语义变成"可能很长的一段"，而 turn 的状态机
 * （RUNNING→DONE 等）不适合表达中间态。
 */
export async function runToolLoop(
  context: AssembleResult,
  wake: WakeRequest,
  options: ToolLoopOptions,
): Promise<ToolLoopOutcome> {
  const startedAt = Date.now();
  const steps: ToolLoopStep[] = [];
  const usages: UsageSummary[] = [];
  /**
   * 整轮累积的思维链。
   *
   * **为什么要留着它**：流式时前端能看到思考；但消息落盘后如果只存正文，
   * 刷新页面思考就消失了——人看不到"它是怎么想的"。
   * 所以把它随消息一起存进 meta。
   *
   * 长度上限 4000 字：思考可以有几千字，全存会让消息日志膨胀，
   * 而超过这个长度人也不会读。
   */
  let reasoningText = '';

  const available = options.registry.definitions(options.agentId);
  const schemas: ModelToolSchema[] = toModelSchemas(available);

  // 初始 messages：与 decide() 同一套提示词（不另写一份，避免两处漂移）
  const messages: ChatMessage[] = [...buildMessages(context, wake, {
    modelConfig: options.modelConfig,
    persona: options.persona,
  })];

  // 工具以结构化方式追加说明——但**只说明"可以用"，不复述参数**
  // （参数在 tools 参数里，重复会漂移）
  if (schemas.length > 0) {
    const last = messages[0];
    if (last && last.role === 'system' && typeof last.content === 'string') {
      last.content += [
        '',
        '',
        `你可以调用这些工具来获取信息：${schemas.map((s) => s.function.name).join(', ')}。`,
        '需要看文件或搜索时，先调用工具；拿到结果后再决定要不要说话。',
      ].join('\n');
    }
  }

  const deadline = startedAt + options.timeoutMs;

  /**
   * ★ turn_start 必须在**整轮开始前发一次**，不能在循环里发。
   *
   * 〔为什么这是 bug〕原来每调一次模型就 publish 一次 turn_start，
   * 前端收到它就重置累积状态（清空思考与正文）。
   * 于是多步工具调用时：思考出现 → 第 2 步清空 → 思考重来 → 第 3 步又清空，
   * 看起来就是"思考内容出来又消失，一直这样"。
   *
   * 现在：turn_start 表示"这一轮开始"，只在最外面发一次；
   * 每一步的边界由 step_start 表示（前端不清累积内容）。
   */
  options.broadcaster?.publish({
    kind: 'turn_start',
    conversationId: options.conversationId ?? '',
    agentId: options.agentId,
    turnId: options.turnId ?? '0',
  });

  for (let step = 1; step <= options.maxSteps; step += 1) {
    // ── 内核强制的超时 ──
    if (Date.now() > deadline) {
      return { kind: 'timeout', steps, usage: usages };
    }
    if (options.signal.aborted) {
      return { kind: 'failed', error: '被取消', steps, usage: usages };
    }

    // ── 调模型 ──
    let modelResult;
    try {
      // 剩余时间作为本次调用的上限：**超时必须在调用外层兜住**。
      // 只在循环头部检查是不够的——一次慢调用就能把总时长拖过 deadline，
      // 而那时循环还在等它返回。
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { kind: 'timeout', steps, usage: usages };

      const turnId = options.turnId ?? String(step);
      const broadcast = options.broadcaster;

      // step_start 要在**分支外面**发：不管走哪条路（注入桩 / 流式 / 非流式），
      // 事件协议都得一样。否则测试看到的事件序列和生产不同，
      // 协议断言就失去意义。
      broadcast?.publish({
        kind: 'step_start',
        conversationId: options.conversationId ?? '',
        agentId: options.agentId,
        turnId,
      });

      // 三条路，优先级：测试注入 > 流式（生产） > 非流式兜底
      const call: Promise<ModelResult> =
        options.callModel !== undefined
          ? options.callModel(messages, options.modelConfig, schemas)
          : broadcast !== undefined
            ? (chatCompleteStream(messages, options.modelConfig, schemas, {
                onDelta: (delta) => {
                  broadcast.publish({
                    kind: delta.kind,
                    conversationId: options.conversationId ?? '',
                    agentId: options.agentId,
                    turnId,
                    text: delta.text,
                  });
                },
                ...(options.signal === undefined ? {} : { signal: options.signal }),
              }))
            : chatComplete(messages, options.modelConfig, schemas);

      modelResult = await withDeadline(call, remaining);
    } catch (e) {
      if (e instanceof Error && e.name === 'DeadlineError') {
        return { kind: 'timeout', steps, usage: usages };
      }
      const error = e instanceof Error ? e.message : String(e);
      steps.push({ step, kind: 'invalid', usage: null, error });
      return { kind: 'failed', error, steps, usage: usages };
    }

    if (modelResult.reasoning !== null && modelResult.reasoning !== '') {
      reasoningText += modelResult.reasoning;
    }

    const usage: UsageSummary = {
      promptTokens: modelResult.usage.promptTokens,
      completionTokens: modelResult.usage.completionTokens,
      reasoningTokens: modelResult.usage.reasoningTokens,
      cacheHitTokens: modelResult.usage.cacheHitTokens,
      cacheMissTokens: modelResult.usage.cacheMissTokens,
      latencyMs: modelResult.latencyMs,
    };
    usages.push(usage);

    // ── 分支 A：请求工具 ──
    if (modelResult.toolCalls.length > 0) {
      const results: Array<{ call: ToolCallRequest; result: ExecuteResult }> = [];

      for (const call of modelResult.toolCalls) {
        // 工具名不认识 → 直接返回错误结果，不中断整个循环
        const def = options.registry.get(call.function.name);
        let result: ExecuteResult;
        if (def === undefined) {
          result = {
            ok: false,
            value: null,
            content: `unknown: 没有这个工具 ${call.function.name}`,
            code: 'unknown',
            truncated: false,
            durationMs: 0,
          };
        } else {
          let args: unknown;
          try {
            args = JSON.parse(call.function.arguments === '' ? '{}' : call.function.arguments);
          } catch {
            result = {
              ok: false,
              value: null,
              content: `invalid: 参数不是合法 JSON`,
              code: 'invalid',
              truncated: false,
              durationMs: 0,
            };
            results.push({ call, result });
            continue;
          }

          result = await executeTool(
            options.registry,
            options.agentId,
            call.function.name,
            args,
            {
              agentId: options.agentId,
              signal: options.signal,
              workspaceRoot: options.workspaceRoot,
              ...(options.boardPath === undefined ? {} : { boardPath: options.boardPath }),
            },
            {
              ...(options.preExecute === undefined ? {} : { preExecute: options.preExecute }),
              approvalAvailable: options.approvalAvailable ?? false,
              /*
               * ★ 第 25 步：透传模式/审计/审批输入。
               *
               * 〔为什么用条件展开而不是直接赋值〕
               * exactOptionalPropertyTypes 下，显式传 undefined 与"不传"是两回事。
               * 前者会把 ExecuteOptions 的字段设成 undefined，后者才是缺省。
               */
              ...(options.currentMode === undefined ? {} : { currentMode: options.currentMode }),
              ...(options.requestedMode === undefined
                ? {}
                : { requestedMode: options.requestedMode }),
              ...(options.justification === undefined
                ? {}
                : { justification: options.justification }),
              ...(options.escalationLedger === undefined
                ? {}
                : { escalationLedger: options.escalationLedger }),
              ...(options.approvalSink === undefined
                ? {}
                : { approvalSink: options.approvalSink }),
              ...(options.violationSink === undefined
                ? {}
                : { violationSink: options.violationSink }),
              ...(options.audit === undefined ? {} : { audit: options.audit }),
              ...(options.userId === undefined ? {} : { userId: options.userId }),
              ...(options.autoReviewerAgentId === undefined
                ? {}
                : { autoReviewerAgentId: options.autoReviewerAgentId }),
            },
          );
        }
        results.push({ call, result });
      }

      steps.push({ step, kind: 'tool_calls', results, usage, error: null });
      options.onStep?.(steps[steps.length - 1]!);

      // 把工具结果喂回对话，让模型下一步能看到。
      //
      // ★ 必须同时回传 reasoning_content。
      // DeepSeek 思考模式文档："携带了 tools 参数的请求，在后续所有请求中，
      // 必须完整回传 reasoning_content 给 API——即使该轮模型未实际进行工具调用。"
      //
      // 不回传的话 API 不一定报错，但模型会丢失自己之前的思考，
      // 表现是多步工具调用时反复试探同一条路。
      messages.push({
        role: 'assistant',
        content: modelResult.content === '' ? null : modelResult.content,
        tool_calls: modelResult.toolCalls,
        ...(modelResult.reasoning === null ? {} : { reasoning_content: modelResult.reasoning }),
      });
      for (const { call, result } of results) {
        messages.push({
          role: 'tool',
          content: result.content,
          tool_call_id: call.id,
        });
      }
      continue;
    }

    // ── 分支 B：给出终态动作 ──
    try {
      const parsed = parseActions(modelResult.content);
      steps.push({ step, kind: 'actions', usage, error: null });
      // ★ turn_end 不在这里发。
      //
      // 这一刻消息**还没落盘**——落盘发生在后面的 runTurn 里。
      // 如果现在就发，前端会立刻拉取（拉不到）、清掉临时气泡，
      // 于是「回复显示一点点然后整个消失」。
      //
      // 正确位置：worker 在 runtime.step() 返回之后发（那时已落盘）。
      options.onStep?.(steps[steps.length - 1]!);
      return {
        kind: 'actions',
        decision: parsed,
        steps,
        usage: usages,
        reasoning: reasoningText.slice(0, 4000),
      };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      steps.push({ step, kind: 'invalid', usage, error });
      options.onStep?.(steps[steps.length - 1]!);
      // 不重试：把错误放进下一轮上下文由调用方处理（运行时 §7.1）
      options.broadcaster?.publish({
        kind: 'error',
        conversationId: options.conversationId ?? '',
        agentId: options.agentId,
        turnId: options.turnId ?? String(step),
        error,
      });
      return { kind: 'failed', error, steps, usage: usages };
    }
  }

  // ── 步数用尽（内核强制，不是模型"忘记"） ──
  return { kind: 'steps_exhausted', steps, usage: usages };
}

/** 给一个 promise 加截止时间；超时抛 DeadlineError。 */
function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`deadline exceeded (${ms}ms)`);
      err.name = 'DeadlineError';
      reject(err);
    }, ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 从模型的文本里抠出 actions（复用 decide 的解析，不重复实现）。 */
function parseActions(text: string): TurnDecision {
  return parseDecision(text);
}

void DecisionFormatError;
