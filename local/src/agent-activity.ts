/**
 * Agent 活动轨迹的**对外视图**（给人看的）。
 *
 * **文档依据（范式 §2.1 表现层 / §7 反模式 #10）：**
 *
 *   三层记录（运行时 §8.1）：turn / step / wake
 *
 *   展示什么（范式）：
 *     L1 任务摘要     做完没有、用了多久
 *     L2 步骤时间线   做了什么、成功失败
 *     L3 单步证据     输入输出摘要、来源
 *
 *   **不展示**：原始 CoT、系统提示词、密钥、无意义的模型参数。
 *
 *   〔为什么连 CoT 都不展示〕"CoT 不是真实推理过程（会被当证据误用）、
 *   泄露带来注入风险、对使用者没有决策价值。他要的是「依据」和「证据」，
 *   不是「内心独白」。"
 *
 * **所以这里刻意做三件事：**
 *   ① 把 `reasoning` / `reasoningTokens` **排除掉**，不进任何对外结构
 *   ② 工具结果只给**摘要 + 指针**（哪个文件、哪些行、多少条命中），不给全文
 *   ③ 失败给**结构化原因**（错误码 + 一句话），不给人猜
 */

import type { ToolLoopStep } from './tool-loop.js';
import type { WorkerStats } from './worker.js';
import { summarizeProcess, retentionOfTool, type ProcessSummary } from './process.js';

// ── L2：步骤时间线 ──────────────────────────────────

export type StepKind = 'tool' | 'decided' | 'invalid';

export interface TraceStepView {
  /** 第几步（1-based）。 */
  step: number;
  /** 这一步干了什么：调工具 / 给出决定 / 出错。 */
  kind: StepKind;
  /** 这一步花了多少 token（只有输出 token，不含思考）。 */
  outputTokens: number;
  /** 这一步输入里命中了多少缓存 token。 */
  cacheHitTokens: number;
  /** 耗时（模型这次调用）。 */
  latencyMs: number;
  /** 工具调用（kind=tool 时）。 */
  tools?: ToolCallView[];
  /** 出错原因（kind=invalid 时）。 */
  error?: string;
}

/** 工具结果的可展开详情。按类型渲染，而不是丢一段 JSON 给人。 */
export type ToolDetail =
  | {
      kind: 'matches';
      /** 总命中数（可能大于 items.length，见 truncated）。 */
      total: number;
      files: number;
      scannedFiles: number;
      /**
       * 实际扫过的文件名（有上限）。
       *
       * 〔为什么需要〕原来只有 `scannedFiles: number`——界面显示
       * 「扫了 14 个文件」，但**看不出是哪 14 个**。用户明确要求能看到。
       *
       * 〔为什么有上限〕扫 500 个文件时把 500 个路径塞进 trace 会让消息
       * 记录与界面都爆掉。超出上限时只给前 N 个 + `scannedMore`。
       */
      scanned?: string[];
      /** 超出上限、没列出的文件数。 */
      scannedMore?: number;
      items: Array<{ path: string; line: number; text: string }>;
      truncated: boolean;
    }
  | {
      /**
       * 任务板列表（`list_tasks`）。
       *
       * 〔为什么需要这个 kind〕`list_tasks` 返回
       * `{ tasks: [{ taskId, subject, mode, revision, remaining, ... }] }`，
       * 而上一版的兜底**刻意跳过 JSON**，于是界面只剩一行「返回 507 字符」——
       * **完全看不到内容**。
       *
       * 用户：「这个地方没办法体现呀，我看 easyCode / dsh / codex /
       * claudecode 他们应该是可以体现的吧」——确实，那四个都能看工具输出。
       *
       * 所以：认得出是任务列表就按任务列表渲染，而不是丢弃。
       */
      kind: 'tasks';
      items: Array<{
        taskId: string;
        subject: string;
        mode: string;
        revision: number;
        remaining: number;
        accepted: string[];
        declined: Array<{ agentId: string; reason: string }>;
        state: string;
      }>;
      truncated: boolean;
    }
  | {
      kind: 'lines';
      path: string;
      offset: number;
      totalLines: number;
      lines: string[];
      hasMore: boolean;
    }
  | {
      kind: 'entries';
      items: Array<{ name: string; kind: string }>;
      truncated: boolean;
    }
  | {
      /**
       * 结构化 JSON（R4）。
       *
       * 〔为什么不直接用 `text` 装格式化后的字符串〕
       * 因为渲染层要做**逐 token 着色 + 逐层折叠**，
       * 必须有结构；字符串只能整块显示（§6.1）。
       *
       * 〔为什么 value 是 unknown〕它就是工具返回的原始结构，
       * 不同工具形状不同。渲染层用 `buildJsonView` 逐层遍历，
       * 不需要预先知道形状。
       */
      kind: 'json';
      value: unknown;
    }
  | { kind: 'text'; text: string };

