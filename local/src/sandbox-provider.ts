/**
 * Windows 沙箱的 `SandboxProvider` 真实实现（§17 第 23 步）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 为什么需要这个文件（第 130 轮发现的问题）
 * ══════════════════════════════════════════════════
 *
 * 第 130 轮实测发现：
 *
 * ```text
 * SandboxProvider 的实现类：无
 * execConfined 的调用者：0（除测试）
 * run_command 工具：不存在
 * ```
 *
 * 也就是说整个沙箱体系在真实路径上一次都没跑过。
 * 第 130 轮补了 `run_command`（终点），但它**接受一个 `confine` 回调却没人提供**。
 *
 * **本文件就是那个回调的实现。**
 *
 * ══════════════════════════════════════════════════
 * 它做三件事
 * ══════════════════════════════════════════════════
 *
 * ① **探测**：沙箱 exe 是否存在、能否启动
 * ② **生成 policy.json**：把 `SandboxPolicy` 翻译成沙箱 exe 认识的 JSON
 * ③ **包装 argv**：`[exe, --policy, policy.json, --, ...argv]`
 *
 * ══════════════════════════════════════════════════
 * ★ 一个关键的 shape 差异
 * ══════════════════════════════════════════════════
 *
 * `SandboxPolicy`（TS 侧）与 `Policy`（Rust 侧）**字段名不同**：
 *
 * | TS 侧 | Rust 侧 | 说明 |
 * |---|---|---|
 * | `workspaceRoot` | `workspace` | 沙箱只认一个工作区 |
 * | `mode` | `write_scope` | 需要翻译：read-only → 'none'？ |
 * | `extraWritableRoots` | `temp_dir` | Rust 只认一个临时目录 |
 *
 * **这个翻译层是 bug 的高发区** —— 写错字段名不会报错，
 * 沙箱会用 `#[serde(default)]` 的默认值，于是策略静默失效。
 *
 * 所以本文件对每个映射都写了理由，并且**测试会验证 JSON 的形状**。
 */

import { existsSync } from 'node:fs';
import { validateLimits } from './quota.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  SandboxUnavailableError,
  type ConfineOptions,
  type ConfinedCommand,
  type SandboxBackend,
  type SandboxPolicy,
  type SandboxProvider,
} from './sandbox-seam.js';

// ── ★★ TS → Rust 的策略翻译 ──────────────────────────

/**
 * Rust 侧 `Policy` 的形状（`sandbox/src/main.rs`）。
 *
 * 〔为什么要显式写出来〕
 * 这是**跨语言契约**。写错字段名不会报错 ——
 * Rust 侧 `#[serde(default)]` 会静默用默认值，策略就失效了。
 * 把它写成一个类型，让 TS 至少能检查字符串拼写。
 */
export interface RustPolicy {
  /** `workspace` —— 注意不是 `workspaceRoot`。 */
  workspace: string;
  /**
   * `write_scope` —— 值域见 `modeToWriteScope`。
   *
   * 〔为什么叫 write_scope 而不是 mode〕
   * Rust 侧的命名来自更早的设计（§5.2 的 `write_scope`）。
   * 我们保留它以免改动沙箱侧已实测的代码。
   */
  write_scope: string;
  /** `temp_dir` —— 对应 TS 侧的 `extraWritableRoots[0]`。 */
  temp_dir?: string;
  /** `protect_subdirs` —— 额外保护的工作区子目录。 */
  protect_subdirs?: readonly string[];

  /*
   * ★ 第 34 步：配额。
   *
   * 〔为什么只有这两项〕
   * Rust 侧只实现了 `ACTIVE_PROCESS` / `PROCESS_MEMORY` ——
   * 那是**实测有效**的两项（§8.1.5.1）。
   * `JOB_MEMORY` 与 CPU 时间未实测，Rust 侧没装，这里也就不传。
   *
   * 〔为什么不传未实现的字段〕
   * 传了 Rust 侧会忽略（serde 不认识的字段默认跳过）——
   * 于是 TS 侧以为设了配额，实际没设。**那是静默失效。**
   */
  max_processes?: number;
  max_process_memory_bytes?: number;
  /*
   * ★ 第 44 步：整树内存与 CPU 时间（第 43 步实测有效）。
   *
   * 〔为什么现在才加〕
   * 第 34 步时它们还是 unknown —— 传过去 Rust 侧没装，
   * 于是 TS 侧以为设了、实际没设（静默失效）。
   * 「未实测就不传」是对的；现在测过了，Rust 侧也装了，才传。
   */
  max_job_memory_bytes?: number;
  max_cpu_time_ms?: number;
}

