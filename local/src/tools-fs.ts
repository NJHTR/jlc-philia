/**
 * 内置只读工具：read_file / grep / list。
 *
 * **只读先上，写文件（apply_patch）后一步。**
 * 理由：读的风险是"看到不该看的"（靠权限边界防），写的风险是"改坏"（要补丁 + 审批）。
 *
 * 每个工具按范式 §2.2 的八要素填满：
 *   名称 / 输入 schema / 输出 schema / 权限范围 / 幂等 / 副作用档位 /
 *   超时重试 / 失败语义
 *
 * **输出必须截断**——`grep` 一次可能吐几百行，不截断会撑爆上下文。
 * 截断由 `executeTool` 统一做，工具自己只返回结构化值。
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  ToolError,
  type ToolDefinition,
  type ToolRunContext,
} from './tools.js';

/**
 * 把相对路径解析到工作区内，并阻止越界。
 *
 * **这是权限的执行点**（范式 §2.2："权限范围：工具是权限的执行点，不是提示词"）。
 * 三重检查：① 必须有工作区授权 ② 不能是绝对路径 ③ 解析后必须在工作区内。
 */
/**
 * ★ 第 40 步：目标是硬链接时拒绝。
 *
 * 〔为什么需要〕硬链接不是"链接文件"，而是**同一份 inode 的多个名字**。
 * 所以：
 *   · 词法检查看不出（路径真的在根内）
 *   · `realpath` 也看不出（实测两个名字的 realpath 不同）
 * 只有 `nlink > 1` 能告诉你"这个文件还有别的名字"。
 *
 * 〔为什么读也要拒〕
 * 读一个跨边界硬链接 = 读到工作区外的内容 = **数据泄漏**。
 * 写侧已在 FileFence 修过（第 39 步）；这里是读侧。
 *
 * 〔为什么不区分"另一个名字是否在工作区外"〕
 * 要知道那个必须枚举 inode 的所有名字 —— 全盘扫描，代价不可接受。
 * 保守拒绝：多名字文件本来就罕见。
 *
 * 〔误伤调查〕实测 git clone --local 的仓库里，nlink>1 的文件
 * 全在 .git/objects 下；而 .git 本来就不在"可读工具"的典型用途里
 * （grep 会遍历它，但那会因为 deny 规则跳过）。
 *
 * 〔不存在时怎么办〕返回 null —— 新建/不存在的路径不可能是硬链接。
 */
function rejectHardlink(target: string, requested: string): void {
  let st;
  try {
    st = statSync(target);
  } catch {
    /* 不存在 → 不可能是硬链接（新建会得到新 inode） */
    return;
  }
  if (st.nlink > 1) {
    throw new ToolError(
      'forbidden',
      `路径是硬链接（nlink=${String(st.nlink)}），可能指向工作区外，拒绝访问：${requested}`,
    );
  }
}

export function resolveInWorkspace(ctx: ToolRunContext, requested: string): string {
  if (ctx.workspaceRoot === null) {
    throw new ToolError('forbidden', '这个 agent 没有工作区授权');
  }
  if (requested.startsWith('/') || /^[a-zA-Z]:/.test(requested)) {
    throw new ToolError('forbidden', '工具只接受工作区内的相对路径');
  }
  const base = resolve(ctx.workspaceRoot);
  const target = resolve(base, requested);
  // 用分隔符比较，避免 /work 与 /workspace 这类前缀误判
  if (target !== base && !target.startsWith(base + sep)) {
    throw new ToolError('forbidden', `路径越界：${requested}`);
  }

  /*
   * ★ 第 40 步：词法检查之后，再做一次 inode 层面的检查。
   *
   * 〔为什么必须在词法之后〕
   * 词法检查便宜（无 IO），能挡住绝大多数越界。
   * inode 检查要 stat，有 IO 成本 —— 只在路径合法之后才值得做。
   */
  rejectHardlink(target, requested);

  return target;
}

function isInside(root: string, target: string): boolean {
  const base = resolve(root);
  return target === base || target.startsWith(base + sep);
}