export interface ToolCallView {
  name: string;
  /** 参数摘要——只给**有意义的字段**，不 dump 整个 JSON。 */
  args: string;
  ok: boolean;
  /** 失败码（ok=false 时）：not_found / forbidden / invalid / output_invalid / transient / unknown。 */
  code?: string;
  /** L3 证据：结果摘要（不是全文）。 */
  digest: string;
  /**
   * 可展开的详情——**结构化**，不是原始 JSON 字符串。
   *
   * 〔为什么不用字符串〕第一版直接把 `result.content`（JSON 文本）
   * 存进来，展开后看到的是一串 `{"pattern":...,"matches":[...]}`。
   * 人能读的是"哪一行有什么"，不是 JSON。所以这里按工具类型给出结构，
   * 由前端渲染成可读的样子。
   */
  detail?: ToolDetail;
  /** 结果被截断了吗。 */
  truncated?: boolean;
  /**
   * 在过程块里的保留级别（UI 决定，借用 EasyCode 的档词语义）。
   * Required 的步骤不折叠——它们有副作用，人不看就不知道发生了什么。
   */
  retention: 'Required' | 'Optional(Tool)' | 'Optional(Commentary)';
  /** 耗时。 */
  durationMs: number;
}

/**
 * 把工具结果压成一行摘要。
 *
 * **为什么不能直接给全文**：`read_file` 一次可能 200 行，
 * 把它塞进界面等于让人读第二遍代码。人要看的是"它读了哪一段"。
 */
export function digestToolResult(name: string, value: unknown, content: string): string {
  // 已知形状给结构化摘要
  if (typeof value === 'object' && value !== null) {
    const v = value as Record<string, unknown>;

    // read_file → "路径 第 X-Y 行 / 共 N 行"
    if (typeof v['path'] === 'string' && Array.isArray(v['lines'])) {
      const offset = typeof v['offset'] === 'number' ? v['offset'] : 1;
      const count = v['lines'].length;
      const total = typeof v['totalLines'] === 'number' ? v['totalLines'] : count;
      return `${v['path']} 第 ${offset}-${offset + count - 1} 行 / 共 ${total} 行`;
    }

    // grep → "N 条命中（扫了 M 个文件）"
    if (Array.isArray(v['matches']) && typeof v['scannedFiles'] === 'number') {
      const n = v['matches'].length;
      const files = new Set(
        (v['matches'] as Array<{ path?: unknown }>).map((m) => String(m.path ?? '')),
      ).size;
      const suffix = v['truncated'] === true ? '（已截断）' : '';
      return `${n} 条命中，涉及 ${files} 个文件，扫了 ${v['scannedFiles']} 个文件${suffix}`;
    }

    // list → "N 个条目"
    if (Array.isArray(v['entries'])) {
      const dirs = (v['entries'] as Array<{ kind?: unknown }>).filter((e) => e.kind === 'dir').length;
      const files = v['entries'].length - dirs;
      const suffix = v['truncated'] === true ? '（已截断）' : '';
      return `${v['entries'].length} 个条目（${dirs} 目录 / ${files} 文件）${suffix}`;
    }
  }

  // 未知形状：给长度而不是内容
  return `${name} 返回 ${content.length} 字符`;
}

/** 参数摘要：只留标量字段，长值截断。 */
export function digestArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return String(args);
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (v === null || v === undefined) continue;
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    const shown = text.length > 60 ? `${text.slice(0, 60)}…` : text;
    parts.push(`${k}=${shown}`);
  }
  return parts.join(' ') || '（无参数）';
}

