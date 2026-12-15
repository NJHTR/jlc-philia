/**
 * 上下文装配。
 *
 * 设计取舍（运行时 §5）：
 *   · **百分比只决定初始分配，不决定裁剪**。裁剪靠 `Retention` 的显式顺序——
 *     百分比答不了"不够时先砍谁"，而真实情况几乎总是"不够"。
 *   · **Required 绝不驱逐**。系统约束、工具清单、被 @ 的那条、当前任务。
 *     如果 Required 自己就超预算，先压缩，压不动就**拒绝进入 turn**
 *     （`CONTEXT_TOO_SMALL`）—— 信息不全的 agent 比不动的 agent 更危险。
 *   · **装配开始时拍一次 watermark**，之后所有读取都用它。
 *     否则装配过程中新消息进来，模型会看到一个不一致的快照：
 *     它以为自己看全了，其实漏了最后几条。
 *   · 只用到窗口的 60%，留 40% 给输出与工具结果。工具返回不可预测，
 *     `grep` 一次可能吐几百行；把窗口用满的系统第一次工具调用就溢出。
 */

/**
 * 组装顺序。越靠前的内容在长上下文里越不容易被稀释（§5.1）。
 */
export const KIND_ORDER = [
  'pointer',
  'identity',
  'summary',
  // presence 排在 recent 之前：它是"此刻谁在场"的即时事实，
  // 比历史消息更当下。排在后面会被当成历史的一部分读过去。
  'presence',
  'trigger',
  /*
   * ★ 钩子注入的补充信息（A24）。
   *
   * 〔为什么排在 trigger 之后〕两者都是「你为什么会看到这些」的
   * 反应性说明。钩子注入是「某条钩子对刚才这件事有话说」，
   * 与 trigger 同属反应性内容，放在一起语义连贯。
   *
   * 〔为什么不排在 recent 之后〕排在后面会被当成历史的一部分读过去，
   * 而钩子的话是**此刻有效**的提醒。
   */
  'hook-context',
  'recent',
  'mentioned',
  'pending',
  'tools',
] as const;

export type SegmentKind = (typeof KIND_ORDER)[number];

/**
 * 可选内容的驱逐优先级——**照 EasyCode 的 `BudgetPriority`**。
 *
 * EasyCode 原文（`guardian-context/src/enforcement.rs`）：
 *
 *     /// Eviction priority within a profile; older items at the same priority go first.
 *     enum BudgetPriority {
 *         ToolDescription,
 *         Commentary,
 *         Tool,
 *         Image,
 *     }
 *
 * 关键在 `Ord` 是**升序**：枚举越靠前，越先被驱逐。
 * 而"老的先走"只在**同一优先级内**生效——跨优先级先看档位。
 *
 * 〔为什么用枚举而不是数字〕因为数字的语义方向很容易搞反
 * （"大的先驱逐"还是"大的更重要"？）。枚举名本身就是语义。
 */
export const BUDGET_PRIORITY = [
  /** 最先放弃：工具描述（名字 + 参数概要够用时就砍掉详细说明）。 */
  'ToolDescription',
  /** 其次：旁注/背景信息。 */
  'Commentary',
  /** 再次：工具结果正文（保留摘要即可）。 */
  'Tool',
  /** 最后才放弃：图片（一旦被砍，模型就完全看不到）。 */
  'Image',
] as const;

export type BudgetPriority = (typeof BUDGET_PRIORITY)[number];

/** 保留级别。 */
export type Retention =
  | { kind: 'Required' }
  | { kind: 'Historical' }
  /**
   * `priority` 越**靠前**越先被驱逐（与 {@link BUDGET_PRIORITY} 的顺序一致）。
   */
  | { kind: 'Optional'; priority: BudgetPriority };