/**
 * 把 `SandboxMode` 翻译成沙箱 exe 认识的 `write_scope`。
 *
 * 〔映射表〕
 *   read-only           → 'none'      （沙箱拒绝一切写）
 *   workspace-write     → 'workspace' （只写工作区 + temp）
 *   danger-full-access  → **不包装**   （见 `confine` 里的分支）
 *
 * 〔为什么 read-only 是 'none' 而不是 'read-only'〕
 * 沙箱侧的 `write_scope` 值域是 `none` / `workspace` / `fs`（见 main.rs 的校验）。
 * 它的语义是"允许写到哪"，不是"以什么模式跑"。
 * 所以 read-only 对应"哪都不允许写" = 'none'。
 */
export function modeToWriteScope(mode: SandboxPolicy['mode']): string {
  switch (mode) {
    case 'read-only':
      return 'none';
    case 'workspace-write':
      return 'workspace';
    case 'danger-full-access':
      /*
       * 〔为什么这里返回 'fs'〕
       * danger-full-access 不该被包装（见 confine 分支）。
       * 但如果有人误用，返回 'fs' 是**最宽松**的值 ——
       * 那不是安全的默认。
       *
       * 所以这里**抛错**而不是返回一个值：
       * 让误用立刻暴露，而不是静默变成全盘可写。
       */
      throw new Error(
        'danger-full-access 不应被包装 —— 它不经过沙箱。若看到这条，说明调用方忘了分支。',
      );
  }
}

/**
 * 从 `SandboxPolicy` 造出 Rust 侧的 `Policy` 对象。
 *
 * 〔为什么单独一个函数而不是内联在 confine 里〕
 * ① 可单独测试（字段名写错能被抓到）
 * ② 翻译逻辑与 IO 分离
 */
export function toRustPolicy(policy: SandboxPolicy): RustPolicy {
  const out: RustPolicy = {
    workspace: policy.workspaceRoot,
    write_scope: modeToWriteScope(policy.mode),
  };

  /*
   * 〔为什么只取第一个 extraWritableRoot〕
   * Rust 侧只有 `temp_dir: Option<PathBuf>` —— 单个。
   * 多于一个时**必须报告**，而不是静默丢弃。
   * 静默丢弃会让"我以为授权了三个目录"变成"只授权了一个"，且无提示。
   */
  const extras = policy.extraWritableRoots ?? [];
  if (extras.length > 1) {
    throw new Error(
      `沙箱侧只支持一个临时目录，但策略给了 ${extras.length} 个额外可写根：${extras.join(', ')}`,
    );
  }
  const first = extras[0];
  if (first !== undefined) out.temp_dir = first;

  /*
   * ★ 第 34 步：配额映射。
   *
   * 〔为什么先校验再映射〕
   * 一个荒唐的配额（0 / 负数 / 小于 1 MiB）会让沙箱要么不可用、
   * 要么形同虚设。`validateLimits` 是 quota.ts 已有的判定 ——
   * **在这里调它，而不是让 Rust 侧去猜**。
   *
   * 〔为什么 Rust 侧也校验一遍〕
   * 双保险：policy.json 可能被人手改。两层都拦比一层可靠
   * （与 max_processes=0 的处理一致）。
   */
  const limits = policy.limits;
  if (limits !== undefined) {
    const bad = validateLimits(limits);
    if (bad !== null) {
      throw new Error(`配额非法：${bad}`);
    }

    /*
     * 〔为什么只映射两项〕
     * Rust 侧只实现了 ACTIVE_PROCESS / PROCESS_MEMORY。
     * 其余（JOB_MEMORY / CPU）**未实测、未实现** ——
     * 映射过去会被 serde 静默忽略，于是 TS 侧以为设了、实际没设。
     *
     * 〔那为什么不在有 JOB_MEMORY 时直接报错〕
     * 因为调用方可能同时设了有效与无效的项。
     * **报错会让整个策略不可用，而只丢无效项是更好的降级。**
     * 但降级必须**可见** —— 见下面的 stderr。
     */
    if (limits.maxProcesses !== undefined) {
      out.max_processes = limits.maxProcesses;
    }
    if (limits.maxProcessMemoryBytes !== undefined) {
      out.max_process_memory_bytes = limits.maxProcessMemoryBytes;
    }

    /* ★ 第 44 步：这两项第 43 步才实测有效，Rust 侧也才装上 */
    if (limits.maxJobMemoryBytes !== undefined) {
      out.max_job_memory_bytes = limits.maxJobMemoryBytes;
    }
    if (limits.maxCpuTimeMs !== undefined) {
      out.max_cpu_time_ms = limits.maxCpuTimeMs;
    }

    /*
     * ★ 未实现的配额必须**报到 stderr**。
     *
     * 〔为什么不能静默丢弃〕
     * 运维设了 `maxCpuTimeMs: 5000` 却什么都没发生 ——
     * 那比"报错"危险得多：它让人误以为有保护。
     */
    /*
     * 〔第 44 步〕原来这里对 maxCpuTimeMs / maxJobMemoryBytes 打"未实现，已忽略"。
     * 现在两项都实测有效且 Rust 侧真的装了 → 警告去掉。
     *
     * 〔仍然存在的限制〕maxWallClockMs 由 execConfined 的定时器实现，
     * 不经过 policy —— 它不需要映射到这个结构。
     */
  }

  return out;
}

