/**
 * 补丁解析与定位。
 *
 * 设计取舍：Agent 改文件必须走补丁，不走整文件覆盖——因为审计、回滚、
 * 并发检测都依赖 diff（范式 §2.2）。这里只做前两层：解析 + 定位。
 * 应用留给调用方，因为它需要文件系统与沙箱上下文。
 *
 * **数据结构必须保序**：`lines` 是带前缀的单数组，不是三个数组。
 * 早期版本把行拆成 context / removed / added 三个数组，丢掉了交错顺序，
 * 导致"删除行夹在上下文行中间"的补丁无法定位——而这是最普通的形态。
 */

/** 一行补丁：前缀决定它是上下文、删除还是新增。 */
export interface PatchLine {
  op: ' ' | '-' | '+';
  /** 不含前缀的原文。 */
  text: string;
}

export interface PatchHunk {
  /** `@@ ... @@` 里的文本；没有 @@ 行时为 null。 */
  anchor: string | null;
  /** 保序：上下文与删除、新增按原文顺序排列。 */
  lines: PatchLine[];
  /** 该 hunk 在**补丁文本**中的起始行号（1-based）。 */
  startLine: number;
}

export interface PatchFile {
  path: string;
  /**
   * 这一段在做什么。
   *
   * `update` —— 修改已有文件（带 hunks）
   * `add`    —— 新建文件（内容在 `content`，hunks 为空）
   *
   * 〔为什么现在要加这个字段〕范式 §2.2 说「新建文件用 apply_patch 的
   * "add file" 形式 —— 仍然是补丁，仍然可回滚」。第 98 轮之前解析器
   * **只支持 `*** Update File:`**，根本没法新建文件。
   */
  kind: 'update' | 'add';
  hunks: PatchHunk[];
  /** 仅 `kind === 'add'` 时有值：新文件的完整内容。 */
  content?: string;
}

export interface ParsedPatch {
  files: PatchFile[];
}

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const UPDATE = '*** Update File:';
const ADD = '*** Add File:';

