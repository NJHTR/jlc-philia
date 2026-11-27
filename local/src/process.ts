/**
 * 过程块的分组与摘要——照 DSH 的做法。
 *
 * **DSH 的关键洞察**（`conversation-nodes/process-groups.ts` 原文）：
 *
 *   "One Node, two rows: reasoning joins the step run, a reply stands outside it."
 *
 * 即：**思考 + 工具调用属于同一个「过程」，正文独立站在过程之外**。
 * 这不是排版偏好——它反映真实的因果：过程和正文是同一轮里两个不同层次的东西。
 *
 * 我们原来把「思考块」和「工具轨迹」做成两个独立的折叠块，人要点两次才看全。
 * 复刻后合成一个块：一行摘要 + 一次展开。
 *
 * **摘要不是列工具名，而是按类别计数**（`process-activity.ts` 的 `processActivity`）：
 *
 *   read 2 · search 3 · write 1        ← 按次数降序
 *
 * 为什么：人关心的是"它读了几次、搜了几次"，而不是"它第三次调的是 grep 还是 glob"。
 * 具体工具名留到展开后看。
 */

/** 工具的活动类别（照 DSH 的 `activity()` 函数）。 */
export type ProcessActivity =
  | 'read'
  | 'readImage'
  | 'search'
  | 'write'
  | 'edit'
  | 'commands'
  | 'code'
  | 'webSearch'
  | 'webFetch'
  | 'subagents'
  | 'plan'
  | 'questions'
  | 'tools';

/** 类别 → 中文标签。 */
const ACTIVITY_LABEL: Record<ProcessActivity, string> = {
  read: '读取',
  readImage: '看图',
  search: '搜索',
  write: '写入',
  edit: '编辑',
  commands: '执行命令',
  code: '运行代码',
  webSearch: '联网搜索',
  webFetch: '抓取网页',
  subagents: '子任务',
  plan: '规划',
  questions: '询问',
  tools: '工具',
};

/**
 * 判定一个工具属于哪个类别。
 *
 * **未知工具落到 `tools`**，而不是忽略——忽略会让摘要少算，
 * 人看到的计数与实际不符。
 */
export function activityOf(name: string): ProcessActivity {
  if (name === 'read_file' || name === 'read') return 'read';
  if (name === 'read_image') return 'readImage';
  if (name === 'grep' || name === 'glob' || name === 'list' || name.endsWith('_inspect')) return 'search';
  if (name === 'write' || name === 'write_file') return 'write';
  if (name === 'edit' || name === 'apply_patch') return 'edit';
  if (name === 'bash' || name === 'pwsh' || name === 'exec_command' || name.startsWith('terminal_')) {
    return 'commands';
  }
  if (name === 'run_code') return 'code';
  if (name === 'web_search') return 'webSearch';
  if (name === 'web_fetch') return 'webFetch';
  if (name === 'subagent' || name.startsWith('subagent_')) return 'subagents';
  // 任务板属于"规划"：认领/拒绝/完成都是在推进计划
  if (
    name === 'list_tasks' ||
    name === 'claim_task' ||
    name === 'decline_task' ||
    name === 'complete_task' ||
    name === 'release_task' ||
    name === 'todo_write'
  ) {
    return 'plan';
  }
  if (name === 'ask_user_question' || name === 'request_user_input') return 'questions';
  return 'tools';
}

export function activityLabel(kind: ProcessActivity): string {
  return ACTIVITY_LABEL[kind] ?? '工具';
}

// ── 截断：按字素簇，不切坏字符 ──────────────────────

/**
 * 按**字素簇**截断。
 *
 * 〔为什么不用 slice〕`str.slice(0, 160)` 会把 emoji、组合字符、
 * 代理对切成半个，渲染出乱码方块。DSH 用 `Intl.Segmenter`
 * 按 grapheme 切，我们也这么做。
 */
const SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function truncateGraphemes(text: string, max: number): { text: string; truncated: boolean } {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return { text: normalized, truncated: false };
  const out: string[] = [];
  for (const { segment } of SEGMENTER.segment(normalized)) {
    if (out.length >= max - 1) {
      return { text: `${out.join('').trimEnd()}…`, truncated: true };
    }
    out.push(segment);
  }
  return { text: normalized, truncated: false };
}

// ── 实时详情：从参数里挑最关键的一个 ────────────────

/**
 * 参数 key 的优先级（照 DSH 的 `LIVE_TOOL_DETAIL_KEYS`）。
 *
 * **只取一个最相关的值**，而不是把整份参数摊出来。
 * 因为一行摘要里能读的只有一个短语：「读 tools.ts」比
 * 「path=local/src/tools.ts offset=40 limit=30」更接近人话。
 */
const DETAIL_KEY_PRIORITY = [
  'title', 'description', 'objective', 'task', 'task_name', 'name',
  'question', 'questions', 'prompt', 'message',
  'command', 'cmd', 'queries', 'query', 'pattern',
  'url', 'uri', 'file_path', 'path', 'target', 'action', 'status',
] as const;

const LIVE_DETAIL_MAX = 160;

