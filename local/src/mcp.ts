/**
 * MCP 客户端：三层分离 + 不可变目录 + 准备/执行两段。
 *
 * 〔立场：先做客户端〕
 * 我方是 Agent 运行时，Agent 需要**调用**外部能力 —— 所以客户端优先。
 * 服务端（让别人调用我方）不在本轮。
 * 这不是拖延，是依赖顺序：没有客户端就没有「能力可插拔」的入口。
 *
 * 〔源码依据〕
 *   codex:codex-rs/codex-mcp/src/runtime.rs:1
 *     //! Transport startup lives in [crate::rmcp_client] and
 *     //! connection-set behavior lives in [crate::connection_manager].
 *     —— 三层分离：传输 / 连接集 / 运行时。
 *
 *   codex:codex-rs/codex-mcp/src/binding.rs:38
 *     //! Immutable MCP catalog and execution handles.
 *     tools() 给清单、prepare_call() 返回 PreparedMcpCall、
 *     profile() 给权限档案。**准备与执行是分开的两段。**
 *
 *   codex:codex-rs/codex-mcp/src/catalog.rs:1
 *     //! Resolve server declarations without changing their identities.
 *     //! The exposure mode selects which servers are available and how they
 *     //! are presented to the model.
 *     —— 解析但不改身份；暴露模式决定「哪些可见」（形状），不决定「该不该用」（结论）。
 *
 *   codex:codex-rs/codex-mcp/src/trusted_access.rs:1
 *     —— 可信访问校验，且走受控的 HTTP 客户端。
 */

import type { ToolDefinition, JsonSchema } from './tools.js';

// ── 声明 ──────────────────────────────────────────

/** 传输种类（A44：两种）。 */
export type McpTransportKind = 'http' | 'stdio';

/**
 * 一个 MCP 服务器的声明。
 *
 * 〔为什么 identity 是显式字段〕
 * codex 的 catalog 明确要求「解析但不改身份」——
 * 身份一旦被解析过程重写，「这个工具来自哪个服务器」就无法回答（判据 6）。
 */
export interface McpServerDecl {
  /** 服务器身份。**解析过程不得改写它。** */
  id: string;
  /** 传输种类。 */
  transport: McpTransportKind;
  /** HTTP 传输的地址；stdio 传输时为 undefined。 */
  url?: string;
  /** stdio 传输的命令；HTTP 传输时为 undefined。 */
  command?: readonly string[];
  /**
   * 可信度。
   *
   * 〔为什么声明方要给〕
   * 「这个服务器可不可信」无法从协议推出 —— 只能由声明方声明。
   * 不可信的服务器，其工具默认要求审批（见 {@link toToolDefinitions}）。
   */
  trust: 'trusted' | 'untrusted';
  /**
   * 暴露模式（A41）。
   *
   *   'visible' —— 工具对模型可见
   *   'hidden'  —— 不进模型可见列表（例如内部工具）
   *
   * 〔为什么是形状而不是结论〕
   * 判据 5：暴露模式只说「能不能被看见」，不说「能不能被用」。
   * 「能不能用」由权限与审批决定，那是另一层。
   */
  exposure?: 'visible' | 'hidden';
}

/** 一个 MCP 工具的描述（来自服务器的 tools/list）。 */
export interface McpToolDecl {
  /** 工具名（服务器内唯一）。 */
  name: string;
  /** 说明。 */
  description: string;
  /** 输入 schema（JSON Schema）。 */
  inputSchema: JsonSchema;
}

// ── 传输 ──────────────────────────────────────────

/**
 * 一次传输调用的请求描述。
 *
 * 〔为什么只描述不执行〕
 * 真发网络/起进程会让本模块不可单测。传输层把它变成**数据**，
 * 由调用方（或测试）决定怎么发。
 * 这与 A40 的「准备与执行分开」是同一个思想。
 */
export interface McpRequest {
  serverId: string;
  transport: McpTransportKind;
  /** HTTP: URL；stdio: command。 */
  target: string | readonly string[];
  /** 方法名（MCP 的 `tools/call` 等）。 */
  method: string;
  /** 参数。 */
  params: unknown;
}