/** 解析失败一律抛 Error，message 必须含下列关键字之一，便于调用方分类。 */
export function parsePatch(text: string): ParsedPatch {
  const raw = text.split(/\r?\n/);

  // 允许首尾空行，但不允许有实质内容
  let start = 0;
  while (start < raw.length && (raw[start] ?? '').trim() === '') start += 1;
  if (raw[start] !== BEGIN) {
    throw new Error(`${BEGIN} 必须是补丁的第一行（实际第 ${start + 1} 行是 ${JSON.stringify(raw[start] ?? '')}）`);
  }

  let end = raw.length - 1;
  while (end > start && (raw[end] ?? '').trim() === '') end -= 1;
  if (raw[end] !== END) {
    throw new Error(`补丁必须以 ${END} 结尾（实际最后一行是 ${JSON.stringify(raw[end] ?? '')}）`);
  }

  const files: PatchFile[] = [];
  let current: PatchFile | null = null;
  let hunk: PatchHunk | null = null;
  /**
   * 正在收集的新建文件内容行。
   *
   * 〔为什么用 `null` 而不是空数组当"未激活"〕因为空文件是合法的
   * （`*** Add File: x` 后面什么都不写），用 `null` 才能区分
   * "没在收集" 与 "在收集但还没内容"。
   */
  let addContent: string[] | null = null;

  for (let i = start + 1; i < end; i += 1) {
    const line = raw[i] ?? '';
    const lineNo = i + 1;

    if (line.startsWith(UPDATE)) {
      /*
       * ★ 必须先 flush 上一个文件的 hunk。
       *
       * 〔这是一个真实的 bug〕第 98 轮之前这里直接 `hunk = null`，
       * 于是**多文件补丁里除了最后一个文件，前面的 hunk 全丢了**。
       *
       * 后果特别隐蔽：
       *   · `parsePatch` 不报错
       *   · `applyHunks` 对 hunks=[] 返回**原内容不变**（合法结果）
       *   · 于是"改动看着成功、文件其实没变"
       *
       * 我是查"多文件补丁为什么没有半应用"时发现的 ——
       * 表面上原子性成立，实际是**第一个文件压根没被改**。
       */
      if (current !== null) flush(hunk, current, lineNo);
      flushAdd(current, addContent);
      const path = line.slice(UPDATE.length).trim();
      if (path === '') throw new Error(`${UPDATE} 后面必须有路径（第 ${lineNo} 行）`);
      current = { path, kind: 'update', hunks: [] };
      files.push(current);
      hunk = null;
      addContent = null;
      continue;
    }

    /*
     * 新建文件（范式 §2.2：「新建文件用 apply_patch 的 "add file" 形式」）。
     *
     * 〔新增的内容行不带前缀〕这与 update 段不同：
     * update 的每行要标 ` `/`-`/`+`，而 add 段的每一行**就是文件内容本身**。
     * 所以这里单独走一条收集路径，不复用 hunk。
     */
    if (line.startsWith(ADD)) {
      // 同样要先 flush：Add 段也可能出现在 Update 段之后
      if (current !== null) flush(hunk, current, lineNo);
      flushAdd(current, addContent);
      const path = line.slice(ADD.length).trim();
      if (path === '') throw new Error(`${ADD} 后面必须有路径（第 ${lineNo} 行）`);
      current = { path, kind: 'add', hunks: [], content: '' };
      files.push(current);
      hunk = null;
      addContent = [];
      continue;
    }

    if (line.startsWith('@@')) {
      if (current === null) throw new Error(`@@ 出现在文件段之前（第 ${lineNo} 行）`);
      if (current.kind === 'add') throw new Error(`新建文件段里不能有 @@（第 ${lineNo} 行）`);
      flush(hunk, current, lineNo);
      hunk = { anchor: parseAnchor(line, lineNo), lines: [], startLine: lineNo };
      continue;
    }

    /*
     * 新建文件段。
     *
     * 〔★ 关于 `+` 前缀〕codex / easyCode 的 `apply_patch` 里，
     * Add File 段的每一行**是带 `+` 前缀的**（与 update 段的 "+" 语义一致），
     * 例：
     *
     *     *** Add File: docs/x.md
     *     +# 标题
     *     +正文
     *
     * 所以这里要**去掉前缀**，否则写出来的文件会多一层 `+`。
     *
     * 第一版我直接 `push(line)` 保留了 `+` —— 测试发现时还以为是
     * "带前缀应该被拒绝"，其实**格式本来就要求带前缀**。
     * 兼容起见：没有 `+` 前缀的行也接受（当内容原样用），
     * 这样手写补丁时不带前缀也能work。
     */
    if (addContent !== null) {
      addContent.push(line.startsWith('+') ? line.slice(1) : line);
      continue;
    }

    // 内容行：空格 / - / +
    const op = line[0];
    if (op === ' ' || op === '-' || op === '+') {
      if (current === null) throw new Error(`内容行出现在文件段之前（第 ${lineNo} 行）`);
      if (current.kind === 'add') throw new Error(`新建文件段里的行不该带前缀（第 ${lineNo} 行）`);
      if (hunk === null) {
        // 没有 @@ 时，第一个内容行隐式开启 anchor=null 的 hunk
        hunk = { anchor: null, lines: [], startLine: lineNo };
      }
      hunk.lines.push({ op, text: line.slice(1) });
      continue;
    }

    // 空行视为上下文行（很多编辑器会吃掉行尾空格）
    if (line === '') {
      if (current === null) throw new Error(`空行出现在文件段之前（第 ${lineNo} 行）`);
      if (hunk === null) hunk = { anchor: null, lines: [], startLine: lineNo };
      hunk.lines.push({ op: ' ', text: '' });
      continue;
    }

    throw new Error(`unexpected line（第 ${lineNo} 行）: ${JSON.stringify(line)}`);
  }

  if (hunk !== null && current !== null) flush(hunk, current, end + 1);

  // 收尾：把**最后一个** add 段的内容写回（其余段在遇到新段时已 flush）
  flushAdd(current, addContent);

  if (files.length === 0) {
    throw new Error(`补丁里没有任何 ${UPDATE} 或 ${ADD} 段`);
  }

  return { files };
}