/**
 * ★ 把钩子追加的上下文转成装配段（A24）。
 *
 * 〔为什么要转成段而不是直接拼字符串〕
 * 钩子的话有**优先级**：上下文超预算时它可能被驱逐，而被驱逐这件事
 * 本身要留在 `evicted` 里（判据 6）。拼字符串会让它变成不可追踪的一部分。
 *
 * 〔为什么用 Optional/Commentary 而不是 Required〕
 * Required 不会被驱逐 —— 如果某条钩子每次都说很多话，Required 会挤爆预算。
 * Commentary 是「旁注」档（第二档被驱逐），合理。
 * 代价是紧张时会被砍；代价已被 `evicted` 记录覆盖。
 *
 * 源码依据：codex:codex-rs/core/src/context/hook_additional_context.rs:1
 */
export function hookContextsToSegments(
  contexts: readonly string[],
  source: string,
  age = 0,
): Segment[] {
  return contexts.map((text, i) => ({
    id: `hook:${source}:${i}`,
    kind: 'hook-context' as const,
    retention: { kind: 'Optional', priority: 'Commentary' } as const,
    text,
    age,
  }));
}

export interface Segment {
  id: string;
  /**
   * 旧字段：片段类别。
   *
   * 〔为什么保留〕既有的调用方与测试都在用（UI 分组、调试可读）。
   * 〔为什么不再用它排序〕见 {@link Segment.order}。
   */
  kind: SegmentKind;
  /**
   * ★ 装配顺序（越小越靠前）。
   *
   * 〔为什么必须有这个字段〕
   * 原来排序用 `KIND_ORDER.indexOf(kind)` —— 那是**枚举耦合**：
   * 加一种片段必须改 `KIND_ORDER`，于是「加一个上下文来源」
   * 变成「改核心模块」。
   *
   * 加了 order 之后，装配器只做数值比较，**不认识任何具体片段**。
   *
   * 〔不给 order 时〕回落到 `KIND_ORDER.indexOf(kind)` —— 向后兼容。
   */
  order?: number;
  retention: Retention;
  text: string;
  /**
   * 这条内容对应的消息 seq。装配时只保留 `seq <= contextWatermark` 的段——
   * 大于截止的还没"被看到"，不该进来。
   */
  seq?: number;
  /**
   * 越大越老。用于 Historical 的"老的先走"，也用于同优先级内的排序。
   * 不给则视为 0（一样老，按原始顺序）。
   */
  age?: number;
}

export interface AssembleInput {
  segments: readonly Segment[];
  /** 模型窗口的 token 数。 */
  windowTokens: number;
  /** 用满窗口的比例，默认 0.6。 */
  budgetRatio?: number;
  /** token 估算函数，默认 `estimateTokens`。 */
  estimate?: (text: string) => number;
  /** 装配开始时拍的可见截止（§5.1）。 */
  contextWatermark: number;
  /**
   * Required 超预算时怎么处理。
   *   'none'（默认）  → 直接 SKIPPED，不硬塞
   *   'truncate'      → 按比例截断 Required，并在段上标记
   */
  requiredOverflow?: 'none' | 'truncate';
}

export interface AssembleResult {
  ok: boolean;
  /** ok=false 时为 `CONTEXT_TOO_SMALL`。 */
  reason: 'CONTEXT_TOO_SMALL' | null;
  /** 保留的段，按组装顺序。 */
  kept: Segment[];
  /** 被驱逐的段，按驱逐顺序（先被砍的在前）。 */
  evicted: Segment[];
  /** 因 watermark 被排除的段。 */
  notVisible: Segment[];
  tokensUsed: number;
  budget: number;
  /** Required 占用的 token（压缩后）。 */
  requiredTokens: number;
  contextWatermark: number;
  /** true 表示 Required 被截断过。 */
  requiredTruncated: boolean;
}