// ── read_file ───────────────────────────────────────

export interface ReadFileArgs {
  path: string;
  /** 起始行（1-based），默认 1。 */
  offset?: number;
  /** 读多少行，默认 200。 */
  limit?: number;
}

export interface ReadFileOutput {
  path: string;
  /** 实际起始行（1-based）。 */
  offset: number;
  /** 返回的行。 */
  lines: string[];
  /** 文件总行数。 */
  totalLines: number;
  /** 是否还有更多行没读。 */
  hasMore: boolean;
}

export function readFileTool(): ToolDefinition<ReadFileArgs, ReadFileOutput> {
  return {
    name: 'read_file',
    description:
      '读工作区里的一个文本文件。返回带行号范围的一批行；文件很长时用 offset/limit 分段读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '工作区内的相对路径' },
        offset: { type: 'integer', description: '起始行，1-based，默认 1' },
        limit: { type: 'integer', description: '读多少行，默认 200' },
      },
      required: ['path'],
    },
    output: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer' },
        lines: { type: 'array', items: { type: 'string' } },
        totalLines: { type: 'integer' },
        hasMore: { type: 'boolean' },
      },
      required: ['path', 'offset', 'lines', 'totalLines', 'hasMore'],
    },
    permission: { workspace: 'read', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 5_000,
    failureCodes: ['not_found', 'forbidden', 'invalid'],
    kind: 'read',
    isConcurrencySafe: () => true,
    async execute(args, ctx) {
      const target = resolveInWorkspace(ctx, args.path);
      let text: string;
      try {
        text = await readFile(target, 'utf8');
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') throw new ToolError('not_found', `文件不存在：${args.path}`);
        if (code === 'EISDIR') throw new ToolError('invalid', `${args.path} 是目录，用 list`);
        throw new ToolError('transient', String(e));
      }

      const all = text.split('\n');
      const totalLines = all.length;
      const offset = Math.max(1, args.offset ?? 1);
      const limit = Math.max(1, Math.min(args.limit ?? 200, 2000));
      const slice = all.slice(offset - 1, offset - 1 + limit);

      return {
        path: args.path,
        offset,
        lines: slice,
        totalLines,
        hasMore: offset - 1 + slice.length < totalLines,
      };
    },
  };
}

// ── grep ────────────────────────────────────────────

export interface GrepArgs {
  /** 正则（JS RegExp 语法）。 */
  pattern: string;
  /** 在哪个目录/文件里搜，默认工作区根。 */
  path?: string;
  /** 最多返回多少条匹配，默认 50。 */
  maxMatches?: number;
  /** 是否忽略大小写。 */
  ignoreCase?: boolean;
}