/** 从参数对象里挑出最适合放进一行摘要的文本。 */
export function liveDetailOf(args: unknown): string {
  if (typeof args === 'string') return truncateGraphemes(args, LIVE_DETAIL_MAX).text;
  if (args === null || typeof args !== 'object') return '';
  const obj = args as Record<string, unknown>;

  for (const key of DETAIL_KEY_PRIORITY) {
    const value = obj[key];
    const text =
      typeof value === 'string'
        ? value
        : Array.isArray(value) && value.every((v) => typeof v === 'string')
          ? value.join(', ')
          : '';
    if (text !== '') return truncateGraphemes(text, LIVE_DETAIL_MAX).text;
  }
  return '';
}

/**
 * 工具在**过程块里的保留级别**——这是一个 UI 决定，借用 EasyCode 的档词语义。
 *
 * 规则来自"人必须看到什么"，不是"哪个更重要"：
 *
 *   Required     有**副作用**的动作（改文件、认领任务、问人）
 *                —— 人不看就可能不知道发生了什么变化。永不折叠。
 *   Optional(Tool)      读取类（读文件、搜索、列目录）
 *                —— 结果已经在摘要里给了指针，折叠可接受。
 *   Optional(Commentary) 执行命令
 *                —— 折叠，但摘要里必须标出来（它可能有副作用）。
 *
 * 〔为什么用 EasyCode 的档位而不是自造布尔〕因为档位是可排序的，
 * 将来要"只显示 Required"或"按档位过滤"时不用再加一套。
 */
export type ProcessRetention = 'Required' | 'Optional(Tool)' | 'Optional(Commentary)';

export function retentionOfTool(name: string): ProcessRetention {
  const kind = activityOf(name);
  // 有副作用的，人必须看到
  if (kind === 'edit' || kind === 'write') return 'Required';
  // 推进计划的（认领/拒绝/完成/问人），人必须看到
  if (kind === 'plan' || kind === 'questions') return 'Required';
  // 执行命令：折叠但摘要里标注
  if (kind === 'commands' || kind === 'code') return 'Optional(Commentary)';
  // 读取类：折叠
  return 'Optional(Tool)';
}

// ── 摘要 ────────────────────────────────────────────

export interface ProcessCount {
  kind: ProcessActivity;
  label: string;
  count: number;
}

export interface ProcessSummary {
  /** 按次数降序的类别计数。 */
  counts: ProcessCount[];
  /** 有几个步骤（工具调用数）。 */
  steps: number;
  /** 总耗时。 */
  totalLatencyMs: number;
}

/**
 * 汇总一组过程步骤。
 *
 * 排序按次数降序（DSH 也是）：`搜索 3 · 读取 2` 比 `读取 2 · 搜索 3` 更能
 * 一眼看出"这轮主要在干什么"。
 */
export function summarizeProcess(steps: readonly {
  kind: string;
  latencyMs: number;
  outputTokens: number;
  tools?: ReadonlyArray<{ name: string }>;
}[]): ProcessSummary {
  const counts = new Map<ProcessActivity, number>();
  let toolCount = 0;
  for (const step of steps) {
    for (const tool of step.tools ?? []) {
      const kind = activityOf(tool.name);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      toolCount += 1;
    }
  }

  return {
    counts: [...counts.entries()]
      .map(([kind, count]) => ({ kind, label: activityLabel(kind), count }))
      .sort((a, b) => b.count - a.count),
    steps: toolCount,
    totalLatencyMs: steps.reduce((n, s) => n + s.latencyMs, 0),
  };
}

/**
 * 一行摘要文本。
 *
 * 形状：`搜索 3 · 读取 2 · 写 1 · 3.9s`
 * 没有工具时只给耗时（说明"它只是在想"）。
 */
export function summaryLine(summary: ProcessSummary, reasoningChars: number): string {
  const parts = summary.counts.map((c) => `${c.label} ${c.count}`);
  if (reasoningChars > 0) parts.push(`思考 ${reasoningChars} 字`);
  parts.push(fmtMs(summary.totalLatencyMs));
  return parts.join(' · ');
}

function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

/**
 * 去掉模型塞在思维链前面的 `<signature>…</signature>` 包装。
 *
 * 〔为什么需要〕有些模型把加密签名拼在 reasoning 开头（不是一个合法标签，
 * 而是一段包裹文本）。直接显示会让人看到一串无意义的 base64。
 * DSH 的 `reasoning-text.ts` 专门处理了这件事。
 */
export function reasoningText(text: string): string {
  if (text[0] !== '<') return text;
  const opening = '<signature>';
  if (opening.startsWith(text)) return '';
  if (!text.startsWith(opening)) return text;
  const closing = '</signature>';
  const end = text.indexOf(closing, opening.length);
  if (end === -1) return '';
  let start = end + closing.length;
  while (start < text.length) {
    if (text[start] === '\n') start += 1;
    else if (text[start] === '\r' && text[start + 1] === '\n') start += 2;
    else break;
  }
  return text.slice(start);
}

/**
 * 思考时的一行实时提示：取**最后一段**，去掉 Markdown 强调符。
 *
 * 〔为什么取最后一段〕思考是线性推进的，"它现在在想什么"在末尾。
 * 取开头只会显示一句套话（"用户问的是…"）。
 */
export function liveReasoningHint(text: string): string {
  const cleaned = reasoningText(text);
  const paragraphs = cleaned.split(/\r?\n[\t ]*\r?\n/);
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    const detail = truncateGraphemes((paragraphs[i] ?? '').replaceAll('**', ''), LIVE_DETAIL_MAX).text;
    if (detail !== '') return detail;
  }
  return '';
}
