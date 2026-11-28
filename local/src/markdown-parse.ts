/**
 * Markdown 解析器（R0 + R1）。
 *
 * ══════════════════════════════════════════════════
 * 设计依据
 * ══════════════════════════════════════════════════
 *
 * `docs/render-design.md`：
 *   · §5.1 元素表 —— 本文件只实现表里标 ✅ 的部分
 *   · §7.3 渲染方式 —— **产出 AST，不产出 HTML 字符串**
 *   · §11.2 节点契约 —— 渲染层只认节点
 *   · §11.3 未知节点兜底 —— 丢样式留文字
 *   · §12 验收标准 1、2、5、10
 *
 * ══════════════════════════════════════════════════
 * 为什么产出 AST 而不是 HTML
 * ══════════════════════════════════════════════════
 *
 * 产出 HTML 意味着每个元素都要自己写转义，**漏一处就 XSS**。
 * 产出 AST 后，渲染层用 Vue 的文本插值（`{{ }}` 默认转义），
 * **结构上不存在"忘了转义"这种错误**。
 *
 * 这个文件里**不出现任何 HTML 标签或实体**——它只产出数据。
 *
 * ══════════════════════════════════════════════════
 * 我只实现 §5.1 表里的元素
 * ══════════════════════════════════════════════════
 *
 * 表外的语法（数学公式、图表、脚注、表情短码）**不猜**——
 * 按原文当文本输出。设计里写的是「宁可不支持，不可猜错」。
 *
 * 已知不支持（按 CommonMark 规则应当支持，但本项目刻意不做）：
 *   · 嵌套列表的深度缩进规则（只支持一层缩进判断）
 *   · 松散列表与紧凑列表的区分（统一按紧凑渲染）
 *   · 引用块内的列表（引用块内按段落处理）
 *   · Setext 标题（`===` 下划线）—— 用 `---` 会被当成分隔线，这是有意的
 */

/** 节点契约（§11.2）。渲染层只认这些形状。 */
export type MdNode =
  | { t: 'text'; v: string }
  | { t: 'paragraph'; children: MdNode[] }
  | { t: 'heading'; level: number; children: MdNode[] }
  | { t: 'strong'; children: MdNode[] }
  | { t: 'emphasis'; children: MdNode[] }
  | { t: 'strike'; children: MdNode[] }
  | { t: 'inlineCode'; v: string }
  | { t: 'codeBlock'; lang: string; v: string }
  | { t: 'link'; href: string; children: MdNode[] }
  /**
   * 表格（R3，GFM）。
   *
   * 〔为什么要有专门的节点〕§6.7 要求：对齐（`:--` / `--:` / `:-:`）、
   * 横向滚动不折行、单元格内支持行内代码与链接。
   * 用 `paragraph` + 文本硬凑做不到对齐，也做不到"单元格内容是行内节点"。
   */
  | {
      t: 'table';
      /** 每列对齐方式；`null` 表示默认（左）。 */
      align: Array<'left' | 'center' | 'right' | null>;
      /** 表头单元格（每个单元格是行内节点数组）。 */
      head: MdNode[][];
      /** 数据行。 */
      rows: MdNode[][][];
    }
  /**
   * 内部引用 `docs/README.md:36`（R3）。
   *
   * 〔为什么要专门节点，而不是渲染层用正则匹配纯文本〕
   * 渲染层匹配文本会把**代码里的路径**也变成可点链接——
   * 而代码块是 `codeBlock` 节点，行内代码是 `inlineCode` 节点，
   * 它们的文本根本不经过行内解析。**在解析层识别就不会误伤代码。**
   *
   * 〔为什么要求带扩展名〕避免把时间 `12:36` 误判成引用（§6.6）。
   */
  | { t: 'internalRef'; path: string; line: number; raw: string }
  /**
   * 图片。**R6 才渲染成 `<img>`**；R1 阶段渲染层只显示 alt 文本。
   *
   * 〔为什么要一个专门的节点，而不是复用 emphasis〕
   * 第一版我用 `emphasis` 包 alt 文本——那是错的：
   *   ① **语义错误**：图片不是斜体
   *   ② **信息丢失**：渲染层分不清"这是图片 alt"与"这是真的斜体"，
   *      R6 要做占位卡时就没法把两者分开
   * 所以单独一个节点，`href` 保留原地址（渲染层按 §6.3 决定要不要加载）。
   */
  | { t: 'image'; href: string; alt: string }
  | { t: 'list'; ordered: boolean; start: number; items: MdNode[][] }
  | { t: 'blockquote'; children: MdNode[] }
  | { t: 'hr' }
  | { t: 'break' };

