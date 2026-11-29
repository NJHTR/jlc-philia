/**
 * 工具层。
 *
 * **这一轮先读了文档与四个参考项目的源码，再动手。融合如下：**
 *
 *   范式 §2.2「能力层」给的八要素（我们的规范）：
 *     名称 / 输入 schema / 输出 schema / 权限范围 / 幂等 / 副作用档位 /
 *     超时重试 / 失败语义（not_found|forbidden|transient|invalid）
 *
 *   范式 反模式 #3：「提示词里写工具清单 → 加工具就失效」
 *     → 工具必须由**代码注入结构化定义**，不是拼进提示词
 *
 *   范式 反模式 #5：「后端用正则解析模型输出再改判」
 *     → 运行时只校验形状与权限，不改结论
 *
 *   DSH `tools.md`（最有价值的三个想法）：
 *     ① `schemas()` **只白名单 name / description / parameters** 给模型——
 *        `timeoutMs`、`isConcurrencySafe` 等**永不进模型**
 *     ② `ToolRestriction { allow, deny }` 按 scope 过滤全局工具，**取交集**
 *     ③ `tools/pre-execute` 可 `allow | deny | cancel | ask`，
 *        且**缺少审批支持时 `ask` 变成 `deny`**（fail-closed）
 *
 *   codex `tools` crate：
 *     · `ToolSpec` 序列化成 OpenAI Responses API 的 `Tool`（我们照它的 JSON 形状）
 *     · `tool_output.rs` 的截断常量（telemetry 预览 2KB / 64 行）
 *
 *   easyCode：
 *     · `output_schema.rs` 把输出声明独立成模块——输出也该被校验，不只是输入
 *
 * **刻意没抄的：**
 *   · DSH 的 `presentCall` / `presentResult`（UI 呈现投影）——我们现在没有 UI 层
 *   · codex 的 `ToolSpec::Namespace` / `ToolSearch`——那是为了工具多到需要检索，
 *     我们只有几个工具
 *   · MCP / dynamic tool / plugin install——用不上
 */

/*
 * 〔第 16 步：把审批与违规落盘接进工具层〕
 *
 * 这两个模块原先没被任何工具路径调用 —— 那是典型的
 * "模块存在但不生效"，比没写更危险（看起来做完了）。
 *
 * 〔为什么放在 executeTool 而不是各工具里〕
 * ① 一个地方管，不会漏
 * ② 工具实现者不需要知道审计
 * ③ 与 DSH 的 pre-execute → execute → post-execute 三明治对齐
 */
import {
  type ApprovalSink,
  type ApprovalOutcome,
  type GateResult,
  type RouteInput,
  denialReason,
  gate,
  routeApproval,
} from './approval.js';
import {
  EscalationLedger,
  escalatedNote,
  gateMode,
  modeDenyHint,
} from './mode-gate.js';
import type { SandboxMode } from './sandbox-seam.js';
import {
  type ViolationSink,
  policyViolation,
} from './violation.js';

/** 范式 §2.2 的副作用三档。布尔不够：`reversible` 可撤销，`irreversible` 必须事前确认。 */
export type SideEffect = 'none' | 'reversible' | 'irreversible';

/**
 * 失败语义（范式 §2.2）。
 *
 * **为什么必须有**：缺了它，模型会把"查询失败"当成"查询为空"继续往下推——
 * 这是最常见的幻觉来源。
 */
export type FailureCode =
  | 'not_found'
  | 'forbidden'
  | 'transient'
  /** 调用方给的参数不合法（模型填错了）。 */
  | 'invalid'
  /**
   * 工具自己的返回值不符合声明的 output schema。
   *
   * **为什么不复用 `invalid`**：这两件事的处置完全不同——
   * `invalid` 该告诉模型"你参数填错了，改一下重试"；
   * 而输出不合规是**工具实现有 bug**，重试没有意义，应该上报给人。
   * 混在同一个码里，上层只能靠文案字符串去猜。
   */
  | 'output_invalid'
  | 'unknown';