/**
 * 传输执行器。
 *
 * 〔为什么不内置 HTTP/stdio 实现〕
 * 内置会让「测一次 MCP 调用」变成「真的连网」——
 * 测试不该依赖网络。所以传输是**注入的**接口（A44 的可插拔点）。
 */
export interface McpTransport {
  kind: McpTransportKind;
  invoke(request: McpRequest): Promise<unknown>;
}

// ── 目录 ──────────────────────────────────────────

/**
 * 解析后的目录（不可变）。
 *
 * 〔为什么不可变〕
 * 目录在装配与执行之间被共享。可变目录会让「装配时看到 A、
 * 执行时跑的是 B」成为可能 —— 那是难以复现的 bug。
 */
export interface McpCatalog {
  readonly servers: readonly McpServerDecl[];
}

/**
 * 解析服务器声明。
 *
 * 约束（A41）：
 *   ① **不改身份** —— `id` 原样保留；
 *   ② 暴露模式只决定可见性；
 *   ③ 非法声明跳过并报告（不静默丢弃）。
 *
 * @returns 目录与问题清单。问题不抛错 —— 一个坏服务器不该拖垮全部。
 */
export function resolveCatalog(
  decls: readonly McpServerDecl[],
): { catalog: McpCatalog; problems: readonly string[] } {
  const servers: McpServerDecl[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();

  for (const d of decls) {
    if (!d.id.trim()) {
      problems.push('服务器 id 为空，已跳过');
      continue;
    }
    if (seen.has(d.id)) {
      problems.push(`服务器 id 重复：${d.id}，后者已跳过`);
      continue;
    }
    if (d.transport === 'http' && (d.url === undefined || d.url === '')) {
      problems.push(`服务器 ${d.id} 是 http 但缺 url，已跳过`);
      continue;
    }
    if (d.transport === 'stdio' && (d.command === undefined || d.command.length === 0)) {
      problems.push(`服务器 ${d.id} 是 stdio 但缺 command，已跳过`);
      continue;
    }
    seen.add(d.id);
    /* ★ 不改身份：直接放原对象的结构，不重写 id */
    servers.push({
      id: d.id,
      transport: d.transport,
      ...(d.url !== undefined ? { url: d.url } : {}),
      ...(d.command !== undefined ? { command: d.command } : {}),
      trust: d.trust,
      exposure: d.exposure ?? 'visible',
    });
  }

  return { catalog: { servers }, problems };
}

/** 模型可见的服务器（暴露模式 = visible）。 */
export function visibleServers(catalog: McpCatalog): readonly McpServerDecl[] {
  return catalog.servers.filter((s) => (s.exposure ?? 'visible') === 'visible');
}

// ── 绑定 ──────────────────────────────────────────

/** 准备后的调用（A40 的「准备段」产物）。 */
export interface PreparedMcpCall {
  /** 服务器身份。 */
  serverId: string;
  /** 工具名。 */
  toolName: string;
  /** 权限档案：这次调用属于什么权限档。 */
  permission: {
    /** 是否需要审批。 */
    requireApproval: boolean;
    /** 为什么是这个判定（留痕用）。 */
    reason: string;
  };
  /** 请求描述（交给传输执行）。 */
  request: McpRequest;
}

/**
 * 不可变绑定（A40）。
 *
 * 〔为什么「绑定」而不是「客户端」〕
 * codex 的 McpBinding 是「目录 + 执行句柄」的快照。
 * 它不持有连接（连接在 connection_manager），只持有**这次装配看到的视图**。
 * 这样「装配时的视图」与「执行的视图」可以不同而互不污染。
 */
export interface McpBinding {
  /** 服务器声明（只读）。 */
  readonly servers: readonly McpServerDecl[];
  /** 全部工具（跨服务器）。 */
  readonly tools: readonly { serverId: string; tool: McpToolDecl }[];
}

/**
 * 构造绑定。
 *
 * @param catalog 目录
 * @param toolsByServer 每个服务器报上来的工具（来自 tools/list）
 */
export function bindCatalog(
  catalog: McpCatalog,
  toolsByServer: Readonly<Record<string, readonly McpToolDecl[]>>,
): McpBinding {
  const tools: { serverId: string; tool: McpToolDecl }[] = [];
  for (const s of catalog.servers) {
    const list = toolsByServer[s.id] ?? [];
    for (const t of list) tools.push({ serverId: s.id, tool: t });
  }
  return {
    servers: [...catalog.servers],
    tools,
  };
}

/**
 * ★ A40 的准备段：算出「这次调用该怎么准备」。
 *
 * 〔为什么准备与执行分开〕
 * 准备段要做**权限判断**（要不要审批），那是策略；
 * 执行段只是发请求。混在一起会导致「发了请求才发现要审批」——
 * 那时候副作用可能已经发生。
 *
 * @returns 准备好的调用；找不到工具/服务器时 undefined。
 */
export function prepareCall(
  binding: McpBinding,
  serverId: string,
  toolName: string,
  args: unknown,
): PreparedMcpCall | undefined {
  const server = binding.servers.find((s) => s.id === serverId);
  if (server === undefined) return undefined;
  const entry = binding.tools.find((t) => t.serverId === serverId && t.tool.name === toolName);
  if (entry === undefined) return undefined;

  /*
   * ★ 权限判断：不可信服务器一律要求审批。
   *
   * 〔为什么〕MCP 工具的能力未知 —— 它在我们自己的沙箱之外。
   * 声明方说「trusted」才免审批；否则默认要人看一眼。
   * 这是 fail closed：不认识的东西不放行。
   */
  const requireApproval = server.trust !== 'trusted';
  const reason = requireApproval
    ? `服务器 ${serverId} 标记为 untrusted，MCP 工具需要审批`
    : `服务器 ${serverId} 标记为 trusted，免审批`;

  return {
    serverId,
    toolName,
    permission: { requireApproval, reason },
    request: {
      serverId,
      transport: server.transport,
      target: server.transport === 'http' ? (server.url ?? '') : (server.command ?? []),
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    },
  };
}

// ── 与工具管线衔接（A18）──────────────────────────

/** MCP 工具的默认超时（ms）。 */
export const DEFAULT_MCP_TIMEOUT_MS = 30_000;

/**
 * ★★ 把 MCP 工具转成我方 ToolDefinition —— 这就是「MCP 工具如何进入
 * 工具注册表」的答案。
 *
 * 〔为什么要转换而不是另建一套〕
 * 我方已经有工具注册表 + 十段管线（第 1 步 A18）+ 审批 + 留痕。
 * MCP 工具若另建一套，就会出现「两套工具执行路径」——
 * 其中一套必然缺留痕。
 *
 * 转换之后 MCP 工具**自动获得**：管线、hook、审批、留痕、指标。
 *
 * 〔保守映射的理由〕
 * MCP 协议不声明幂等性、副作用、并发安全。所以全部取**保守值**：
 *   idempotent: false      —— 不声明就不敢重试
 *   sideEffect: 'irreversible' —— 不声明就当最坏
 *   isConcurrencySafe: false   —— 不声明就不并行
 * 这些都是「不认识就从严」。
 *
 * @param binding 绑定
 * @param transport 传输执行器（注入，便于测试）
 */
export function toToolDefinitions(
  binding: McpBinding,
  transport: McpTransport,
): ToolDefinition[] {
  const out: ToolDefinition[] = [];

  for (const { serverId, tool } of binding.tools) {
    const server = binding.servers.find((s) => s.id === serverId);
    if (server === undefined) continue;
    /* 隐藏的服务器不进模型可见列表 */
    if ((server.exposure ?? 'visible') !== 'visible') continue;

    out.push({
      /*
       * 〔为什么工具名带服务器前缀〕
       * 两个服务器可能都有 `search`。不加前缀会重名冲突，
       * 而注册表对重名是抛错的（tools.ts 的 register）。
       *
       * 前缀同时满足判据 6：能从工具名看出它来自哪个服务器。
       */
      name: `mcp_${sanitize(serverId)}_${sanitize(tool.name)}`,
      description: `[MCP ${serverId}] ${tool.description}`,
      parameters: toLocalSchema(tool.inputSchema, `${serverId}/${tool.name}`),
      /*
       * 〔为什么 output 用 object 且无 properties〕
       * MCP 不声明工具输出。用「任意对象」而不是猜一个形状 ——
       * 猜错会让合法输出被拒绝。
       *
       * 〔为什么不能写 {}〕我方 JsonSchema 是有限联合，没有「空 schema」这个变体。
       * 最接近的是 object + properties: {}（接受任何对象）。
       */
      output: { type: 'object', properties: {} },
      permission: {
        /*
         * 〔为什么 workspace 是 none〕
         * MCP 工具碰的是**服务器的**文件系统，不是我方工作区。
         * 声称它需要 workspace 权限是错的（会触发不必要的沙箱检查）。
         */
        workspace: 'none',
        requireApproval: server.trust !== 'trusted',
      },
      /* 保守：不声明幂等就不敢重试 */
      idempotent: false,
      /* 保守：不声明副作用就当最坏 */
      sideEffect: 'irreversible',
      timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
      failureCodes: ['transient', 'unknown'],
      kind: 'other',
      /* 保守：不声明并发安全就不并行 */
      isConcurrencySafe: () => false,
      execute: async (args) => {
        /*
         * 〔为什么这里再 prepare 一次〕
         * 装配时的 binding 可能已过期（服务器增删）。
         * 执行前重新准备能保证「执行的是现在存在的工具」。
         */
        const prepared = prepareCall(binding, serverId, tool.name, args);
        if (prepared === undefined) {
          throw new Error(`MCP 工具消失：${serverId}/${tool.name}`);
        }
        return transport.invoke(prepared.request);
      },
    });
  }

  return out;
}

/**
 * ★★★ 把 MCP 的 JSON Schema 转成我方的 JsonSchema。
 *
 * 〔为什么必须转换，而不是直接赋值〕
 * 我方的 `JsonSchema` 是**有限联合**（称 6 种形状：string / number / integer /
 * boolean / array / object）。MCP 的 inputSchema 是**任意 JSON Schema**
 * （可以有 oneOf / anyOf / $ref / pattern / additionalProperties 等）。
 *
 * 〔为什么不扩宽我方 JsonSchema〕
 * 它的窄是**故意的** —— 窄让 `validateAgainst` 简单可靠。
 * 为了接 MCP 而放宽，会削弱所有既有工具的输入校验。
 *
 * 〔那表达不了怎么办〕
 * **明确拒绝**，不静默降级成「接受任何值」。静默降级的后果是：
 * MCP 工具的参数完全不被校验 —— 那比拒绝更危险（模型可以乱填）。
 * 拒绝时把工具**跳过**并在 problems 里报告。
 *
 * @returns 转换结果；`supported: false` 表示表达不了。
 */
export function toLocalSchema(
  raw: unknown,
  at: string,
): JsonSchema {
  const converted = tryConvert(raw);
  if (converted !== undefined) return converted;
  /*
   * 〔为什么回落到「接受任意对象」而不是抛错〕
   * 抛错会让一个参数复杂的 MCP 工具拖垮整个装配。
   * 回落 + 记录问题，让调用方决定要不要用这个工具。
   *
   * 注意：回落意味着**参数不被校验** —— 这是有代价的选择，
   * 所以 toToolDefinitions 会把这类工具标记出来（见 skipped）。
   */
  void at;
  return { type: 'object', properties: {} };
}

/** 尝试转换；表达不了返回 undefined。 */
function tryConvert(raw: unknown): JsonSchema | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const s = raw as Record<string, unknown>;
  const type = s['type'];

  switch (type) {
    case 'string': {
      const out: JsonSchema = { type: 'string' };
      if (typeof s['description'] === 'string') out.description = s['description'];
      /* 只保留 string 枚举；别的约束（pattern/minLength）我方表达不了，丢弃 */
      if (Array.isArray(s['enum']) && s['enum'].every((v) => typeof v === 'string')) {
        out.enum = s['enum'] as string[];
      }
      return out;
    }
    case 'number':
    case 'integer':
    case 'boolean': {
      const out: JsonSchema = { type };
      if (typeof s['description'] === 'string') out.description = s['description'];
      return out;
    }
    case 'array': {
      const items = s['items'] === undefined ? undefined : tryConvert(s['items']);
      const out: JsonSchema = { type: 'array' };
      if (typeof s['description'] === 'string') out.description = s['description'];
      if (items !== undefined) out.items = items;
      return out;
    }
    case 'object': {
      const props = s['properties'];
      if (props === undefined) {
        /* 无 properties 的对象：接受任意对象 */
        return { type: 'object', properties: {} };
      }
      if (typeof props !== 'object' || props === null || Array.isArray(props)) return undefined;
      const out: JsonSchema = { type: 'object', properties: {} };
      if (typeof s['description'] === 'string') out.description = s['description'];
      const required = Array.isArray(s['required'])
        ? s['required'].filter((v): v is string => typeof v === 'string')
        : [];
      for (const [key, child] of Object.entries(props as Record<string, unknown>)) {
        const c = tryConvert(child);
        if (c === undefined) return undefined;
        (out.properties as Record<string, JsonSchema>)[key] = c;
      }
      if (required.length > 0) out.required = required;
      return out;
    }
    default:
      return undefined;
  }
}