/** 解析失败时的降级原因（§10）。 */
export type MdDegradeReason = 'too-large' | 'parse-error' | 'nested-too-deep';

export interface MdParseResult {
  nodes: MdNode[];
  /**
   * 非 null 表示降级为纯文本（§10 三级降级）。
   * 此时 `nodes` 是一个只含 text 的段落。
   */
  degraded: MdDegradeReason | null;
}

/**
 * 输入体积上限（§7.4）。
 *
 * 超过就**不解析**，直接按纯文本输出——因为自写解析器的最坏情况不可预知，
 * 有一个硬上限才能保证不会卡死界面。
 */
export const MAX_INPUT_BYTES = 256 * 1024;

/**
 * 嵌套深度上限（§7.4）。
 *
 * 超过后停止递归，剩余按文本输出——防止恶意构造的深层嵌套撑爆调用栈。
 */
export const MAX_DEPTH = 20;

// ══════════════════════════════════════════════════
// 入口
// ══════════════════════════════════════════════════

/**
 * 把 markdown 文本解析成节点数组。
 *
 * **永不抛错**：任何异常都降级为纯文本（§10）。
 * 这是关键——渲染层不应该处理异常，它只处理节点。
 */
export function parseMarkdown(input: string): MdParseResult {
  // 空输入：不渲染任何东西（§13「空消息 / 只有空白」）
  if (input.trim() === '') return { nodes: [], degraded: null };

  // 体积上限
  if (input.length > MAX_INPUT_BYTES) {
    return { nodes: [plainParagraph(input)], degraded: 'too-large' };
  }

  try {
    const lines = input.replace(/\r\n?/g, '\n').split('\n');
    const nodes = parseBlocks(lines);
    return { nodes, degraded: null };
  } catch {
    // 解析器自身出错 → 整条降级（§10）
    return { nodes: [plainParagraph(input)], degraded: 'parse-error' };
  }
}

/** 降级用的唯一节点：一个段落，里面是原文。 */
function plainParagraph(text: string): MdNode {
  return { t: 'paragraph', children: [{ t: 'text', v: text }] };
}