// ── ★★ Windows 后端 ─────────────────────────────────

export interface WindowsBackendOptions {
  /** 沙箱 exe 的绝对路径。 */
  exePath: string;
  /**
   * policy.json 写到哪里。
   *
   * 〔为什么不放在工作区里〕
   * agent 能写工作区 —— 于是它**能改 policy.json**。
   * 那是把安全策略交给被约束者。
   *
   * 所以必须是工作区外的目录（通常是 `~/.jlc/run/<id>/`）。
   */
  policyDir: string;
  /**
   * 每次 confine 的唯一 id（用于 policy 文件名）。
   *
   * 〔为什么需要〕并发命令会互相覆盖同一个 policy.json。
   * 用唯一 id 避免。
   */
  nextId?: () => string;
}

/**
 * Windows 受限令牌后端。
 *
 * 〔为什么 enforcement 是 'partial'〕
 * 见 `BACKEND_ENFORCEMENT`：设备对象（`\\.\nul`）不受 ACL 约束，
 * 命名管道能创建但不能连接 —— 这些是已知的覆盖缺口。
 * **如实标注 partial 而不是 full。**
 */
export class WindowsRestrictedTokenProvider implements SandboxProvider {
  readonly backend: SandboxBackend = 'windows-restricted-token';

  private readonly exePath: string;
  private readonly policyDir: string;
  private readonly nextId: () => string;
  private counter = 0;

  constructor(opts: WindowsBackendOptions) {
    this.exePath = opts.exePath;
    this.policyDir = opts.policyDir;
    this.nextId =
      opts.nextId ??
      (() => {
        this.counter += 1;
        return `${process.pid}-${Date.now()}-${this.counter}`;
      });
  }

  /**
   * 探测：exe 存在且能启动。
   *
   * 〔为什么只查存在性而不真的启动〕
   * 真的启动要写 policy、跑一次沙箱 —— 代价不小，
   * 而"exe 不存在"是最常见的失败。存在性检查能覆盖它。
   *
   * 〔但这不保证能启动〕例如 exe 损坏、缺 DLL。
   * 那种情况会在 confine 之后第一次执行时暴露（退出码 125）。
   * **如实说明：probe 是必要条件不是充分条件。**
   */
  async probe(): Promise<boolean> {
    return existsSync(this.exePath);
  }