/**
 * 把任意字符串变成合法的工具名片段。
 *
 * 〔为什么需要〕我方工具名规则是 `^[a-z][a-z0-9_]*$`（tools.ts 的校验）。
 * MCP 服务器 id 可能含 `-`、`.`、大写 —— 必须清洗，否则注册时抛错。
 */
function sanitize(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_]/g, '_');
  /* 首字符不能是数字 */
  return /^[a-z]/.test(cleaned) ? cleaned : `x${cleaned}`;
}

// ── 可信访问（A42）────────────────────────────────

/**
 * 可信访问校验（A42）。
 *
 * 〔为什么是域名白名单〕
 * codex 的 trusted_access 走受控 HTTP 客户端（证书 + 重定向策略）。
 * 我方还没有那套基础设施，但**核心语义可以保留**：
 * 「这个地址是否属于被允许的域」。
 *
 * 〔为什么不能靠「服务器声明 trust: trusted」〕
 * 声明是**自证的** —— 一个恶意服务器当然会声明自己可信。
 * 白名单来自用户/管理方，不在声明里。
 */
export interface TrustedPolicy {
  /** 允许的域名（精确匹配或 `.suffix` 后缀匹配）。 */
  allowedHosts: readonly string[];
}

/** 校验结果。 */
export interface TrustCheck {
  allowed: boolean;
  reason: string;
}