/** 一步 → 对外视图。**刻意丢掉 usage.reasoningTokens**。 */
export function toStepView(step: ToolLoopStep): TraceStepView {
  const view: TraceStepView = {
    step: step.step,
    kind:
      step.kind === 'tool_calls' ? 'tool' : step.kind === 'actions' ? 'decided' : 'invalid',
    // 只给输出 token；思考 token 不进对外结构
    outputTokens: step.usage?.completionTokens ?? 0,
    // 缓存命中是**成本信息**，不是思维内容——该给
    cacheHitTokens: step.usage?.cacheHitTokens ?? 0,
    latencyMs: step.usage?.latencyMs ?? 0,
  };

  if (step.results !== undefined) {
    view.tools = step.results.map(({ call, result }) => {
      const name = call.function.name;
      let parsedArgs: unknown = call.function.arguments;
      try {
        parsedArgs = JSON.parse(call.function.arguments);
      } catch {
        // 参数不是 JSON 时原样显示——那本身就是证据
      }
      const tool: ToolCallView = {
        name,
        args: digestArgs(parsedArgs),
        ok: result.ok,
        digest: digestToolResult(name, result.value, result.content),
        retention: retentionOfTool(name),
        durationMs: result.durationMs,
      };
      const detail = buildDetail(name, result.value, result.content);
      if (detail !== undefined) tool.detail = detail;
      if (!result.ok && result.code !== null) tool.code = result.code;
      if (result.truncated) tool.truncated = true;
      return tool;
    });
  }

  if (step.error !== null) view.error = step.error;
  return view;
}

// ── L1：任务摘要 ────────────────────────────────────

export interface AgentActivityView {
  agentId: string;
  /** L1：在忙吗。 */
  busy: boolean;
  /** L1：这一轮花了多久（各步耗时之和）。 */
  totalLatencyMs: number;
  /** L1：这一轮调了几次工具。 */
  toolCallCount: number;
  /** L1：这一轮输出多少 token（不含思考）。 */
  outputTokens: number;
  /**
   * L1：这一轮输入里命中缓存的比例（0~1）。
   *
   * **为什么值得展示**：缓存命中直接决定成本，而命中率突然掉到 0
   * 通常意味着前缀被破坏了（比如把时间戳放进 system 开头）。
   * 这是唯一一个"既能看钱又能看出装配问题"的数字。
   */
  cacheHitRatio: number;
  /** L1：命中的输入 token 数。 */
  cacheHitTokens: number;
  /** L1：未命中的输入 token 数。 */
  cacheMissTokens: number;
  /** L1：最近一次错误。 */
  lastError: string | null;
  /** L2：步骤时间线。 */
  steps: TraceStepView[];
  /**
   * 过程摘要（照 DSH）：按类别计数 + 一行说明。
   *
   * 形状：{ counts: [{label:'搜索',count:3},...], line: '搜索 3 · 读取 2 · 3.9s' }
   * 人先看这一行，需要时再展开看细节。
   */
  process: ProcessSummary;
  /** 统计（来自 WorkerStats，已剔除 reasoningTokens）。 */
  stats: {
    wakesHandled: number;
    messagesSpoken: number;
    decisionFailures: number;
    contextFailures: number;
  };
}

/**
 * worker 的轨迹 → 对外活动视图。
 *
 * 注意：`WorkerStats` 里没有 reasoningTokens，所以不需要额外剔除；
 * 但**如果将来有人往 stats 里加了思考 token，这里也不该透出去**——
 * 这不是"漏了"，是设计。
 */