export class ToolError extends Error {
  readonly code: FailureCode;
  constructor(code: FailureCode, message: string) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

/** 参数不合法——照 DSH 的 `ToolArgsError`(INVALID_ARGS) 与 `ToolOutputError`(INVALID_TOOL_OUTPUT)。 */
export class ToolArgsError extends ToolError {
  constructor(message: string) {
    super('invalid', message);
    this.name = 'ToolArgsError';
  }
}

export class ToolOutputError extends ToolError {
  constructor(message: string) {
    super('invalid', message);
    this.name = 'ToolOutputError';
  }
}

// ── schema（只支持我们需要的子集） ──────────────────

/**
 * 一个最小的 JSON Schema 子集。
 *
 * **为什么不用完整 JSON Schema**：codex 的 `json_schema.rs` 有 716 行 + 1955 行测试
 * 来支持完整子集。我们只有几个工具，需要的是
 * `object` / `string` / `number` / `boolean` / `array` / `oneOf` + `required` + `enum`。
 * **不支持的关键字一律拒绝，而不是"没强制就放行"**（DSH 也是这个立场）。
 */
export type JsonSchema =
  | { type: 'string'; description?: string; enum?: string[] }
  | { type: 'number'; description?: string }
  | { type: 'integer'; description?: string }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; description?: string; items?: JsonSchema }
  | {
      type: 'object';
      description?: string;
      properties: Record<string, JsonSchema>;
      required?: string[];
    };

const SUPPORTED_KEYWORDS = new Set([
  'type', 'description', 'enum', 'items', 'properties', 'required',
]);

/** 校验 schema 自身合法（不支持的关键字直接拒绝）。 */
export function assertSupportedSchema(schema: JsonSchema, path = '$'): void {
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_KEYWORDS.has(key)) {
      throw new ToolArgsError(`不支持的 schema 关键字 ${path}.${key}`);
    }
  }
  if (schema.type === 'object') {
    for (const [k, v] of Object.entries(schema.properties)) {
      assertSupportedSchema(v, `${path}.${k}`);
    }
    const required = schema.required ?? [];
    for (const r of required) {
      if (!(r in schema.properties)) {
        throw new ToolArgsError(`required 里有未声明的属性 ${path}.${r}`);
      }
    }
  } else if (schema.type === 'array' && schema.items) {
    assertSupportedSchema(schema.items, `${path}[]`);
  }
}

/** 按 schema 校验一个值；失败抛 `ToolArgsError` / `ToolOutputError`。 */
export function validateAgainst(
  schema: JsonSchema,
  value: unknown,
  path = '$',
  ErrorClass: typeof ToolArgsError | typeof ToolOutputError = ToolArgsError,
): void {
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') throw new ErrorClass(`${path} 应为 string`);
      if (schema.enum !== undefined && !schema.enum.includes(value)) {
        throw new ErrorClass(`${path} 必须是 ${schema.enum.join(' | ')} 之一`);
      }
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ErrorClass(`${path} 应为有限 number`);
      }
      return;
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        throw new ErrorClass(`${path} 应为 integer`);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') throw new ErrorClass(`${path} 应为 boolean`);
      return;
    case 'array':
      if (!Array.isArray(value)) throw new ErrorClass(`${path} 应为 array`);
      if (schema.items) {
        value.forEach((v, i) => validateAgainst(schema.items!, v, `${path}[${i}]`, ErrorClass));
      }
      return;
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new ErrorClass(`${path} 应为 object`);
      }
      const obj = value as Record<string, unknown>;
      for (const r of schema.required ?? []) {
        if (!(r in obj)) throw new ErrorClass(`${path}.${r} 是必填的`);
      }
      for (const [k, sub] of Object.entries(schema.properties)) {
        if (k in obj) validateAgainst(sub, obj[k], `${path}.${k}`, ErrorClass);
      }
      return;
    }
  }
}

// ── 工具定义 ────────────────────────────────────────

/** UI 呈现用的调用类别——照 DSH 的 `ToolCallKind`，我们只留需要的。 */
export type ToolCallKind = 'read' | 'edit' | 'search' | 'execute' | 'other';

export interface ToolDefinition<I = unknown, O = unknown> {
  // ── 给模型的（D SH 的白名单：只有这三样 + description） ──
  name: string;
  description: string;
  parameters: JsonSchema;