/**
 * 粗估 token：CJK 约 1 token/字，ASCII 约 1 token/4 字符。
 *
 * 这是**估算**，真实值取决于分词器。调用方可以注入更准的函数——
 * 但装配只需要一个单调的度量来决定砍谁，不需要精确值。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x2e80 && code <= 0x9fff) cjk += 1;
    else if (code >= 0xf900 && code <= 0xfaff) cjk += 1;
    else if (code >= 0xff00 && code <= 0xffef) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

function tokensOf(segment: Segment, estimate: (text: string) => number): number {
  return estimate(segment.text);
}

/**
 * 驱逐顺序——**照 EasyCode 的两级规则**：
 *
 *   1. **先看档位**：Optional(ToolDescription) → Optional(Commentary)
 *      → Optional(Tool) → Optional(Image) → Historical → Required
 *   2. **同档位内老的先走**（EasyCode 注释原文：
 *      "older items at the same priority go first"）
 *
 * 〔为什么档位优先于年龄〕一张三小时前的图片仍然比一份刚刚生成的工具描述
 * 更值钱——年龄只是同档位内的次序。把年龄放在前面会让"老但重要"的东西
 * 被先砍掉。
 *
 * Required 用 Infinity：它根本不进入驱逐队列（上面已经分离），
 * 这里只是防御性写法。
 */
function evictionRank(segment: Segment): number {
  switch (segment.retention.kind) {
    case 'Optional':
      // 枚举在 BUDGET_PRIORITY 里的下标就是档位：越小越先驱逐
      return BUDGET_PRIORITY.indexOf(segment.retention.priority);
    case 'Historical':
      return 1_000_000;
    default:
      return Number.POSITIVE_INFINITY;
  }
}

/**
 * 同档位内"老的先走"：年龄越大，序号越靠前（越先被选中驱逐）。
 *
 * 段的 `age` 由装配方给（越大越老）。没给 age 视为最新。
 */
function ageRank(segment: Segment): number {
  return -(segment.age ?? 0);
}

export function assemble(input: AssembleInput): AssembleResult {
  const budgetRatio = input.budgetRatio ?? 0.6;
  const estimate = input.estimate ?? estimateTokens;
  const budget = Math.floor(input.windowTokens * budgetRatio);
  const watermark = input.contextWatermark;

  // ① watermark 过滤：还没被看到的段不进来
  const visible: Segment[] = [];
  const notVisible: Segment[] = [];
  for (const seg of input.segments) {
    if (seg.seq !== undefined && seg.seq > watermark) notVisible.push(seg);
    else visible.push(seg);
  }

  // ② 分离 Required 与可驱逐
  const required = visible.filter((s) => s.retention.kind === 'Required');
  const evictable = visible.filter((s) => s.retention.kind !== 'Required');

  let requiredTokens = required.reduce((n, s) => n + tokensOf(s, estimate), 0);
  let keptRequired = required;
  let requiredTruncated = false;

  // ③ Required 自己就超预算 —— 先压缩，压不动就拒绝
  if (requiredTokens > budget) {
    const mode = input.requiredOverflow ?? 'none';
    if (mode === 'truncate') {
      keptRequired = truncateToFit(required, budget, estimate);
      requiredTokens = keptRequired.reduce((n, s) => n + tokensOf(s, estimate), 0);
      requiredTruncated = true;
      // 截断后仍放不下（每条至少要 1 token），放弃
      if (requiredTokens > budget) {
        return {
          ok: false,
          reason: 'CONTEXT_TOO_SMALL',
          kept: [],
          evicted: [...evictable],
          notVisible,
          tokensUsed: 0,
          budget,
          requiredTokens,
          contextWatermark: watermark,
          requiredTruncated,
        };
      }
    } else {
      return {
        ok: false,
        reason: 'CONTEXT_TOO_SMALL',
        kept: [],
        evicted: [...evictable],
        notVisible,
        tokensUsed: 0,
        budget,
        requiredTokens,
        contextWatermark: watermark,
        requiredTruncated: false,
      };
    }
  }

  // ④ 用剩余预算接纳可驱逐段：优先级高的先进，同级里老的先出局
  const ordered = [...evictable].sort(compareForAdmission);

  const keptEvictable: Segment[] = [];
  const evicted: Segment[] = [];
  let used = requiredTokens;

  for (const seg of ordered) {
    const t = tokensOf(seg, estimate);
    if (used + t <= budget) {
      keptEvictable.push(seg);
      used += t;
    } else {
      evicted.push(seg);
    }
  }

  // 驱逐列表按"先被砍的在前"排：优先级低的先，同级老的先
  evicted.sort(compareForEviction);

  // ⑤ 输出按组装顺序排列
  const kept = [...keptRequired, ...keptEvictable].sort(compareByKindOrder);

  return {
    ok: true,
    reason: null,
    kept,
    evicted,
    notVisible,
    tokensUsed: used,
    budget,
    requiredTokens,
    contextWatermark: watermark,
    requiredTruncated,
  };
}