export function toActivityView(
  agentId: string,
  steps: readonly ToolLoopStep[],
  stats: WorkerStats,
): AgentActivityView {
  const views = steps.map(toStepView);
  // 过程摘要：把 steps 里的工具按类别计数
  const process = summarizeProcess(
    steps.map((s) => ({
      kind: s.kind,
      latencyMs: s.usage?.latencyMs ?? 0,
      outputTokens: s.usage?.completionTokens ?? 0,
      tools: (s.results ?? []).map((r) => ({ name: r.call.function.name })),
    })),
  );

  const cacheHit = steps.reduce((n, s) => n + (s.usage?.cacheHitTokens ?? 0), 0);
  const cacheMiss = steps.reduce((n, s) => n + (s.usage?.cacheMissTokens ?? 0), 0);
  const cacheTotal = cacheHit + cacheMiss;

  return {
    agentId,
    busy: stats.busy,
    totalLatencyMs: views.reduce((n, s) => n + s.latencyMs, 0),
    toolCallCount: views.reduce((n, s) => n + (s.tools?.length ?? 0), 0),
    outputTokens: views.reduce((n, s) => n + s.outputTokens, 0),
    cacheHitTokens: cacheHit,
    cacheMissTokens: cacheMiss,
    cacheHitRatio: cacheTotal === 0 ? 0 : cacheHit / cacheTotal,
    lastError: stats.lastError,
    steps: views,
    process,
    stats: {
      wakesHandled: stats.wakesHandled,
      messagesSpoken: stats.messagesSpoken,
      decisionFailures: stats.decisionFailures,
      contextFailures: stats.contextFailures,
    },
  };
}

// ── wake 层：为什么醒 / 为什么不说 ────────────────────

export interface WakeView {
  at: string;
  source: string;
  seq: number | null;
  reason: string;
  decision: string;
  /** ★ 沉默的原因——最有调试价值的一列（运行时 §8.2）。 */
  skippedReason?: string;
}

/**
 * 唤醒痕迹 → 对外视图。
 *
 * **"它为什么没回我"必须能立刻回答**（运行时 §8.2）。
 * 如果这条记录不存在，系统就不可调试。
 */
export function toWakeViews(
  traces: ReadonlyArray<{
    at: string;
    source: string;
    seq: number | null;
    reason: string;
    decision: string;
    skippedReason?: string;
  }>,
): WakeView[] {
  return traces.map((t) => ({
    at: t.at,
    source: t.source,
    seq: t.seq,
    reason: t.reason,
    decision: t.decision,
    ...(t.skippedReason === undefined ? {} : { skippedReason: t.skippedReason }),
  }));
}

// ── 结构化详情 ──────────────────────────────────────
//
// 每个上限都是"够核对"而不是"够全量":
//   命中 60 条 / 行 120 行 / 条目 60 个 / 纯文本 2000 字符
// 超出就标记 truncated，前端显示"还有 N 条未显示"。
// 〔为什么〕人核对时看的是"有没有这几行"，不是"把 200 条全读完"。

const MAX_MATCHES = 60;
const MAX_LINES = 120;
const MAX_ENTRIES = 60;
const MAX_TEXT = 2000;
/**
 * grep 最多列出多少个"扫描过的文件"。
 *
 * 〔为什么是 20〕它不是给人逐条读的，是让人判断"扫的范围对不对"。
 * 20 个足够看出目录结构；再多的信息量递减、trace 体积却线性涨。
 * 超出时给 `scannedMore` 计数。
 */
const MAX_SCANNED_NAMES = 20;
/** 任务板最多列多少个任务。任务板通常 < 20 条，这个上限很宽。 */
const MAX_TASKS = 30;

/**
 * 从工具的规范化返回值里提取可展开的结构。
 *
 * **只在认得这个工具的输出形状时给结构**——认不出就走纯文本兜底。
 * 这样新增工具不用改这里也能展开。
 */