/**
 * ★ 把已收集的 add 段内容写回文件的 `content`。
 *
 * 〔为什么需要这个函数〕
 * `addContent` 是"正在收集"的临时数组，必须在一个段结束时**显式 flush**。
 * 早先只在解析循环末尾 flush 一次 —— 于是多文件 add 里
 * **除了最后一个，前面的内容全丢**。
 *
 * 〔为什么末尾空行要 pop 一个〕
 * 补丁格式要求在 `*** End Patch` 前有一个换行，那会被当成内容的一部分。
 * 去掉一个才能得到"用户真正想写的"内容。
 */
function flushAdd(file: PatchFile | null, collected: string[] | null): void {
  if (file === null || collected === null || file.kind !== 'add') return;
  if (collected.length > 0 && collected[collected.length - 1] === '') collected.pop();
  file.content = collected.length === 0 ? '' : collected.join('\n') + '\n';
}

/** 校验并挂上一个 hunk：必须有实际改动，否则视为畸形。 */
function flush(hunk: PatchHunk | null, file: PatchFile, lineNo: number): void {
  if (hunk === null) return;
  const hasChange = hunk.lines.some((l) => l.op !== ' ');
  if (!hasChange) {
    throw new Error(`empty hunk：这个 hunk 只有上下文行，没有任何 +/- 改动（第 ${lineNo} 行附近）`);
  }
  file.hunks.push(hunk);
}

function parseAnchor(line: string, lineNo: number): string {
  // @@ xxx @@ / @@ xxx / @@
  const withoutOp = line.slice(2);
  const close = withoutOp.lastIndexOf('@@');
  const inner = close === -1 ? withoutOp : withoutOp.slice(0, close);
  const anchor = inner.trim();
  if (anchor === '' && !/^@@\s*@@$/.test(line.trim())) {
    // @@ 单独一行也算"无锚点"，但 @@ 后跟垃圾算畸形
    if (line.trim() !== '@@') throw new Error(`unexpected line（第 ${lineNo} 行）: 无法解析 @@ 段`);
  }
  return anchor;
}

/**
 * 在文件内容里定位 hunk 该应用的位置。
 *
 * 匹配序列 = lines 里所有 `op !== '+'` 的行，**按原顺序**（上下文与删除交错也照序）。
 * 早版本用"先所有 context 再所有 removed"，遇到交错就错，这是保序结构的动机。
 *
 * 比较时忽略行首尾空白：补丁的上下文行剥掉一个空格前缀后通常不带缩进，
 * 而文件里对应行一般有缩进。
 *
 * @returns 匹配到的**第一行**（匹配序列首行）的 0-based 行号；失败返回 null。
 */