// ══════════════════════════════════════════════════
// 块级解析
// ══════════════════════════════════════════════════

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)\s*$/;
const ATX_RE = /^ {0,3}(#{1,6})(?:\s+(.*))?$/;
const HR_RE = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;
const UL_RE = /^ {0,3}[-*+]\s+(.*)$/;
const OL_RE = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
const BQ_RE = /^ {0,3}>\s?(.*)$/;

function parseBlocks(lines: string[], depth = 0): MdNode[] {
  if (depth > MAX_DEPTH) {
    const rest = lines.join('\n').trim();
    return rest === '' ? [] : [plainParagraph(rest)];
  }

  const out: MdNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';

    // 空行：跳过
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // 围栏代码块（```` ``` ```` 或 `~~~`）
    // 〔为什么先判它〕否则 ``` 里的 # 会被当成标题
    const fence = FENCE_RE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? '```';
      const lang = (fence[2] ?? '').trim();
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const l = lines[i] ?? '';
        // 闭合：同样的字符，长度不短于开启
        const close = new RegExp('^ {0,3}' + escapeRe(marker[0] ?? '`') + '{' + marker.length + ',}\\s*$');
        if (close.test(l)) {
          i += 1;
          break;
        }
        body.push(l);
        i += 1;
      }
      // 未闭合：一直吃到结尾（§13「未闭合代码块」）
      out.push({ t: 'codeBlock', lang, v: body.join('\n') });
      continue;
    }

    // 分隔线（`---` 必须在列表之前判，否则 `---` 会被当成空列表项）
    if (HR_RE.test(line)) {
      out.push({ t: 'hr' });
      i += 1;
      continue;
    }

    // ATX 标题
    const atx = ATX_RE.exec(line);
    if (atx !== null) {
      const level = (atx[1] ?? '#').length;
      const text = (atx[2] ?? '').trim();
      // 去掉结尾的 # 串（CommonMark：`## foo ##`）
      const cleaned = text.replace(/\s+#+\s*$/, '');
      out.push({ t: 'heading', level, children: parseInline(cleaned, depth) });
      i += 1;
      continue;
    }

    // 引用块：把连续的 > 行收起来，递归解析
    if (BQ_RE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const l = lines[i] ?? '';
        const m = BQ_RE.exec(l);
        if (m === null) break;
        inner.push(m[1] ?? '');
        i += 1;
      }
      out.push({ t: 'blockquote', children: parseBlocks(inner, depth + 1) });
      continue;
    }

    // 表格（GFM）
    /*
     * 〔为什么必须在段落之前判断〕`|a|b|` 本身是一个合法段落。
     * 如果先走段落分支，表格永远轮不到 —— 而且段落会继续吞掉后续行，
     * 把整个表格变成一大段文本。
     *
     * 〔判定条件〕当前行含 `|`，且**下一行是分隔行**（`|---|:--:|`）。
     * 只认两行结构，避免把"含竖线的普通文本"误判成表格。
     */
    const table = tryParseTable(lines, i, depth);
    if (table !== null) {
      out.push(table.node);
      i = table.next;
      continue;
    }

    // 列表（有序 / 无序）
    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul !== null || ol !== null) {
      const ordered = ol !== null;
      const start = ordered ? Number(ol?.[1] ?? '1') : 1;
      const items: MdNode[][] = [];
      while (i < lines.length) {
        const l = lines[i] ?? '';
        const m = ordered ? OL_RE.exec(l) : UL_RE.exec(l);
        if (m === null) break;
        const content = m[2] !== undefined && ordered ? m[2] : (m[1] ?? '');
        let itemText = content;
        i += 1;
        // 续行：缩进 ≥2 且不是新列表项/空行 → 接到上一项
        while (i < lines.length) {
          const next = lines[i] ?? '';
          if (next.trim() === '') break;
          if (/^ {0,3}(?:[-*+]|\d{1,9}[.)])\s+/.test(next)) break;
          if (!/^\s{2,}/.test(next)) break;
          itemText += '\n' + next.trim();
          i += 1;
        }
        items.push(parseInline(itemText, depth + 1));
      }
      out.push({ t: 'list', ordered, start, items });
      continue;
    }

    // 段落：吃到下一个块级起始或空行
    const para: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? '';
      if (l.trim() === '') break;
      if (FENCE_RE.test(l) || ATX_RE.test(l) || HR_RE.test(l) || BQ_RE.test(l)) break;
      if (UL_RE.test(l) || OL_RE.test(l)) break;
      para.push(l);
      i += 1;
    }
    if (para.length > 0) {
      out.push({ t: 'paragraph', children: parseInline(para.join('\n'), depth) });
    } else {
      // 兜底：认不出就按文本推进一行，避免死循环
      out.push(plainParagraph(line));
      i += 1;
    }
  }

  return out;
}

// ══════════════════════════════════════════════════
// 表格（R3）
// ══════════════════════════════════════════════════