export interface GrepOutput {
  pattern: string;
  /** 按文件分组。 */
  matches: Array<{ path: string; line: number; text: string }>;
  /** 是否因为上限被截断。 */
  truncated: boolean;
  /** 扫了多少文件。 */
  scannedFiles: number;
  /**
   * 扫过的文件（相对路径，有上限）。
   *
   * 〔为什么需要〕原来只给计数，界面显示「扫了 14 个文件」却看不出是哪 14 个。
   * 用户要求能看到——而"扫了哪些"正是判断"范围对不对"的唯一依据：
   * 如果它扫的是 docs/ 而你期望 src/，一眼就能发现。
   */
  scanned: string[];
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.jlc']);
const MAX_FILE_BYTES = 512 * 1024;
/**
 * grep 最多记录多少个「扫描过的文件名」。
 *
 * 〔为什么是 20〕它的用途是让人判断「扫的范围对不对」，不是逐条读。
 * 20 个足以看出目录结构；再多信息量递减，而 trace 体积线性增长。
 */
const MAX_SCANNED = 20;

export function grepTool(): ToolDefinition<GrepArgs, GrepOutput> {
  return {
    name: 'grep',
    description:
      '在工作区里按正则搜索文本。返回文件路径、行号与命中行。默认最多 50 条，可用 maxMatches 调整。',
    parameters: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JS 正则表达式' },
        path: { type: 'string', description: '搜索范围（目录或文件），默认工作区根' },
        maxMatches: { type: 'integer', description: '最多返回条数，默认 50' },
        ignoreCase: { type: 'boolean', description: '忽略大小写' },
      },
      required: ['pattern'],
    },
    output: {
      type: 'object',
      properties: {
        pattern: { type: 'string' },
        matches: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              line: { type: 'integer' },
              text: { type: 'string' },
            },
            required: ['path', 'line', 'text'],
          },
        },
        truncated: { type: 'boolean' },
        scannedFiles: { type: 'integer' },
        scanned: { type: 'array', items: { type: 'string' } },
      },
      required: ['pattern', 'matches', 'truncated', 'scannedFiles', 'scanned'],
    },
    permission: { workspace: 'read', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 10_000,
    failureCodes: ['not_found', 'forbidden', 'invalid', 'transient'],
    kind: 'search',
    isConcurrencySafe: () => true,
    async execute(args, ctx) {
      let re: RegExp;
      try {
        re = new RegExp(args.pattern, args.ignoreCase === true ? 'i' : '');
      } catch (e) {
        throw new ToolError('invalid', `正则不合法：${e instanceof Error ? e.message : e}`);
      }

      const root = ctx.workspaceRoot;
      if (root === null) throw new ToolError('forbidden', '这个 agent 没有工作区授权');

      const scope = args.path === undefined ? root : resolveInWorkspace(ctx, args.path);
      const max = Math.max(1, Math.min(args.maxMatches ?? 50, 500));

      const matches: Array<{ path: string; line: number; text: string }> = [];
      let scannedFiles = 0;
      /** 扫过的文件名（截到上限）。 */
      const scanned: string[] = [];
      let truncated = false;

      const walk = async (dir: string): Promise<void> => {
        if (truncated) return;
        let entries;
        try {
          entries = await readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (truncated) return;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            await walk(full);
            continue;
          }
          if (!entry.isFile()) continue;

          let size: number;
          let nlink: number;
          try {
            const st = await stat(full);
            size = st.size;
            nlink = st.nlink;
          } catch {
            continue;
          }
          /*
           * ★ 第 40 步：遍历时必须自己查硬链接。
           *
           * 〔为什么不能靠 resolveInWorkspace〕
           * 那个只在**入口**检查用户给的路径。
           * grep 遍历目录时对每个 entry 直接 readFile —— **不经过它**。
           * 所以工作区里放一个硬链接文件，grep 会照读，泄漏照旧。
           */
          if (nlink > 1) continue;
          // 跳过超大文件：二进制/日志会把一次 grep 变成几秒
          if (size > MAX_FILE_BYTES) continue;

          let text: string;
          try {
            text = await readFile(full, 'utf8');
          } catch {
            continue;
          }
          scannedFiles += 1;
          // 只留前 MAX_SCANNED 个：它是给人看"扫的范围对不对"，不是全量日志
          if (scanned.length < MAX_SCANNED) scanned.push(relative(root, full).split(sep).join('/'));

          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? '';
            if (!re.test(line)) continue;
            matches.push({
              path: relative(root, full).split(sep).join('/'),
              line: i + 1,
              text: line.length > 300 ? `${line.slice(0, 300)}…` : line,
            });
            if (matches.length >= max) {
              truncated = true;
              return;
            }
          }
        }
      };

      // scope 可能是文件
      const st = await stat(scope).catch(() => null);
      if (st === null) throw new ToolError('not_found', `路径不存在：${args.path ?? '.'}`);
      if (st.isFile()) {
        const text = await readFile(scope, 'utf8').catch(() => '');
        scannedFiles = 1;
        scanned.push(relative(root, scope).split(sep).join('/'));
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && matches.length < max; i += 1) {
          const line = lines[i] ?? '';
          if (re.test(line)) {
            matches.push({
              path: relative(root, scope).split(sep).join('/'),
              line: i + 1,
              text: line.length > 300 ? `${line.slice(0, 300)}…` : line,
            });
          }
        }
        truncated = matches.length >= max;
      } else {
        await walk(scope);
      }

      void isInside;
      return { pattern: args.pattern, matches, truncated, scannedFiles, scanned };
    },
  };
}

