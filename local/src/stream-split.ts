/**
 * 流式分块（R7）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §9.2`
 * ══════════════════════════════════════════════════
 *
 * 把流式文本切成「已完成的块」与「正在增长的尾块」：
 *
 *   已完成块（遇到完整段落 / 代码块闭合）→ 解析一次，缓存结果，不再重算
 *   尾块                                  → 每次增量只重解析尾块
 *
 * 判定"完成"的依据：出现**空行**（段落边界）或 ``` 闭合。
 *
 * **效果**：解析量从 O(n²) 降到 O(n × 尾块长度)。
 *
 * 边界：
 *   · 尾块超过 TAIL_MAX = 4KB 仍未见边界 → **强制截断为完成块**
 *   · 代码块未闭合时尾块可能很长 —— 代码块内**不做 markdown 解析**，只累积
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么这个模块值得独立 + 严格测试
 * ══════════════════════════════════════════════════
 *
 * 流式是**唯一会每帧触发解析的地方**。分块判错有两种后果：
 *
 *   ① 边界判早了 → 一段本该连续的 markdown 被切成两块，
 *      渲染出来会多出 / 少掉结构（例如 `**粗` 和 `体**` 分开解析，粗体失效）
 *   ② 边界判不出来 → 永远只解析尾块，退化成全量重解析（性能问题）
 *
 * 而且这两类错误**都不会报错**，只会表现为"格式偶尔怪"或"卡顿"。
 */

/** 尾块上限（§9.2）。超过就强制截断为完成块。 */
export const TAIL_MAX = 4 * 1024;

export interface StreamSplit {
  /** 已完成的块（内容稳定，可以缓存解析结果）。 */
  completed: string;
  /** 正在增长的尾块（每次增量要重解析）。 */
  tail: string;
  /**
   * 尾块是否因为超过 `TAIL_MAX` 被强制截断。
   * true 表示这次把 tail 的一部分搬进了 completed。
   */
  forced: boolean;
}

/**
 * 判断一段文本是不是「已闭合」的稳定前缀。
 *
 * 返回可以安全冻结的前缀长度。
 *
 * ── 判定规则 ──────────────────────────────────────
 *
 * ① **未闭合的围栏代码块内的内容不冻结**：
 *    开 ``` 之后的文本全部算尾块，直到闭合。
 *    理由：代码块内的 `\n\n` 不是段落边界（§9.2 明确说"代码块内不做 markdown 解析"）。
 *
 * ② **段落边界**：连续两个换行（含空行）。
 *    冻结到这个边界之前。
 *
 * ③ **强制截断**：尾块超过 `TAIL_MAX` 时，从末尾回退到最近的换行处冻结，
 *    避免把一个行内标记切成两半。
 */
export function splitStream(text: string): StreamSplit {
  if (text === '') return { completed: '', tail: '', forced: false };

  /*
   * ① 先看有没有未闭合的围栏代码块。
   * 数 ``` 的出现次数：奇数 = 有一个未闭合。
   * 〔为什么不精确配对 ``` 与 ~~~〕因为它们不能混用闭合，
   * 而"奇偶判断"对单种围栏已经足够；混用时按保守处理（当成未闭合）。
   */
  const fenceCount = countFences(text);
  if (fenceCount % 2 === 1) {
    // 有未闭合代码块：代码块开始之前的稳定前缀可以冻结
    const openAt = lastFenceStart(text);
    if (openAt > 0) {
      return { completed: text.slice(0, openAt), tail: text.slice(openAt), forced: false };
    }
    // 整个文本都在未闭合代码块里 → 全部是尾块
    return forceIfTooLong('', text);
  }

  /*
   * ② 找最后一个段落边界（空行）。
   * 边界定义：`\n` 后跟可选空白再跟 `\n`。
   * 冻结到边界**之后**（边界属于已完成部分）。
   */
  const boundary = lastParagraphBoundary(text);
  if (boundary === -1) {
    // 还没有段落边界：整段都是尾块
    return forceIfTooLong('', text);
  }
  return { completed: text.slice(0, boundary), tail: text.slice(boundary), forced: false };
}

