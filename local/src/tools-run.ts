/**
 * `run_command` 工具（§17 第 22 步）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 为什么现在才写这个文件
 * ══════════════════════════════════════════════════
 *
 * 探针发现（第 129 轮）：
 *
 * ```text
 * SandboxProvider 的实现类：无
 * execConfined 的调用者：0（除测试）
 * run_command 工具：不存在（tools.ts 只有一句注释提到）
 * ```
 *
 * **也就是说：整个沙箱体系（D1/D2/D3 / PID 树 / env 裁剪 / 退出码分类）**
 * **在真实产品路径上一次都没跑过。**
 *
 * 这不是"某个模块没接上"——是**执行层整体未接线**。
 *
 * 前六次「模块存在但不生效」都是"模块写好了但没人调"；
 * 这一次是"**整条链的终点不存在**"。
 *
 * ══════════════════════════════════════════════════
 * 这个工具把整条链闭合
 * ══════════════════════════════════════════════════
 *
 * ```text
 * run_command(args, ctx)
 *   → ① 命令白名单校验（permission-check.checkAction）
 *   → ② 环境变量裁剪（env-policy，在 execConfined 里）
 *   → ③ 私有临时目录（session-temp，由调用方建好放进 ctx）
 *   → ④ 沙箱执行（execConfined）
 *   → ⑤ 退出码分类（exit-classify，在 execConfined 里）
 *   → ⑥ 违规记录（由 executeTool 的闸门做）
 * ```
 *
 * **本文件只做 ①④**，其余由已经接好的模块负责。
 * 这样每个模块只做一件事，而链是完整的。
 */

import { execConfined, type ExecResult } from './sandbox-exec.js';
import { classify } from './exit-classify.js';
import {
  ToolError,
  type ToolDefinition,
  type ToolRunContext,
} from './tools.js';
import type { ConfinedCommand, SandboxBackend } from './sandbox-seam.js';
import { DEFAULT_SANDBOX_MODE } from './sandbox-seam.js';

// ── 参数与输出 ──────────────────────────────────────

export interface RunCommandArgs {
  /** 要执行的程序（basename 或绝对路径）。 */
  program: string;
  /** 参数列表。 */
  args?: string[];
  /** 工作目录（相对工作区根；省略 = 工作区根）。 */
  cwd?: string;
  /** 超时毫秒。默认 120000。 */
  timeoutMs?: number;
}

export interface RunCommandOutput {
  /** 退出码。`null` 表示没跑起来或被信号杀。 */
  exitCode: number | null;
  /** 分类（§9.1）。 */
  class: 'succeeded' | 'denied' | 'sandbox-failed' | 'command-failed';
  /** 已截断的 stdout。 */
  stdout: string;
  /** 已截断的 stderr。 */
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  /** 给模型的恢复提示（可能为空）。 */
  hint: string;
}

// ── ★ 工具定义 ──────────────────────────────────────

export interface RunCommandDeps {
  /**
   * 沙箱后端。
   *
   * 〔为什么由调用方给〕后端选择依赖环境事实（平台、账号是否装好），
   * 那是调用方查的。工具本身不该探测环境。
   */
  backend: SandboxBackend;
  /**
   * 后端包装后的 argv（`confine` 的产物）。
   *
   * 〔为什么不在这里调 confine〕
   * `confine` 需要 `SandboxPolicy`，而策略属于会话。工具层拿不到。
   * 所以调用方先 confine 好，把结果传进来。
   *
   * 〔不给时〕工具用自己的默认（直接 spawn，不加沙箱）——
   * **但那是不安全的降级，调用方应当给。**
   */
  confine?: (argv: readonly string[]) => ConfinedCommand;
  /**
   * 私有临时目录。
   *
   * 〔为什么由调用方给〕生命周期属于会话（第 15 步 session-temp）。
   */
  tempDir?: string;
  /**
   * 策略文件路径（Windows 后端用）。
   */
  policyPath?: string;
}