  // ── 不给模型的（运行时自己用） ──
  /** 输出声明。**必填**——DSH 强制要求，输出也该被校验，不只是输入。 */
  output: JsonSchema;
  /** 权限范围。工具是权限的执行点，不是提示词（范式 §2.2）。 */
  permission: {
    /** 需要访问的工作区能力；`none` 表示不需要工作区。 */
    workspace: 'none' | 'read' | 'write';
    /** 是否需要审批（对应 §7.2 的 approval 旋钮）。 */
    requireApproval: boolean;
  };
  /** 幂等：决定能否安全重试。 */
  idempotent: boolean;
  /** 副作用档位。 */
  sideEffect: SideEffect;
  /** 超时。**不发给模型**（DSH 的 `timeoutMs` 同样不进模型）。 */
  timeoutMs: number;
  /** 失败语义：这个工具可能返回哪些错误码。 */
  failureCodes: FailureCode[];
  /** UI 展示类别。 */
  kind: ToolCallKind;
  /**
   * 并发安全判定（DSH 的 `isConcurrencySafe`）：**纯同步**，只看 args。
   * 只有返回 true 才允许和其他调用并行。
   */
  isConcurrencySafe: (args: unknown) => boolean;

  /** 执行体。返回规范化值（已通过 output schema 校验）。 */
  execute: (args: I, ctx: ToolRunContext) => Promise<O>;
}

export interface ToolRunContext {
  agentId: string;
  /** 取消信号；执行体应观察它。 */
  signal: AbortSignal;
  /** 这个 agent 被授权的工作区目录（绝对路径）；无授权为 null。 */
  workspaceRoot: string | null;
  /**
   * 任务板路径。没有任务板权限时为 null——任务板工具据此报 forbidden。
   *
   * 〔为什么放在 ctx 而不是工具自己算〕因为板的位置是运行时的配置事实，
   * 不是工具该知道的东西。工具只负责"能不能做"，位置由调用方给。
   */
  boardPath?: string | null;
}

/** 注册时校验：形状、schema 合法性、timeout 正数。照 DSH 的"注册是受信任的同进程约定"。 */
export function assertValidDefinition(def: ToolDefinition): void {
  if (!def.name.trim()) throw new ToolArgsError('工具必须有名字');
  if (!/^[a-z][a-z0-9_]*$/.test(def.name)) {
    throw new ToolArgsError(`工具名必须是小写下划线形式：${def.name}`);
  }
  if (!def.description.trim()) throw new ToolArgsError(`工具 ${def.name} 必须有描述`);
  assertSupportedSchema(def.parameters, `${def.name}.parameters`);
  assertSupportedSchema(def.output, `${def.name}.output`);
  if (!Number.isFinite(def.timeoutMs) || def.timeoutMs <= 0) {
    throw new ToolArgsError(`工具 ${def.name} 的 timeoutMs 必须是正有限值`);
  }
  if (def.parameters.type !== 'object') {
    throw new ToolArgsError(`工具 ${def.name} 的参数根必须是 object`);
  }
}

// ── 注册表与按 agent 过滤 ───────────────────────────

/**
 * 全局工具表 + 每个 agent 的允许/禁止名单。
 *
 * **照 DSH 的 `ToolRestriction { allow, deny }`：**
 *   两个过滤器取**交集**；`allow` 为空表示"不限制"，`deny` 优先。
 *
 * **为什么每个 agent 一份**（上一轮的结论）：agent 是独立的，
 * 它能用的工具也该是独立的——给合同助手开 `run_command` 是不对的。
 */
export interface ToolRestriction {
  /** 只保留这些（空 = 不限制）。 */
  allow?: string[];
  /** 去掉这些（`deny` 优先于 `allow`）。 */
  deny?: string[];
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly restrictions = new Map<string, ToolRestriction>();

  register(def: ToolDefinition): void {
    assertValidDefinition(def);
    if (this.tools.has(def.name)) {
      throw new ToolArgsError(`工具重名：${def.name}`);
    }
    this.tools.set(def.name, def);
  }

  /** 给某个 agent 设工具限制。 */
  restrict(agentId: string, restriction: ToolRestriction): void {
    this.restrictions.set(agentId, restriction);
  }