// ── list ────────────────────────────────────────────

export interface ListArgs {
  path?: string;
  /** 是否递归，默认只列一层。 */
  recursive?: boolean;
}

export interface ListOutput {
  path: string;
  entries: Array<{ name: string; kind: 'file' | 'dir'; size?: number }>;
  truncated: boolean;
}

const MAX_LIST_ENTRIES = 500;

export function listTool(): ToolDefinition<ListArgs, ListOutput> {
  return {
    name: 'list',
    description: '列出工作区里某个目录下的文件与子目录。默认只列一层，可递归。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录（相对路径），默认工作区根' },
        recursive: { type: 'boolean', description: '是否递归，默认 false' },
      },
      required: [],
    },
    output: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        entries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              kind: { type: 'string', enum: ['file', 'dir'] },
              size: { type: 'integer' },
            },
            required: ['name', 'kind'],
          },
        },
        truncated: { type: 'boolean' },
      },
      required: ['path', 'entries', 'truncated'],
    },
    permission: { workspace: 'read', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 5_000,
    failureCodes: ['not_found', 'forbidden', 'invalid'],
    kind: 'read',
    isConcurrencySafe: () => true,
    async execute(args, ctx) {
      const root = ctx.workspaceRoot;
      if (root === null) throw new ToolError('forbidden', '这个 agent 没有工作区授权');

      const dir = args.path === undefined ? resolve(root) : resolveInWorkspace(ctx, args.path);
      const st = await stat(dir).catch(() => null);
      if (st === null) throw new ToolError('not_found', `路径不存在：${args.path ?? '.'}`);
      if (!st.isDirectory()) throw new ToolError('invalid', `${args.path} 不是目录`);

      const entries: ListOutput['entries'] = [];
      let truncated = false;

      const walk = async (current: string, prefix: string, depth: number): Promise<void> => {
        if (truncated || depth > 4) return;
        let list;
        try {
          list = await readdir(current, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of list) {
          if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            return;
          }
          if (SKIP_DIRS.has(entry.name)) continue;
          const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
          if (entry.isDirectory()) {
            // 目录没有 size —— 省略字段，不要塞 null。
            // schema 里 size 是可选整数字段，塞 null 会让输出校验失败（output_invalid）。
            entries.push({ name, kind: 'dir' });
            if (args.recursive === true) await walk(join(current, entry.name), name, depth + 1);
          } else if (entry.isFile()) {
            const s = await stat(join(current, entry.name)).catch(() => null);
            /*
             * ★ 第 41 步：跳过硬链接（nlink > 1）。
             *
             * 〔为什么连"只列名字"也要跳过〕
             * 一个跨边界硬链接的名字出现在列表里，等于告诉 agent
             * "工作区里这个文件指向别处" —— 那是可被利用的线索。
             * 修的成本是零（上面已经 stat 了）。
             *
             * 〔与 grep 的处理一致〕
             * grep 遍历时 `if (nlink > 1) continue;` —— 这里是同一个判据。
             * 两条遍历路径用同一个规则，不会漂移。
             */
            if (s !== null && s.nlink > 1) continue;
            entries.push(s === null ? { name, kind: 'file' } : { name, kind: 'file', size: s.size });
          }
        }
      };

      await walk(dir, '', 0);

      return {
        path: relative(root, dir).split(sep).join('/') || '.',
        entries,
        truncated,
      };
    },
  };
}

/** 三个只读工具一起注册。 */
export function readonlyTools(): ToolDefinition<any, any>[] {
  return [readFileTool() as ToolDefinition<any, any>, grepTool() as ToolDefinition<any, any>, listTool() as ToolDefinition<any, any>];
}