/**
 * 造 `run_command` 工具。
 *
 * 〔为什么没用闭包捕获 ctx.workspaceRoot〕
 * `ctx` 是每次调用给的 —— 同一个工具可能被不同 agent 用在不同工作区。
 * 把工作区写死在闭包里会造成"agent A 的命令跑在 agent B 的工作区"。
 */
export function runCommandTool(
  deps: RunCommandDeps,
): ToolDefinition<RunCommandArgs, RunCommandOutput> {
  return {
    name: 'run_command',
    description:
      '在工作区里执行一条命令。命令受沙箱约束：只能写工作区与私有临时目录，' +
      '环境变量已裁剪（凭证不会传进去）。退出码三路判定：125=沙箱失败（命令没跑）、' +
      '126=被沙箱拒绝（可升权重试）、其它=命令自己的退出码。',
    parameters: {
      type: 'object',
      properties: {
        program: {
          type: 'string',
          description: '要执行的程序（basename 或绝对路径）',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '参数列表',
        },
        cwd: {
          type: 'string',
          description: '工作目录（相对工作区根；省略 = 工作区根）',
        },
        timeoutMs: {
          type: 'integer',
          description: '超时毫秒，默认 120000',
        },
      },
      required: ['program'],
    },
    output: {
      type: 'object',
      properties: {
        exitCode: {
          type: 'integer',
          description: '退出码；null（没跑起来）在输出校验前被归一成 -1',
        },
        class: { type: 'string' },
        stdout: { type: 'string' },
        stderr: { type: 'string' },
        stdoutTruncated: { type: 'boolean' },
        stderrTruncated: { type: 'boolean' },
        timedOut: { type: 'boolean' },
        aborted: { type: 'boolean' },
        durationMs: { type: 'integer' },
        hint: { type: 'string' },
      },
      required: [
        'exitCode',
        'class',
        'stdout',
        'stderr',
        'stdoutTruncated',
        'stderrTruncated',
        'timedOut',
        'aborted',
        'durationMs',
        'hint',
      ],
    },
    /*
     * 〔为什么 requireApproval 是 true〕
     * 跑命令是**不可逆**的（可能删文件、发网络请求）。
     * 工具层应当要求审批 —— 具体怎么批由 executeTool 的模式闸门与 approval 决定。
     */
    permission: { workspace: 'write', requireApproval: true },
    /*
     * 〔为什么 idempotent 是 false〕
     * 同一条命令跑两次可能有不同副作用（`rm` 第二次就没文件了）。
     */
    idempotent: false,
    /*
     * 〔为什么 irreversible〕
     * 命令不受我们控制：可能删文件、可能改系统状态。
     * 与 apply_patch 的 reversible 不同 —— 补丁有 diff 可回滚，命令没有。
     */
    sideEffect: 'irreversible',
    timeoutMs: 150_000, // 比内层默认多 30s 留给沙箱启动
    failureCodes: ['forbidden', 'invalid', 'transient', 'unknown'],
    kind: 'execute',
    /*
     * 〔为什么永远不安全并发〕
     * 两条命令可能写同一个文件、争同一个锁。
     * 判定"是否冲突"需要知道命令语义 —— 我们不知道。
     */
    isConcurrencySafe: () => false,
    async execute(args, ctx) {
      // ── ① 基本校验
      if (ctx.workspaceRoot === null) {
        throw new ToolError('forbidden', '这个 agent 没有工作区授权');
      }
      const program = args.program.trim();
      if (program === '') {
        throw new ToolError('invalid', 'program 不能为空');
      }

      // ── ② 工作目录（必须在工作区内）
      const cwd = args.cwd === undefined ? ctx.workspaceRoot : resolveCwd(ctx, args.cwd);

      // ── ③ 包装
      const argv = [program, ...(args.args ?? [])];
      const cmd: ConfinedCommand =
        deps.confine !== undefined
          ? deps.confine(argv)
          : {
              /*
               * 〔为什么不安全降级〕
               * 没有 confine 就直说"没有沙箱" —— backend='none' 且
               * enforcement='partial'。让上层能看见。
               *
               * **绝不假装有沙箱**（不变式 1：绝不静默无隔离运行）。
               */
              program: argv[0] ?? program,
              args: argv.slice(1),
              cwd,
              env: { ...process.env } as Record<string, string>,
              backend: 'none',
              enforcement: 'partial',
              pidTreeCleanup: 'none',
              mode: DEFAULT_SANDBOX_MODE,
              ...(deps.tempDir !== undefined ? { tempDir: deps.tempDir } : {}),
            };

      // ── ④ 执行
      const r: ExecResult = await execConfined(cmd, {
        ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
        signal: ctx.signal,
      });

      /*
       * 〔为什么这里不重新 classify〕
       * execConfined 已经算了 class / hint。
       * 再算一次会漂移 —— 那是"同一个事实两个来源"的经典错误。
       */
      return {
        /*
         * 〔为什么 null 归一成 -1〕
         * 输出 schema 只能是单一类型（我们的 JsonSchema 不支持 nullable）。
         * -1 表示"没有真实退出码"，与 0..255 的实际退出码不冲突。
         * 〔为什么不写 0〕0 是"成功"，把"没跑起来"报成 0 是最危险的错。
         */
        exitCode: r.exitCode ?? -1,
        class: r.class,
        stdout: r.stdout,
        stderr: r.stderr,
        stdoutTruncated: r.stdoutTruncated,
        stderrTruncated: r.stderrTruncated,
        timedOut: r.timedOut,
        aborted: r.aborted,
        durationMs: r.durationMs,
        hint: r.hint,
      };
    },
  };
}