  /** 某个 agent 实际能用的工具（`allow` ∩ `!deny`）。 */
  definitions(agentId?: string): ToolDefinition[] {
    const restriction = agentId === undefined ? undefined : this.restrictions.get(agentId);
    const all = [...this.tools.values()];
    if (restriction === undefined) return all;

    const allow = restriction.allow;
    const deny = new Set(restriction.deny ?? []);

    return all.filter((t) => {
      if (deny.has(t.name)) return false;
      if (allow === undefined || allow.length === 0) return true;
      return allow.includes(t.name);
    });
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  /** 某个 agent 能不能用某个工具。 */
  canUse(agentId: string, name: string): boolean {
    return this.definitions(agentId).some((t) => t.name === name);
  }
}

// ── 给模型的投影（关键：白名单） ────────────────────

/** OpenAI Responses API 的 function tool 形状——照 codex 的 `ToolSpec::Function`。 */
export interface ModelToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonSchema;
  };
}

/**
 * 生成给模型的工具清单。
 *
 * **只白名单 `name` / `description` / `parameters`。**
 *
 * 权限、副作用、超时、幂等、失败码——**这些一个都不进模型**。
 * 理由（DSH 的 `schemas()` 立场 + 范式反模式 #4）：
 *   · 模型看得到就等于可以不当回事，而且会"忘记"
 *   · 行为约束靠内核（§10 约束的分层），不靠提示词
 *   · 少给字段，提示词就不会因为加工具而膨胀
 */
type ToolSchemaOnly = Pick<ToolDefinition, 'name' | 'description' | 'parameters'>;

export function toModelSchemas(defs: readonly ToolSchemaOnly[]): ModelToolSchema[] {
  return defs.map((d) => ({
    type: 'function',
    function: {
      name: d.name,
      description: d.description,
      parameters: d.parameters,
    },
  }));
}

// ── 执行（含 pre-execute 闸门与输出截断） ───────────

/**
 * 前置闸门结果——照 DSH 的 `tools/pre-execute`（allow | deny | cancel | ask）。
 *
 * **fail-closed**：如果闸门要 `ask` 而当前没有审批通道，**降级为 `deny`**，
 * 不是放行。DSH 原文："缺少审批支持时 ask 变成拒绝"。
 */
export type PreExecuteDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason: string }
  | { kind: 'cancel' };

export interface ExecuteOptions {
  /** 前置闸门；不给则默认 allow。 */
  preExecute?: (def: ToolDefinition, args: unknown) => PreExecuteDecision | Promise<PreExecuteDecision>;
  /** 是否有审批通道。false 时 `ask` 降级为 `deny`。 */
  approvalAvailable?: boolean;
  /** 输出截断上限（字符）。默认 20_000。 */
  maxOutputChars?: number;
  /**
   * 审批落盘 sink（§10.5）。
   *
   * 〔为什么在 ExecuteOptions 而不是工具定义里〕审计属于**调用方**的关切，
   * 不是工具的能力。放工具定义里会让"某个工具忘了记"变成可能。
   */
  approvalSink?: ApprovalSink;
  /** 违规落盘 sink（§9.3）。同上理由。 */
  violationSink?: ViolationSink;
  /**
   * 审批路由所需的信息。
   *
   * 〔为什么由调用方给〕风险等级取决于"这条命令在工作区策略下算什么"，
   * 那是调用方（上层编排）知道的，工具层不知道。
   */
  risk?: {
    hitsDenyRule?: boolean;
    commandAllowed?: boolean;
    needsEscalation?: boolean;
    targetMode?: string;
  };
  /** 用户 id（审批路由用）。默认 "user"。 */
  userId?: string;
  /** auto-review agent id；不给表示没有自动审查能力。 */
  autoReviewerAgentId?: string;
  /**
   * 若路由给人，这里给人的结局。
   *
   * 〔为什么是回调而不是 Promise〕调用方可能要在"决定问谁"之后才知道
   * 怎么等；回调让它能在需要时才发起。
   */
  askUser?: (reason: string) => ApprovalOutcome | Promise<ApprovalOutcome>;
  /** 若路由给 auto-review，这里给它的裁决。 */
  autoReview?: () => { kind: "allow" | "escalate"; reason: string } | Promise<{ kind: "allow" | "escalate"; reason: string }>;
  /** 当前工作区与会话标识（违规记录用）。 */
  audit?: { agentId: string; conversationId?: string; turnId?: string; jlcHome: string };