  /**
   * **只包装，不执行。**
   *
   * 〔三个分支〕
   *   danger-full-access → 不包装（原样返回）
   *   有沙箱 exe       → 包成 `[exe, --policy, ..., --, ...argv]`
   *   无 exe            → 抛 SandboxUnavailableError（绝不静默无隔离）
   */
  async confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    opts: ConfineOptions,
  ): Promise<ConfinedCommand> {
    /*
     * 〔分支 1：danger-full-access 不包装〕
     * §6.1："danger-full-access 是**显式无约束模式，不是更宽的沙箱 profile**。"
     * 所以它不经过沙箱 —— 原样跑。
     *
     * 〔为什么这里不抛错〕那是合法模式，只是不需要沙箱。
     */
    if (policy.mode === 'danger-full-access') {
      return {
        program: argv[0] ?? '',
        args: argv.slice(1),
        cwd: opts.cwd,
        env: opts.env,
        backend: 'none',
        enforcement: 'partial',
        pidTreeCleanup: 'none',
        mode: policy.mode,
        /*
         * ★ 第 31 步：网络策略随命令传递（§6.2：策略随调用传递）。
         * 〔但未提权时装不了 WFP（§8.2.1）—— 执行层会如实标注。〕
         */
        ...(policy.network !== undefined ? { network: policy.network } : {}),
      };
    }

    /*
     * 〔分支 2：没有 exe → 抛错，绝不静默无隔离〕
     * 不变式 1：**绝不静默无限制运行**。
     */
    if (!existsSync(this.exePath)) {
      throw new SandboxUnavailableError([
        { backend: 'windows-restricted-token', reason: `沙箱 exe 不存在：${this.exePath}` },
      ]);
    }

    // ── 生成 policy.json
    const id = this.nextId();
    mkdirSync(this.policyDir, { recursive: true });
    const policyPath = join(this.policyDir, `policy-${id}.json`);
    const rustPolicy = toRustPolicy(policy);
    writeFileSync(policyPath, JSON.stringify(rustPolicy, null, 2), 'utf8');

    // ── 包装
    const program = argv[0] ?? '';
    return {
      program: this.exePath,
      args: ['--policy', policyPath, '--', program, ...argv.slice(1)],
      cwd: opts.cwd,
      policyPath,
      env: opts.env,
      backend: this.backend,
      /*
       * 〔为什么是 'partial'〕设备对象与命名管道是已知缺口（§24）。
       */
      enforcement: 'partial',
      /*
       * 〔为什么是 'pid-tree'〕§21.3 实测：Job Object 在嵌套 Job 下失效。
       * 所以清理只能走 PID 树兜底。
       */
      pidTreeCleanup: 'pid-tree',
      mode: policy.mode,
      ...(rustPolicy.temp_dir !== undefined ? { tempDir: rustPolicy.temp_dir } : {}),
      /*
       * ★ 第 31 步：网络策略。
       *
       * 〔诚实标注〕沙箱 exe 里**没有** WFP 代码 ——
       * 所以这个字段只用于**告知执行层"策略存在但未被强制"**，
       * 不是"已经强制了"。
       */
      ...(policy.network !== undefined ? { network: policy.network } : {}),
    };
  }
}

// ── ★ 便捷构造：把 session-temp 接进来 ────────────────

/**
 * 从一次会话的临时目录造 policy。
 *
 * 〔这个函数就是"把 session-temp 接进去"的落点〕
 * `session-temp.ts`（第 15 步）会建出 `<jlcHome>/sandbox-tmp/<agent>-<sess>/`，
 * 它需要变成 `SandboxPolicy.extraWritableRoots[0]`。
 *
 * 〔为什么单独一个函数〕
 * 它要在不止一个地方用（run_command、未来的其它执行路径）。
 * 内联会漂移。
 */
export function policyWithTemp(
  base: SandboxPolicy,
  tempDir: string | undefined,
): SandboxPolicy {
  if (tempDir === undefined) return base;
  /*
   * 〔为什么合并而不是覆盖〕
   * 调用方可能已经给了额外可写根（例如另一个工具目录）。
   * 覆盖会丢掉它。
   */
  return {
    ...base,
    extraWritableRoots: [...(base.extraWritableRoots ?? []), tempDir],
  };
}