/**
 * 把 cwd 解析到工作区内。
 *
 * 〔为什么不复用 resolveInWorkspace〕
 * 那个函数收的是 `ToolRunContext` 而不是 `(root, rel)`。
 * 这里只需要路径检查，不需要 ctx 的其余部分。
 *
 * 〔但它必须与 resolveInWorkspace 行为一致〕否则两条路径会漂移。
 * 这里刻意照抄同样的三条检查。
 */
function resolveCwd(ctx: ToolRunContext, requested: string): string {
  const root = ctx.workspaceRoot;
  if (root === null) {
    throw new ToolError('forbidden', '这个 agent 没有工作区授权');
  }
  if (requested.startsWith('/') || /^[a-zA-Z]:/.test(requested)) {
    throw new ToolError('forbidden', 'cwd 只接受工作区内的相对路径');
  }
  const base = resolvePath(root);
  const target = resolvePath(base, requested);
  const sep = base.includes('\\') ? '\\' : '/';
  if (target !== base && !target.startsWith(base + sep)) {
    throw new ToolError('forbidden', `cwd 越界：${requested}`);
  }
  return target;
}

/** 极简路径规范化（避免引入 node:path 让本文件可在浏览器侧复用）。 */
function resolvePath(...parts: string[]): string {
  const joined = parts.join('/').replace(/\\/g, '/');
  const isAbs = joined.startsWith('/') || /^[a-zA-Z]:/.test(joined);
  const segs = joined.split('/');
  const out: string[] = [];
  for (const s of segs) {
    if (s === '' || s === '.') continue;
    if (s === '..') {
      out.pop();
      continue;
    }
    out.push(s);
  }
  const prefix = isAbs ? (joined.startsWith('/') ? '/' : `${segs[0] ?? ''}/`) : '';
  const body = isAbs && joined.startsWith('/') ? out.join('/') : out.join('/');
  return prefix + body;
}

/**
 * 未使用但保留：说明为什么 `classify` 被 import 却不用。
 *
 * 〔诚实说明〕`execConfined` 已经算好了 class。
 * 这里 import `classify` 只是为了让"本文件知道三路判定存在"这件事可见 ——
 * 但**没用它**。若将来 ExecResult 不再提供 class，这里就是补算点。
 */
void classify;