/** 分隔行：`|---|:--:|--:|` 这类。 */
const TABLE_DELIM_RE = /^ {0,3}\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/**
 * 按 `|` 切单元格。
 *
 * 〔为什么不直接 `split('|')`〕因为单元格里可能有 `\|` 转义，
 * 也可能有行内代码里的 `|`（例如 `` `a|b` ``）。
 * 这里做**一层感知代码跨度的切分**：反引号内的 `|` 不切。
 */
function splitCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let buf = '';
  let inCode = 0;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      buf += '|';
      i += 1;
      continue;
    }
    if (ch === '`') {
      inCode = inCode === 0 ? 1 : 0;
      buf += ch;
      continue;
    }
    if (ch === '|' && inCode === 0) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

/** 从分隔行解析每一列的对齐方式（§6.7）。 */
function parseAlignment(delimLine: string): Array<'left' | 'center' | 'right' | null> {
  return splitCells(delimLine).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return null;
  });
}

/**
 * 尝试解析从 `start` 开始的表格。
 *
 * 返回 `null` 表示这里不是表格（调用方继续按其它块处理）。
 */
function tryParseTable(
  lines: string[],
  start: number,
  depth: number,
): { node: MdNode; next: number } | null {
  const headLine = lines[start] ?? '';
  const delimLine = lines[start + 1] ?? '';
  if (!headLine.includes('|')) return null;
  if (!TABLE_DELIM_RE.test(delimLine)) return null;
  // 分隔行必须含 `-`，否则 `|a|` + `|b|` 会被误判
  if (!/-/.test(delimLine)) return null;

  const headCells = splitCells(headLine);
  const align = parseAlignment(delimLine);
  // 列数以表头为准；分隔行的列数不作为依据（有人只写一个 `---`）
  if (headCells.length === 0) return null;

  const rows: MdNode[][][] = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '' || !line.includes('|')) break;
    // 遇到下一个块级起始就停
    if (FENCE_RE.test(line) || ATX_RE.test(line) || BQ_RE.test(line)) break;
    const cells = splitCells(line);
    // 行数不足时补空单元格，保证每行列数一致（否则渲染会错位）
    const normalized = Array.from({ length: headCells.length }, (_, ci) => cells[ci] ?? '');
    rows.push(normalized.map((cell) => parseInline(cell, depth + 1)));
    i += 1;
  }

  return {
    node: {
      t: 'table',
      align: Array.from({ length: headCells.length }, (_, ci) => align[ci] ?? null),
      head: headCells.map((cell) => parseInline(cell, depth + 1)),
      rows,
    },
    next: i,
  };
}

// ══════════════════════════════════════════════════
// 行内解析
// ══════════════════════════════════════════════════

/**
 * 行内解析。
 *
 * 顺序很重要（照着 CommonMark 的优先级）：
 *   ① 代码跨度（`` ` ``）—— **内部的符号不解析**，所以贴代码是安全的
 *   ② 转义字符（`\*`）
 *   ③ 图片 / 链接
 *   ④ 强调（`**` `*` `~~`）
 *   ⑤ 换行
 *   ⑥ 其余按文本
 */