export function buildDetail(
  name: string,
  value: unknown,
  content: string,
): ToolDetail | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;

  // grep → 命中明细
  if (Array.isArray(v['matches'])) {
    const all = v['matches'] as Array<{ path?: unknown; line?: unknown; text?: unknown }>;
    const items = all.slice(0, MAX_MATCHES).map((m) => ({
      path: String(m.path ?? ''),
      line: typeof m.line === 'number' ? m.line : 0,
      text: String(m.text ?? ''),
    }));
    const scannedFiles = typeof v['scannedFiles'] === 'number' ? v['scannedFiles'] : 0;
    const scannedAll = Array.isArray(v['scanned'])
      ? (v['scanned'] as unknown[]).map((x) => String(x))
      : [];
    const scanned = scannedAll.slice(0, MAX_SCANNED_NAMES);
    const scannedMore = Math.max(0, scannedAll.length - scanned.length);
    return {
      kind: 'matches',
      total: all.length,
      files: new Set(all.map((m) => String(m.path ?? ''))).size,
      scannedFiles,
      ...(scanned.length > 0 ? { scanned } : {}),
      ...(scannedMore > 0 ? { scannedMore } : {}),
      items,
      truncated: all.length > MAX_MATCHES,
    };
  }

  // read_file → 带行号的行
  if (typeof v['path'] === 'string' && Array.isArray(v['lines'])) {
    const all = v['lines'] as unknown[];
    return {
      kind: 'lines',
      path: v['path'],
      offset: typeof v['offset'] === 'number' ? v['offset'] : 1,
      totalLines: typeof v['totalLines'] === 'number' ? v['totalLines'] : all.length,
      lines: all.slice(0, MAX_LINES).map((l) => String(l)),
      hasMore: all.length > MAX_LINES || v['hasMore'] === true,
    };
  }

  // list → 条目
  if (Array.isArray(v['entries'])) {
    const all = v['entries'] as Array<{ name?: unknown; kind?: unknown }>;
    return {
      kind: 'entries',
      items: all.slice(0, MAX_ENTRIES).map((e) => ({
        name: String(e.name ?? ''),
        kind: String(e.kind ?? ''),
      })),
      truncated: all.length > MAX_ENTRIES || v['truncated'] === true,
    };
  }

  // list_tasks → 任务列表
  if (Array.isArray(v['tasks'])) {
    const all = v['tasks'] as Array<Record<string, unknown>>;
    return {
      kind: 'tasks',
      items: all.slice(0, MAX_TASKS).map((task) => ({
        taskId: String(task['taskId'] ?? ''),
        subject: String(task['subject'] ?? ''),
        mode: String(task['mode'] ?? ''),
        revision: typeof task['revision'] === 'number' ? task['revision'] : 0,
        remaining: typeof task['remaining'] === 'number' ? task['remaining'] : 0,
        accepted: Array.isArray(task['accepted'])
          ? (task['accepted'] as unknown[]).map((x) => String(x))
          : [],
        declined: Array.isArray(task['declined'])
          ? (task['declined'] as Array<Record<string, unknown>>).map((d) => ({
              agentId: String(d['agentId'] ?? ''),
              reason: String(d['reason'] ?? ''),
            }))
          : [],
        state: String(task['state'] ?? ''),
      })),
      truncated: all.length > MAX_TASKS,
    };
  }

  /**
   * 兜底：认不出形状时也给内容。
   *
   * 〔为什么改了上一版的行为〕上一版是「**只在内容不是 JSON 时**才给文本」，
   * 注释说"认不出形状的 JSON 直接摊给人看没意义"。
   *
   * 但结果是：`list_tasks` 这类结构我们还没认识的工具，
   * 界面上只剩一行「返回 507 字符」，**一个人完全不知道它拿到了什么**。
   *
   * > 看不见内容，比"看到一堆 JSON"更糟。
   *
   * 所以改成：认不出形状也格式化展示（有长度上限）。
   * 人能核对"它到底拿到了什么"，这是可审计的前提。
   */
  if (content !== '') {
    const trimmed = content.trimStart();
    const isJson = trimmed.startsWith('{') || trimmed.startsWith('[');
    if (isJson) {
      /*
       * ★ R4：能解析的 JSON 走**结构化视图**，而不是一段格式化文本。
       *
       * 〔为什么不再 `JSON.stringify(…, null, 2)` 当文本给〕
       * 那只是"好看一点的字符串"：不能折叠、不能着色、
       * 深层结构要人自己数括号。§6.1 要求的是五类着色 + 深度折叠。
       *
       * 〔为什么把 value 送出去而不是字符串〕
       * 渲染层要逐 token 着色、逐层折叠，必须有结构。
       * 而且这个 value 本来就是 JSON（能序列化才能走到这里），
       * 所以跨 API 传输没问题。
       *
       * 〔解析失败怎么办〕退回纯文本（§10）——坏 JSON 也要能看。
       */
      try {
        const parsed: unknown = JSON.parse(content);
        return { kind: 'json', value: parsed };
      } catch {
        return { kind: 'text', text: content.slice(0, MAX_TEXT) };
      }
    }
    return { kind: 'text', text: content.slice(0, MAX_TEXT) };
  }

  void name;
  return undefined;
}