/**
 * 接纳顺序 = **驱逐顺序的逆序**：最不该被砍的先拿预算。
 *
 * 这样"装不下就砍"等价于"老的/低优先级的先出局"，与设计一致。
 * 早期版本写成"新的先拿"，结果预算耗尽时砍掉的反而是最新的那条——
 * 方向反了，测试抓出来了。
 */
function compareForAdmission(a: Segment, b: Segment): number {
  return -compareForEviction(a, b);
}

/**
 * 驱逐顺序（用于报告"先砍谁"）：
 *   ① Optional 优先级**低**的排前面
 *   ② 其次是 Historical
 *   ③ 同一优先级内，**老的排前面**
 */
function compareForEviction(a: Segment, b: Segment): number {
  const ra = evictionRank(a);
  const rb = evictionRank(b);
  if (ra !== rb) return ra - rb;
  return (b.age ?? 0) - (a.age ?? 0);
}

function compareByKindOrder(a: Segment, b: Segment): number {
  /*
   * ★ A13：排序不再依赖 KIND_ORDER。
   *
   * 〔改动前〕KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
   *   → 加一种片段必须改 KIND_ORDER → 装配器必须认识所有片段类型。
   *
   * 〔改动后〕先用片段自带的 order；没给才回落到旧枚举（向后兼容）。
   *   → 加一种片段只需给它一个 order，**不改 KIND_ORDER，不改本文件**。
   *
   * 这就是「一切皆插拔」在上下文层的落点。
   */
  const ao = a.order ?? KIND_ORDER.indexOf(a.kind);
  const bo = b.order ?? KIND_ORDER.indexOf(b.kind);
  return ao - bo;
}

/** 按比例截断 Required，尽量公平，且每条至少留 1 token。 */
function truncateToFit(
  segments: Segment[],
  budget: number,
  estimate: (text: string) => number,
): Segment[] {
  const total = segments.reduce((n, s) => n + estimate(s.text), 0);
  if (total <= budget) return segments;

  const ratio = budget / total;
  return segments.map((s) => {
    const target = Math.max(1, Math.floor(estimate(s.text) * ratio));
    return { ...s, text: truncateText(s.text, target, estimate) };
  });
}

/** 按 token 目标截断文本，末尾加省略号。 */
function truncateText(text: string, targetTokens: number, estimate: (t: string) => number): string {
  if (estimate(text) <= targetTokens) return text;
  const chars = [...text];
  let out = '';
  for (const ch of chars) {
    const next = out + ch;
    if (estimate(next) > targetTokens - 1) break;
    out = next;
  }
  return `${out}…`;
}

/**
 * 诊断用：把装配结果渲染成可读摘要，供人下钻时看"为什么它没看到那段"。
 */
export function explainAssembly(result: AssembleResult): string {
  const lines = [
    `预算 ${result.budget} token（Required ${result.requiredTokens}，实用 ${result.tokensUsed}）`,
    `保留 ${result.kept.length} 段：${result.kept.map((s) => s.id).join(', ') || '（无）'}`,
    `驱逐 ${result.evicted.length} 段：${result.evicted.map((s) => s.id).join(', ') || '（无）'}`,
    `不可见 ${result.notVisible.length} 段（seq > ${result.contextWatermark}）：${
      result.notVisible.map((s) => s.id).join(', ') || '（无）'
    }`,
  ];
  if (!result.ok) lines.push(`结论：拒绝装配（${result.reason ?? '未知'}）`);
  if (result.requiredTruncated) lines.push('注意：Required 被截断');
  return lines.join('\n');
}