export function locateHunk(content: string, hunk: PatchHunk): number | null {
  const lines = splitLines(content);
  const needle = hunk.lines.filter((l) => l.op !== '+').map((l) => normalize(l.text));

  // 纯新增的 hunk 没有可匹配序列：按 anchor 定位，无锚点则插到末尾
  if (needle.length === 0) {
    if (hunk.anchor === null) return lines.length;
    for (let i = 0; i < lines.length; i += 1) {
      if (normalize(lines[i] ?? '').includes(hunk.anchor)) return i;
    }
    return null;
  }

  const scanFrom = (from: number): number | null => {
    const last = lines.length - needle.length;
    for (let i = Math.max(0, from); i <= last; i += 1) {
      let ok = true;
      for (let k = 0; k < needle.length; k += 1) {
        if (normalize(lines[i + k] ?? '') !== needle[k]) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
    return null;
  };

  if (hunk.anchor === null) return scanFrom(0);

  // ① 优先按锚点定位：锚点可能多处出现，逐个尝试，任一能接上上下文即命中
  for (let i = 0; i < lines.length; i += 1) {
    if (!normalize(lines[i] ?? '').includes(hunk.anchor)) continue;
    const at = scanFrom(i);
    if (at !== null) return at;
  }

  // ② 锚点完全没命中时回退到全文扫描。
  //
  // 为什么必须回退：锚点是**定位提示**，不是原文必须包含的内容。
  // 比如锚点写的是函数名，而原文那一行是 `export function foo(` —— 或者
  // 锚点本身是错的、过期的。只要上下文序列能在原文里唯一匹配，就应该成功。
  // 早期版本在锚点不命中时直接返回 null，导致"上下文明明存在却定位失败"。
  return scanFrom(0);
}

/** 按行切分；末尾换行不算多一行。 */
function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function normalize(line: string): string {
  return line.trim();
}

// ── 应用（G3：改文件必须可审查） ────────────────────

export interface AppliedHunk {
  hunk: PatchHunk;
  /** 应用位置（0-based，指向 before 序列首行）。 */
  atLine: number;
}

export interface ApplyResult {
  content: string;
  applied: AppliedHunk[];
}

/**
 * 把一个文件的多个 hunk 应用到内容上。
 *
 * 两个关键点：
 *   ① **从后往前应用**：先应用靠后的 hunk，前面的行号就不会失效。
 *   ② **重叠检测**：两个 hunk 的替换区间相交时必须报错，而不是让后一个
 *      覆盖前一个的应用结果——那会产出"看起来成功但内容错乱"的文件。
 *
 * 定位失败一律抛错（不是静默跳过）：补丁应用要么全成，要么不做。
 */
export function applyHunks(content: string, hunks: readonly PatchHunk[]): ApplyResult {
  const lines = splitLines(content);
  const trailingNewline = content.endsWith('\n');

  // ① 全部定位，先不修改
  const located: AppliedHunk[] = [];
  const missing: number[] = [];
  hunks.forEach((hunk, i) => {
    const at = locateHunk(content, hunk);
    if (at === null) missing.push(i);
    else located.push({ hunk, atLine: at });
  });
  if (missing.length > 0) {
    throw new Error(
      `补丁无法定位：第 ${missing.map((i) => i + 1).join(', ')} 个 hunk 在原文件里找不到匹配`,
    );
  }

  // ② 重叠检测
  const ranges = located.map(({ hunk, atLine }) => ({
    atLine,
    end: atLine + hunk.lines.filter((l) => l.op !== '+').length,
  }));
  const sortedRanges = [...ranges].sort((a, b) => a.atLine - b.atLine);
  for (let i = 1; i < sortedRanges.length; i += 1) {
    const prev = sortedRanges[i - 1];
    const cur = sortedRanges[i];
    if (prev && cur && cur.atLine < prev.end) {
      throw new Error(
        `补丁区间重叠：[${prev.atLine}, ${prev.end}) 与 [${cur.atLine}, ${cur.end})`,
      );
    }
  }

  // ③ 从后往前应用
  const next = [...lines];
  for (const { hunk, atLine } of [...located].sort((a, b) => b.atLine - a.atLine)) {
    const beforeCount = hunk.lines.filter((l) => l.op !== '+').length;
    const after = hunk.lines.filter((l) => l.op !== '-').map((l) => l.text);
    next.splice(atLine, beforeCount, ...after);
  }

  const joined = next.join('\n');
  return {
    content: trailingNewline && joined !== '' ? `${joined}\n` : joined,
    applied: located,
  };
}

/**
 * 渲染成 unified diff 风格，供人审查。
 *
 * 这就是"可审查"的凭据：Agent 改文件之后，人能看到具体改了哪几行，
 * 而不是只看到"文件变了"。
 */
export function renderDiff(hunks: readonly PatchHunk[]): string {
  const out: string[] = [];
  for (const hunk of hunks) {
    out.push(hunk.anchor === null ? '@@' : `@@ ${hunk.anchor} @@`);
    for (const line of hunk.lines) {
      out.push(`${line.op}${line.text}`);
    }
  }
  return out.join('\n');
}
