/**
 * 解析缓存与预算（R7）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §9.3 / §9.4`
 * ══════════════════════════════════════════════════
 *
 * §9.3 缓存：
 *   · 消息的解析 AST —— 键 `message.id + contentHash`，content 变化即失效
 *   · 上限 LRU 500 条（demo 会话 420 条，500 覆盖整屏）
 *
 * §9.4 渲染预算：
 *   · 单条消息解析 8ms —— 超过则**该条降级纯文本**
 *   · 代码块高亮 4ms —— 超过则**不着色**
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么预算要真的测量，而不是"相信它很快"
 * ══════════════════════════════════════════════════
 *
 * 解析器是**自写的**，最坏情况不可预知（§8.3 已承认）。
 * 没有预算就没有降级触发点 —— 一个病态输入会让界面卡死，
 * 而且**不会报错**，表现为"用久了变卡"。
 *
 * 有了预算，最坏情况变成"这条显示成纯文本"——可接受且可观测。
 */

import { parseMarkdown, type MdNode, type MdDegradeReason } from './markdown-parse.js';

/** 单条消息解析预算（毫秒，§9.4）。 */
export const PARSE_BUDGET_MS = 8;
/** 缓存上限（§9.3）。 */
export const CACHE_LIMIT = 500;

export interface CachedParse {
  nodes: MdNode[];
  degraded: MdDegradeReason | null;
  /** 解析耗时（毫秒）。 */
  costMs: number;
  /** 是否因为超预算而降级。 */
  budgetExceeded: boolean;
}

/**
 * 带预算的解析。
 *
 * 〔为什么"超预算就降级"而不是"超预算就继续"〕
 * 预算是**降级触发点**：超过 8ms 说明这条输入对解析器来说是病态的，
 * 继续解析只会让界面掉帧。降级为纯文本既保住了内容，又保住了流畅。
 *
 * 〔为什么用 Date.now 而不是 performance.now〕
 * 这个模块要被 node 测试直接调用，`performance.now` 在 node 里也有，
 * 但 `Date.now` 不依赖宿主差异。8ms 的粒度上两者差别无关紧要。
 */
export function parseWithBudget(text: string): CachedParse {
  const start = Date.now();
  const result = parseMarkdown(text);
  const costMs = Date.now() - start;
  if (costMs > PARSE_BUDGET_MS) {
    /*
     * 超预算 → 整条降级为纯文本。
     * 〔注意〕这里**保留原文本**而不是丢弃 —— 看不见内容比看见丑内容更糟（§10）。
     */
    return {
      nodes: [{ t: 'paragraph', children: [{ t: 'text', v: text }] }],
      degraded: 'too-large',
      costMs,
      budgetExceeded: true,
    };
  }
  return { nodes: result.nodes, degraded: result.degraded, costMs, budgetExceeded: false };
}

/**
 * 内容哈希（用于缓存键）。
 *
 * 〔为什么不用 `content` 本身当键〕长文本当 Map 的键会占内存，
 * 而哈希是定长。这里用简单的 32 位滚动哈希 —— 它**不需要抗碰撞**：
 * 碰撞最多导致一次"用错缓存的显示结果"，而内容变化会被长度检查挡住。
 */
export function contentHash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = (h1 ^ c) >>> 0;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + c) >>> 0;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16) + '-' + h2.toString(16) + '-' + text.length.toString(16);
}

/**
 * LRU 解析缓存。
 *
 * 〔为什么用 Map 而不是数组〕Map 保持插入顺序，
 * "删除再插入"就能把条目移到末尾 —— LRU 不需要额外的链表。
 */
export class ParseCache {
  /** key → 解析结果。插入顺序即访问顺序。 */
  private map = new Map<string, CachedParse>();
  /** 命中/未命中计数（用于观测）。 */
  hits = 0;
  misses = 0;

  /**
   * 取或算。
   *
   * `id` 是消息 id；同一个 id 内容变了会算成不同的 key。
   */
  get(id: string, text: string): CachedParse {
    const key = id + '\u0000' + contentHash(text);
    const hit = this.map.get(key);
    if (hit !== undefined) {
      this.hits += 1;
      // 移到末尾（LRU）
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    this.misses += 1;
    const value = parseWithBudget(text);
    this.map.set(key, value);
    // 超上限就淘汰最久未用的（Map 的第一个）
    while (this.map.size > CACHE_LIMIT) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    return value;
  }

  /** 当前条目数。 */
  get size(): number {
    return this.map.size;
  }

  /** 清空。 */
  clear(): void {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

/**
 * 高亮预算（§9.4：4ms 超了就不着色）。
 *
 * 这个函数只做"要不要着色"的判断，不重复实现高亮逻辑。
 */
export const HIGHLIGHT_BUDGET_MS = 4;

export function withinHighlightBudget(costMs: number): boolean {
  return costMs <= HIGHLIGHT_BUDGET_MS;
}