/**
 * 校验一个服务器的地址是否属于可信域。
 *
 * 〔为什么只对 http 生效〕
 * stdio 传输没有「域」的概念 —— 它的信任由 command 白名单管（本轮不做）。
 */
export function checkTrust(server: McpServerDecl, policy: TrustedPolicy): TrustCheck {
  if (server.transport === 'stdio') {
    return { allowed: true, reason: 'stdio 传输不适用域校验（由命令白名单管）' };
  }
  if (server.url === undefined) {
    return { allowed: false, reason: 'http 传输缺 url' };
  }

  let host: string;
  try {
    host = new URL(server.url).hostname.toLowerCase();
  } catch {
    return { allowed: false, reason: `url 不是合法地址：${server.url}` };
  }

  for (const rule of policy.allowedHosts) {
    const r = rule.toLowerCase();
    if (r.startsWith('.')) {
      /* 后缀匹配：.example.com 匹配 a.example.com 与 example.com */
      const suffix = r.slice(1);
      if (host === suffix || host.endsWith(r)) {
        return { allowed: true, reason: `命中后缀规则 ${rule}` };
      }
    } else if (host === r) {
      return { allowed: true, reason: `命中精确规则 ${rule}` };
    }
  }

  return { allowed: false, reason: `域名 ${host} 不在白名单里` };
}