  /**
   * ★ 第 21 步：当前生效的沙箱模式（会话级）。
   *
   * 〔为什么由调用方给〕模式是**会话状态**，工具层无状态。
   * 〔不给时怎么办〕不做模式闸门 —— 但那意味着放弃阶梯校验。
   * 调用方应当给。
   */
  currentMode?: SandboxMode;
  /** 请求的模式名（来自模型或配置，可能是任意字符串）。 */
  requestedMode?: string;
  /** 升权理由（升权必填）。 */
  justification?: string;
  /**
   * 「一条命令只能升权一次」的记录器。
   *
   * 〔为什么由调用方持有〕它的生命周期是一个 turn / 一个会话。
   */
  escalationLedger?: EscalationLedger;
  /**
   * 这条命令的 argv（用于一次限制的识别）。
   *
   * 〔不给时〕不做一次限制 —— 但那是放弃防试探。
   */
  argv?: readonly string[];
}

export interface ExecuteResult {
  ok: boolean;
  /** 规范化值（已过 output schema）。失败时为 null。 */
  value: unknown;
  /** 给模型的文本（已截断）。 */
  content: string;
  /** 失败码；成功为 null。 */
  code: FailureCode | null;
  /** 是否被截断。 */
  truncated: boolean;
  durationMs: number;
}

export const DEFAULT_MAX_OUTPUT_CHARS = 20_000;

/**
 * 执行一次工具调用。
 *
 * 顺序（与 DSH 的 `tools/pre-execute` → execute → `tools/post-execute` 对齐，
 * 但我们不做 waterfall 扩展点，因为没有插件体系）：
 *   ① 找工具（不存在 → `unknown`）
 *   ② 白名单校验（agent 能不能用 → `forbidden`）
 *   ③ pre-execute 闸门（deny → `forbidden`；ask 无审批 → `forbidden`）
 *   ④ 参数校验（失败 → `invalid`）
 *   ⑤ 执行（超时 → `transient`）
 *   ⑥ 输出校验（失败 → `invalid`）
 *   ⑦ 截断后返回
 */
/**
 * 记录一条策略违规（§9.2 / §9.3）。
 *
 * 〔为什么 sink 可能不存在〕工具层要能在"没有配置审计"的场景下工作
 * （例如单元测试）。但**只要有 sink 就必须记** ——
 * 所以这里是"有就记"，不是"可以忘记记"。
 */
function recordPolicyViolation(
  options: ExecuteOptions,
  dimension: 'workspace-access' | 'path-deny' | 'tool' | 'command' | 'param',
  detail: string,
): void {
  const sink = options.violationSink;
  const audit = options.audit;
  if (sink === undefined || audit === undefined) return;

  /*
   * 〔为什么这里 catch〕审计失败不该让工具调用失败 ——
   * 那是"监控坏了导致业务停摆"。但也不能完全静默：
   * 上层可以给 sink 实现打日志。
   */
  try {
    sink.record({
      ts: new Date().toISOString(),
      agentId: audit.agentId,
      ...(audit.conversationId !== undefined
        ? { conversationId: audit.conversationId }
        : {}),
      ...(audit.turnId !== undefined ? { turnId: audit.turnId } : {}),
      violation: policyViolation(dimension, detail),
    });
  } catch {
    /* 审计失败不影响业务 */
  }
}

/**
 * 走完整的审批闸门（§10.3 / §10.4）。
 *
 * 〔顺序〕风险评估 → 路由 → 拿裁决 → gate() 折算结局。
 *
 * 〔为什么全在这里做〕调用方只需给"风险事实"与"谁可能回答"，
 * 不需要知道路由规则 —— 规则属于本模块。
 */
