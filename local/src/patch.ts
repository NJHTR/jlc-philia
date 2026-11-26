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
  hunks: PatchHunk[];
}

export interface ParsedPatch {
  files: PatchFile[];
}

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';
const UPDATE = '*** Update File:';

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

  for (let i = start + 1; i < end; i += 1) {
    const line = raw[i] ?? '';
    const lineNo = i + 1;

    if (line.startsWith(UPDATE)) {
      const path = line.slice(UPDATE.length).trim();
      if (path === '') throw new Error(`${UPDATE} 后面必须有路径（第 ${lineNo} 行）`);
      current = { path, hunks: [] };
      files.push(current);
      hunk = null;
      continue;
    }

    if (line.startsWith('@@')) {
      if (current === null) throw new Error(`@@ 出现在 ${UPDATE} 之前（第 ${lineNo} 行）`);
      flush(hunk, current, lineNo);
      hunk = { anchor: parseAnchor(line, lineNo), lines: [], startLine: lineNo };
      continue;
    }

    // 内容行：空格 / - / +
    const op = line[0];
    if (op === ' ' || op === '-' || op === '+') {
      if (current === null) throw new Error(`内容行出现在 ${UPDATE} 之前（第 ${lineNo} 行）`);
      if (hunk === null) {
        // 没有 @@ 时，第一个内容行隐式开启 anchor=null 的 hunk
        hunk = { anchor: null, lines: [], startLine: lineNo };
      }
      hunk.lines.push({ op, text: line.slice(1) });
      continue;
    }

    // 空行视为上下文行（很多编辑器会吃掉行尾空格）
    if (line === '') {
      if (current === null) throw new Error(`空行出现在 ${UPDATE} 之前（第 ${lineNo} 行）`);
      if (hunk === null) hunk = { anchor: null, lines: [], startLine: lineNo };
      hunk.lines.push({ op: ' ', text: '' });
      continue;
    }

    throw new Error(`unexpected line（第 ${lineNo} 行）: ${JSON.stringify(line)}`);
  }

  if (hunk !== null && current !== null) flush(hunk, current, end + 1);
  if (files.length === 0) throw new Error(`补丁里没有任何 ${UPDATE} 段`);

  return { files };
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

  // 锚点可能多处出现：逐个尝试，任一能接上上下文即命中（容忍上下文漂移）
  for (let i = 0; i < lines.length; i += 1) {
    if (!normalize(lines[i] ?? '').includes(hunk.anchor)) continue;
    const at = scanFrom(i);
    if (at !== null) return at;
  }
  return null;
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