function parseInline(text: string, depth: number): MdNode[] {
  const out: MdNode[] = [];
  if (text === '') return out;
  if (depth > MAX_DEPTH) {
    out.push({ t: 'text', v: text });
    return out;
  }

  let i = 0;
  let buf = '';

  const flush = (): void => {
    if (buf !== '') {
      out.push({ t: 'text', v: buf });
      buf = '';
    }
  };

  while (i < text.length) {
    const ch = text[i] as string;

    // ① 代码跨度：连续反引号，找等长的闭合
    if (ch === '`') {
      let run = 0;
      while (text[i + run] === '`') run += 1;
      const ticks = '`'.repeat(run);
      const closeAt = text.indexOf(ticks, i + run);
      if (closeAt !== -1) {
        const inner = text.slice(i + run, closeAt);
        flush();
        out.push({ t: 'inlineCode', v: normalizeCodeSpan(inner) });
        i = closeAt + run;
        continue;
      }
      // 未闭合：反引号原样保留（§13）
      buf += ticks;
      i += run;
      continue;
    }

    // ② 转义
    if (ch === '\\' && i + 1 < text.length) {
      const nextCh = text[i + 1] as string;
      if (/[\\`*_{}[\]()#+\-.!>~|]/.test(nextCh)) {
        buf += nextCh;
        i += 2;
        continue;
      }
    }

    // ③ 图片：`![alt](src)` —— 产出 `image` 节点，**R1 不渲染成 <img>**
    // 〔为什么保留 href〕R6 要用它判断"是本会话附件 / 站内 / 外部"，
    // 决定是自动加载还是出占位卡（§6.3）。**是否加载由渲染层决定，解析层不管。**
    if (ch === '!' && text[i + 1] === '[') {
      const link = matchLink(text, i + 1);
      if (link !== null) {
        flush();
        out.push({ t: 'image', href: link.href, alt: plainText(link.label) });
        i = link.end;
        continue;
      }
    }

    // ③ 链接：`[text](url)`
    if (ch === '[') {
      const link = matchLink(text, i);
      if (link !== null) {
        flush();
        out.push({
          t: 'link',
          // 原样保留 href；**白名单在渲染层**（§7.2），解析层不判断安全性
          href: link.href,
          children: parseInline(link.label, depth + 1),
        });
        i = link.end;
        continue;
      }
    }

    // ③ 自动链接 `<https://…>`
    if (ch === '<') {
      const auto = /^<([a-zA-Z][a-zA-Z0-9+.-]*:[^<>\s]+)>/.exec(text.slice(i));
      if (auto !== null) {
        flush();
        out.push({ t: 'link', href: auto[1] ?? '', children: [{ t: 'text', v: auto[1] ?? '' }] });
        i += (auto[0] ?? '').length;
        continue;
      }
    }

    // ④ 强调：`~~` `**` `*`
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2);
      if (end !== -1 && end > i + 2) {
        flush();
        out.push({ t: 'strike', children: parseInline(text.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    if (ch === '*') {
      // 先试 `**`（粗体），再试 `*`（斜体）
      const strong = matchDelimited(text, i, '**');
      if (strong !== null) {
        flush();
        out.push({ t: 'strong', children: parseInline(strong.inner, depth + 1) });
        i = strong.end;
        continue;
      }
      const em = matchDelimited(text, i, '*');
      if (em !== null) {
        flush();
        out.push({ t: 'emphasis', children: parseInline(em.inner, depth + 1) });
        i = em.end;
        continue;
      }
    }

    if (ch === '_') {
      /*
       * 下划线强调的 CommonMark 规则：不能把 `a_b_c` 当成斜体。
       *
       * 判据：开符左侧必须不是字母数字，闭符右侧必须不是字母数字。
       * 这样 `snake_case_name` 保持原样，而 `_斜体_` 正常。
       */
      const prev = i === 0 ? '' : (text[i - 1] as string);
      if (!/[A-Za-z0-9]/.test(prev)) {
        const strong = matchDelimited(text, i, '__', true);
        if (strong !== null) {
          flush();
          out.push({ t: 'strong', children: parseInline(strong.inner, depth + 1) });
          i = strong.end;
          continue;
        }
        const em = matchDelimited(text, i, '_', true);
        if (em !== null) {
          flush();
          out.push({ t: 'emphasis', children: parseInline(em.inner, depth + 1) });
          i = em.end;
          continue;
        }
      }
    }

    // ④.5 内部引用 `docs/README.md:36`（R3）
    /*
     * 〔为什么在这里、而不是渲染层用正则扫纯文本〕
     * 渲染层扫文本会把**代码里的路径**也变成可点链接。
     * 而代码块是 `codeBlock` 节点、行内代码是 `inlineCode` 节点，
     * 它们的文本根本不经过行内解析 —— **在解析层识别就不会误伤代码**。
     *
     * 〔为什么要求带扩展名〕避免把时间 `12:36`、比分 `3:1` 误判成引用（§6.6）。
     * 扩展名白名单见 INTERNAL_REF_RE。
     */
    if (ch === '/' || /[A-Za-z0-9_.-]/.test(ch)) {
      const ref = matchInternalRef(text, i, buf);
      if (ref !== null) {
        flush();
        out.push(ref.node);
        i = ref.end;
        continue;
      }
    }

    // ⑤ 换行
    if (ch === '\n') {
      // 行尾两个空格 = 硬换行
      const hard = buf.endsWith('  ');
      if (hard) buf = buf.slice(0, -2);
      flush();
      out.push({ t: 'break' });
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  flush();
  return out;
}

/**
 * 内部引用允许的文件扩展名。
 *
 * 〔为什么用白名单，而不是「任意 xxx:数字」〕§6.6 要求避免把 `12:36` 这类
 * 时间、`3:1` 这类比分误判成引用。只有「看起来像源文件或文档」的路径才算。
 */
const INTERNAL_REF_EXT = [
  'md', 'ts', 'tsx', 'js', 'jsx', 'vue', 'rs', 'go',
  'java', 'py', 'json', 'yaml', 'yml', 'css', 'html', 'sql', 'sh',
];

const INTERNAL_REF_RE = new RegExp(
  '([A-Za-z0-9_./-]+\\.(' + INTERNAL_REF_EXT.join('|') + ')):([0-9]{1,6})(?![0-9])',
);

/**
 * 尝试从 `start` 匹配一个内部引用。
 *
 * 〔为什么要检查前一个字符〕如果起点前面也是路径字符，说明我们正处在
 * 一个更长单词的中间（例如 `xdocs/a.md:1` 里的 `docs/a.md:1`），
 * 从中间开始匹配会切出一个**错的路径**——点击后找不到文件。
 * 所以要求「起点前面不是路径字符」。
 */
function matchInternalRef(
  text: string,
  start: number,
  buf: string,
): { node: MdNode; end: number } | null {
  const prev = start === 0 ? '' : (text[start - 1] ?? '');
  if (/[A-Za-z0-9_./-]/.test(prev)) return null;
  if (buf !== '' && /[A-Za-z0-9_./-]/.test(buf[buf.length - 1] ?? '')) return null;

  const m = INTERNAL_REF_RE.exec(text.slice(start));
  if (m === null) return null;
  const raw = m[0];
  const path = m[1] ?? '';
  const line = Number(m[3] ?? '0');
  if (path === '' || line <= 0) return null;
  return { node: { t: 'internalRef', path, line, raw }, end: start + raw.length };
}

/** 去掉代码跨度首尾各一个空格（CommonMark 规则），并折叠内部换行为空格。 */
function normalizeCodeSpan(s: string): string {
  let v = s.replace(/\n/g, ' ');
  if (v.length >= 2 && v.startsWith(' ') && v.endsWith(' ') && v.trim() !== '') {
    v = v.slice(1, -1);
  }
  return v;
}

/** 匹配 `[label](href)`，从 `start` 指向 `[`。 */
function matchLink(
  text: string,
  start: number,
): { label: string; href: string; end: number } | null {
  // 找配对的 `]`（支持一层嵌套括号）
  let depth = 0;
  let labelEnd = -1;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (c === '[') depth += 1;
    else if (c === ']') {
      depth -= 1;
      if (depth === 0) {
        labelEnd = i;
        break;
      }
    }
  }
  if (labelEnd === -1) return null;
  if (text[labelEnd + 1] !== '(') return null;

  // 找配对的 `)`
  let paren = 0;
  let hrefEnd = -1;
  for (let i = labelEnd + 1; i < text.length; i += 1) {
    const c = text[i];
    if (c === '(') paren += 1;
    else if (c === ')') {
      paren -= 1;
      if (paren === 0) {
        hrefEnd = i;
        break;
      }
    }
  }
  if (hrefEnd === -1) return null;

  const label = text.slice(start + 1, labelEnd);
  let href = text.slice(labelEnd + 2, hrefEnd).trim();
  // 去掉可选的 title：`[a](url "title")`
  const titleMatch = /^(\S+)\s+["'(].*$/.exec(href);
  if (titleMatch !== null) href = titleMatch[1] ?? href;

  return { label, href, end: hrefEnd + 1 };
}

/**
 * 匹配成对的定界符（`*` / `**` / `_` / `__`）。
 *
 * `requireFlanking` 为 true 时，闭符右侧不能是字母数字（下划线规则）。
 */
function matchDelimited(
  text: string,
  start: number,
  delim: string,
  requireFlanking = false,
): { inner: string; end: number } | null {
  const afterOpen = start + delim.length;
  if (afterOpen >= text.length) return null;
  // 开符后面不能是空白（否则 `* 不是斜体`）
  if (/\s/.test(text[afterOpen] as string)) return null;

  let searchFrom = afterOpen;
  while (true) {
    const closeAt = text.indexOf(delim, searchFrom);
    if (closeAt === -1) return null;
    // 闭符前不能是空白
    if (/\s/.test(text[closeAt - 1] as string)) {
      searchFrom = closeAt + delim.length;
      continue;
    }
    if (requireFlanking) {
      const after = text[closeAt + delim.length] ?? '';
      if (/[A-Za-z0-9]/.test(after)) {
        searchFrom = closeAt + delim.length;
        continue;
      }
    }
    const inner = text.slice(afterOpen, closeAt);
    if (inner === '') return null;
    return { inner, end: closeAt + delim.length };
  }
}

/**
 * 把行内节点压成纯文本（用于图片 alt）。
 *
 * 〔为什么需要〕alt 里可能含 **粗体** 这类标记，但 alt 本身是纯文本，
 * 不该再嵌套样式节点。压成字符串既符合语义，也避免渲染层多一层判断。
 */
function plainText(text: string): string {
  const nodes = parseInline(text, 0);
  let s = '';
  const walk = (list: MdNode[]): void => {
    for (const n of list) {
      if (n.t === 'text') s += n.v;
      else if (n.t === 'inlineCode') s += n.v;
      else if (n.t === 'codeBlock') s += n.v;
      else if (n.t === 'image') s += n.alt;
      else if ('children' in n) walk(n.children);
    }
  };
  walk(nodes);
  return s;
}
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ══════════════════════════════════════════════════
// 渲染层的辅助：URL 白名单（§7.2）
// ══════════════════════════════════════════════════

export type UrlVerdict =
  | { ok: true; href: string }
  | { ok: false; reason: 'scheme' | 'empty' | 'data'; shown: string };

/**
 * 判断一个链接地址能不能渲染成可点的 `<a>`。
 *
 * 〔为什么放在解析器旁边而不是渲染层〕因为它是**纯函数**，可以在这里被严格测试。
 * 渲染层只负责调用它。
 *
 * 规则（§7.2）：
 *   · 允许 `http:` `https:` `mailto:`
 *   · 允许站内相对路径（`/x`、`./x`、`#x`）
 *   · **拒绝** `javascript:` `vbscript:` `file:` 以及任何未知协议
 *   · `data:` 一律拒绝（图片的 `data:` 由 R6 单独处理，这里不放行）
 */
export function checkUrl(raw: string): UrlVerdict {
  const href = raw.trim();
  if (href === '') return { ok: false, reason: 'empty', shown: '' };

  // 相对路径与锚点：站内，安全
  if (/^[#/]/.test(href) || /^\.{1,2}\//.test(href)) return { ok: true, href };

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(href);
  if (schemeMatch === null) {
    // 没有协议 → 相对路径
    return { ok: true, href };
  }
  const scheme = (schemeMatch[1] ?? '').toLowerCase();
  if (scheme === 'http' || scheme === 'https' || scheme === 'mailto') return { ok: true, href };
  if (scheme === 'data') return { ok: false, reason: 'data', shown: href };
  return { ok: false, reason: 'scheme', shown: href };
}