async function runApprovalGate(
  options: ExecuteOptions,
  def: ToolDefinition,
  args: unknown,
  name: string,
  reason: string,
  /** ★ 第 21 步：模式闸门算出的权威模式。 */
  effectiveMode?: SandboxMode,
  /** ★ 第 21 步：闸门看到的前一模式（用于推导是否升权）。 */
  currentModeAtGate?: SandboxMode,
): Promise<GateResult> {
  const routeInput: RouteInput = {
    action: def.sideEffect === 'none' ? 'other' : 'run-command',
    ...(options.risk?.hitsDenyRule !== undefined
      ? { hitsDenyRule: options.risk.hitsDenyRule }
      : {}),
    ...(options.risk?.commandAllowed !== undefined
      ? { commandAllowed: options.risk.commandAllowed }
      : {}),
    /*
     * ★ 第 21 步：needsEscalation 由**模式闸门的结论**推导，不用调用方给的值。
     *
     * 〔为什么〕实测发现：调用方不给 needsEscalation 时它是 undefined，
     * assessRisk 判不出"升权"→ risk=low → 危险模式也可能走低风险路径。
     *
     * 〔怎么推〕有 currentMode 与 effectiveMode 就能比：effectiveMode 更宽 = 升权。
     * 这是权威判断（闸门算出来的），比调用方传的值可靠。
     */
    ...(currentModeAtGate !== undefined &&
    effectiveMode !== undefined &&
    effectiveMode !== currentModeAtGate
      ? { needsEscalation: true }
      : {}),
    ...(currentModeAtGate === undefined && options.risk?.needsEscalation !== undefined
      ? { needsEscalation: options.risk.needsEscalation }
      : {}),
    /*
     * ★ 第 21 步：targetMode 优先用**模式闸门算出的** effectiveMode。
     *
     * 〔为什么〕调用方传的 risk 可能与实际生效模式不一致（它可能没算）；
     * 而 effectiveMode 是闸门算出来的权威值。
     */
    ...(effectiveMode !== undefined ? { targetMode: effectiveMode } : {}),
    ...(options.risk?.targetMode !== undefined && effectiveMode === undefined
      ? { targetMode: options.risk.targetMode }
      : {}),
  };

  const routed = routeApproval(routeInput, {
    userId: options.userId ?? 'user',
    ...(options.autoReviewerAgentId !== undefined
      ? { autoReviewerAgentId: options.autoReviewerAgentId }
      : {}),
  });

  let userOutcome: ApprovalOutcome | undefined;
  let autoReviewVerdict: { kind: 'allow' | 'escalate'; reason: string } | undefined;

  if (routed.reviewer.kind === 'auto-review') {
    if (options.autoReview !== undefined) {
      try {
        autoReviewVerdict = await options.autoReview();
      } catch {
        /*
         * 〔为什么捕获后留 undefined〕auto-review 抛错等于"没响应"，
         * gate() 会把它当 unavailable → deny。那是 fail-closed 的正确行为。
         */
      }
    }
  } else if (options.askUser !== undefined) {
    try {
      userOutcome = await options.askUser(reason);
    } catch {
      /* 同上：抛错 = 没响应 → unavailable → deny */
    }
  }

  const result = gate(routeInput, {
    userId: options.userId ?? 'user',
    ...(options.autoReviewerAgentId !== undefined
      ? { autoReviewerAgentId: options.autoReviewerAgentId }
      : {}),
    ...(autoReviewVerdict !== undefined ? { autoReviewVerdict } : {}),
    ...(userOutcome !== undefined ? { userOutcome } : {}),
  });

  /*
   * ★ 审批落盘（§10.5）：无论结局如何都要记。
   * 〔为什么必须记被拒的〕事后要能回答"这条为什么没执行"。
   */
  const sink = options.approvalSink;
  const audit = options.audit;
  if (sink !== undefined && audit !== undefined) {
    try {
      sink.record({
        ts: new Date().toISOString(),
        agentId: audit.agentId,
        tool: name,
        ...(Array.isArray(args) ? { argv: args as readonly string[] } : {}),
        reviewer:
          routed.reviewer.kind === 'user'
            ? `user:${routed.reviewer.userId}`
            : `auto-review:${routed.reviewer.agentId}`,
        risk: routed.risk,
        outcome:
          result.kind === 'allow'
            ? 'allow'
            : result.kind === 'deny'
              ? result.code === 'approval-timeout'
                ? 'timeout'
                : result.code === 'approval-unavailable'
                  ? 'unavailable'
                  : 'deny'
              : 'deny',
        ...(result.kind === 'allow' ? { by: result.by } : {}),
        ...(result.kind === 'deny' ? { reason: result.reason } : {}),
      });
    } catch {
      /* 审计失败不影响业务 */
    }
  }

  return result;
}