/**
 * 尾块超限时强制冻结一部分。
 *
 * 〔为什么从末尾回退到换行〕如果在任意位置切，会把 `**粗` / `体**`
 * 这种行内标记切成两半，两边都解析不出粗体 —— 表现为"格式偶尔失效"。
 * 回退到换行能保证切点落在行边界上。
 */
function forceIfTooLong(completed: string, tail: string): StreamSplit {
  if (tail.length <= TAIL_MAX) {
    return { completed, tail, forced: false };
  }
  // 从 TAIL_MAX 处向前找最近的换行
  const from = TAIL_MAX;
  const nl = tail.lastIndexOf('\n', from);
  if (nl <= 0) {
    // 一整行就超过 4KB：只能在 TAIL_MAX 处硬切（罕见，且行内标记本来也超长了）
    return {
      completed: completed + tail.slice(0, TAIL_MAX),
      tail: tail.slice(TAIL_MAX),
      forced: true,
    };
  }
  return {
    completed: completed + tail.slice(0, nl + 1),
    tail: tail.slice(nl + 1),
    forced: true,
  };
}

/** 数围栏代码块的开启标记个数（``` 或 ~~~）。 */
function countFences(text: string): number {
  const matches = text.match(/^ {0,3}(?:`{3,}|~{3,})/gm);
  return matches === null ? 0 : matches.length;
}

/** 最后一个围栏开启的位置（行首索引）。 */
function lastFenceStart(text: string): number {
  const re = /^ {0,3}(?:`{3,}|~{3,})/gm;
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    last = m.index;
  }
  return last;
}

/**
 * 最后一个段落边界（空行）的结束位置。
 *
 * 返回 `-1` 表示还没有空行。
 */
function lastParagraphBoundary(text: string): number {
  /*
   * 匹配：换行 + 只含空白的行 + 换行。
   * 冻结位置取**第二个换行之后**（即空行的末尾）。
   */
  const re = /\n[ \t]*\n/g;
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    last = m.index + m[0].length;
  }
  return last;
}

/**
 * 累积式分块器。
 *
 * 〔为什么要有状态〕流式是**逐块到达**的（`liveContent` 每次被替换成更长的串），
 * 但每次只应重新解析尾块。所以需要一个对象记住"上次冻结到哪"。
 *
 * 〔为什么用"前缀比对"而不是"只追加"〕因为 `liveContent` 可能被整体替换
 * （例如上游做了修正）。用前缀比对可以在发现不是延续时**整体重置**。
 */
export class StreamSplitter {
  /** 上一次的完整文本。 */
  private previous = '';
  /** 已冻结的前缀长度。 */
  private frozenLen = 0;
  /** 已冻结前缀的解析结果缓存（由调用方填充，这里只记录长度）。 */
  completedLength = 0;

  /**
   * 喂入新的完整文本，返回本次的切分与「已完成部分是否变化」。
   */
  update(full: string): { split: StreamSplit; completedChanged: boolean } {
    // 不是上次的延续 → 整体重置（上游修正了内容）
    if (!full.startsWith(this.previous)) {
      this.previous = full;
      this.frozenLen = 0;
      const split = splitStream(full);
      this.frozenLen = split.completed.length;
      this.completedLength = split.completed.length;
      return { split, completedChanged: true };
    }

    this.previous = full;
    const split = splitStream(full);
    const changed = split.completed.length !== this.frozenLen;
    this.frozenLen = split.completed.length;
    this.completedLength = split.completed.length;
    return { split, completedChanged: changed };
  }

  /** 重置（新一轮发言开始时调用）。 */
  reset(): void {
    this.previous = '';
    this.frozenLen = 0;
    this.completedLength = 0;
  }
}