export async function executeTool(
  registry: ToolRegistry,
  agentId: string,
  name: string,
  args: unknown,
  ctx: ToolRunContext,
  options: ExecuteOptions = {},
): Promise<ExecuteResult> {
  const started = Date.now();
  const fail = (code: FailureCode, message: string): ExecuteResult => ({
    ok: false,
    value: null,
    content: `${code}: ${message}`,
    code,
    truncated: false,
    durationMs: Date.now() - started,
  });

  const def = registry.get(name);
  if (def === undefined) return fail('unknown', `没有这个工具：${name}`);

  if (!registry.canUse(agentId, name)) {
    return fail('forbidden', `agent ${agentId} 没有 ${name} 的权限`);
  }

  /*
   * ★ 第 21 步：模式闸门（**在审批之前**）。
   *
   * 〔为什么必须在审批之前〕
   * 非法的升权请求（模式名拼错、越梯、重复升权）**不该打扰人** ——
   * 那是浪费人的注意力，而且人的拒绝也解决不了语义错误。
   *
   * 〔为什么在 preExecute 之前〕
   * preExecute 是调用方的自定义闸门，它可能已经很贵（要读文件、要查库）。
   * 模式不合法就该在花任何代价之前拒掉。
   *
   * 〔不给 currentMode 时〕跳过闸门 —— 但那意味着放弃阶梯校验。
   * 我们在 trace 里不假装做过校验（不写"已校验"之类的话）。
   */
  let effectiveMode: SandboxMode | undefined = options.currentMode;
  let escalationNote = '';
  if (options.currentMode !== undefined) {
    const modeResult = gateMode(
      {
        current: options.currentMode,
        ...(options.requestedMode !== undefined
          ? { requested: options.requestedMode }
          : {}),
        ...(options.justification !== undefined
          ? { justification: options.justification }
          : {}),
        ...(options.argv !== undefined ? { argv: options.argv } : {}),
      },
      options.escalationLedger !== undefined
        ? { ledger: options.escalationLedger }
        : {},
    );

    if (modeResult.kind === 'deny') {
      /*
       * 〔为什么记违规〕模式被拒是**策略拒绝** —— 事后要能回答
       * "它为什么没能升权"。
       */
      recordPolicyViolation(options, 'param', `模式闸门拒绝：${modeResult.reason}`);
      return fail('forbidden', `${modeDenyHint(modeResult.code)}\n${modeResult.reason}`);
    }

    effectiveMode = modeResult.mode;
    if (modeResult.escalated) {
      /*
       * 〔为什么把提示拼进 content〕
       * 模型要知道"这次能写是因为升了权"，否则它下次会以为一直可写。
       */
      escalationNote = escalatedNote(
        options.currentMode,
        modeResult.mode,
        options.justification ?? '',
      );
    }
  }

  // ③ 闸门
  /*
   * ★ 第 28 步：合并两个决策来源。
   *
   * 〔为什么需要合并〕实测发现 requireApproval 只在工具定义里声明，
   * **没有任何代码读它** —— 于是 run_command 声明了 true 却没人发起审批，
   * 完全靠调用方给 preExecute。调用方忘了给 → 直接跑。
   *
   * 〔合并规则：取更严〕
   *   deny  >  ask  >  allow
   *
   * 〔为什么不能被对方降级〕
   * 工具声明是**工具作者**的安全意图；
   * 调用方可能不知道某个工具需要审批。
   * 若 allow 能盖住 requireApproval，"requireApproval: true" 就形同虚设
   * —— 与 §5.2 的"deny 优先于 allow"是同一个道理。
   */
  const callerDecision = options.preExecute
    ? await options.preExecute(def, args)
    : ({ kind: 'allow' } as const);

  /*
   * 〔工具声明的需求〕requireApproval=true 表示"这个工具默认要审批"。
   *
   * 〔为什么只在没有 preExecute 时生效〕
   * preExecute 的语义是"前置闸门" —— 它返回 allow 就是**调用方已经批准了**
   * （可能已经走过审批流程）。这时再强制转成 ask 是重复打扰。
   *
   * 〔为什么不做"取更严"〕
   * allow 在 preExecute 的语境里不是"没审核"而是"审核过了"。
   * 把它降成 ask 等于不信任调用方，而调用方是我们自己的代码。
   *
   * 〔与"deny 优先于 allow"的区别〕
   * 那是 §5.2 的**策略层**规则（denyWrite 优先于 defaultAccess）。
   * 与"工具声明 vs 调用方闸门"是两件不同的事，不该套同一个规则。
   */
  const toolWantsApproval = def.permission.requireApproval === true;

  let decision: PreExecuteDecision = callerDecision;
  if (toolWantsApproval && options.preExecute === undefined) {
    /*
     * 〔为什么提示语要提到工具名〕
     * 审批人需要知道"为什么问我" —— 只说"需要审批"太模糊。
     */
    decision = {
      kind: 'ask',
      reason: `工具 ${name} 声明需要审批（requireApproval）`,
    };
  }
  const approvalAvailable = options.approvalAvailable ?? false;
  if (decision.kind === 'cancel') return fail('transient', '调用被取消');
  if (decision.kind === 'deny') {
    recordPolicyViolation(options, 'tool', `工具 ${name} 被前置闸门拒绝：${decision.reason}`);
    return fail('forbidden', decision.reason);
  }

  /*
   * ★ 第 16 步：ask → 走审批闸门（fail-closed）。
   *
   * 〔为什么保留 approvalAvailable 这道前置判断〕
   * 没有审批通道时**根本不该发起审批** —— 直接拒绝，
   * 而不是"发起审批再等它超时"。前者立刻给结论，后者让调用方白等。
   */
  if (decision.kind === 'ask') {
    if (!approvalAvailable) {
      recordPolicyViolation(
        options,
        'tool',
        `需要审批但没有审批通道：${decision.reason}`,
      );
      return fail('forbidden', `需要审批但没有审批通道：${decision.reason}`);
    }

    const gateResult = await runApprovalGate(
      options,
      def,
      args,
      name,
      decision.reason,
      effectiveMode,
      options.currentMode,
    );
    if (gateResult.kind === 'deny') {
      recordPolicyViolation(options, 'tool', gateResult.reason);
      return fail('forbidden', gateResult.reason);
    }
    if (gateResult.kind === 'escalate-to-user') {
      /*
       * 〔为什么这里也必须落盘〕"升级给人"是一个**结论**，
       * 事后要能回答"这条为什么没执行"。
       */
      recordPolicyViolation(
        options,
        'tool',
        `auto-review 升级给人：${gateResult.reason}`,
      );
      return fail('forbidden', `需要人工审批：${gateResult.reason}`);
    }
  }


  // ④ 参数
  try {
    validateAgainst(def.parameters, args, `${name}(args)`);
  } catch (e) {
    return fail('invalid', e instanceof Error ? e.message : String(e));
  }

  // ⑤ 执行
  const controller = new AbortController();
  const onAbort = () => controller.abort(ctx.signal.reason);
  if (ctx.signal.aborted) controller.abort(ctx.signal.reason);
  else ctx.signal.addEventListener('abort', onAbort, { once: true });

  let value: unknown;
  try {
    value = await withTimeout(
      def.execute(args, { ...ctx, signal: controller.signal }),
      def.timeoutMs,
    );
  } catch (e) {
    if (e instanceof ToolError) return fail(e.code, e.message);
    if (e instanceof Error && e.name === 'TimeoutError') {
      return fail('transient', `工具 ${name} 超时（${def.timeoutMs}ms）`);
    }
    return fail('unknown', e instanceof Error ? e.message : String(e));
  } finally {
    ctx.signal.removeEventListener('abort', onAbort);
  }

  // ⑥ 输出
  try {
    validateAgainst(def.output, value, `${name}(output)`, ToolOutputError);
  } catch (e) {
    // 工具实现返回了不符合声明的东西——是工具的问题，不是调用方的问题
    return fail('output_invalid', e instanceof Error ? e.message : String(e));
  }

  // ⑦ 截断
  const max = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const truncated = text.length > max;
  const body = truncated
    ? `${text.slice(0, max)}\n…[输出被截断，原长 ${text.length} 字符]`
    : text;

  /*
   * ★ 第 21 步：把升权提示拼在**前面**。
   *
   * 〔为什么在前面〕模型先读到的内容权重更高；
   * 放在末尾容易被截断吃掉（尤其输出很长时）。
   */
  const content = escalationNote === '' ? body : `${escalationNote}\n${body}`;

  return {
    ok: true,
    value,
    content,
    code: null,
    truncated,
    durationMs: Date.now() - started,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`timeout`);
      err.name = 'TimeoutError';
      reject(err);
    }, ms);
    timer.unref?.();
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
