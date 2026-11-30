/**
 * 资源配额（§17 第 32 步，设计 §8.1.5 + 实测修正 §8.1.5.1）。
 *
 * ══════════════════════════════════════════════════
 * ★★ 实测结论（本轮补的）
 * ══════════════════════════════════════════════════
 *
 * §21.3 已证明：嵌套 Job 下 `KILL_ON_JOB_CLOSE` / `TerminateJobObject`
 * **都失效**。于是 §8.1.5 推断「配额可能同样无效」。
 *
 * **实测推翻了这个推断**（`probe_job_quota.rs`，嵌套场景）：
 *
 * ```text
 * ACTIVE_PROCESS = 1  → 第 2 次 Assign 返回 1816 ERROR_NOT_ENOUGH_QUOTA   ★ 有效
 * PROCESS_MEMORY = 32MB，子进程分配 256MB
 *   → 峰值卡在 32.0 MB，异常退出        ★ 有效
 * 对照组（不限额，同样分配）
 *   → 峰值 331.2 MB，正常退出 0         ★ 证明分配本身没问题
 * ```
 *
 * **〔为什么生命周期无效而配额有效〕**
 * 两者在内核里是**不同的检查路径**：
 *   · 生命周期：由**拥有该 Job 的那一层**负责（嵌套时外层拥有）→ 内层无效
 *   · 配额：由**进程创建/分配时**检查当前 Job 的计数 → 每一层各自有效
 *
 * **所以：Job 杀不掉 ≠ Job 配额无效。**
 *
 * ══════════════════════════════════════════════════
 * 本模块做什么
 * ══════════════════════════════════════════════════
 *
 * ① 表达配额（`ResourceLimits`）
 * ② 校验（拒绝明显不合理的值）
 * ③ **如实报告**哪些配额能强制、哪些不能
 *
 * 〔为什么不直接在 TS 里调 SetInformationJobObject〕
 * `local/` 是跨平台 TS，没有 native 绑定。
 * 配额由**沙箱 exe**（Rust）负责设置 —— 本模块只表达与校验。
 */

// ── ★ 配额的形状 ─────────────────────────────────────

/**
 * 资源上限。
 *
 * 〔为什么全是可选〕
 * 不同部署关心的配额不同：CI 关心 CPU 时间，交互式关心内存。
 * **不设 = 不限制**（而不是 0 = 不限制 —— 那会让"我设了 0"含义模糊）。
 */
export interface ResourceLimits {
  /**
   * 同时存活的进程数上限（`ACTIVE_PROCESS`）。
   *
   * 〔实测〕嵌套 Job 下**有效**（第 2 次 Assign 返回 1816）。
   */
  maxProcesses?: number;
  /**
   * 单进程内存上限（字节，`PROCESS_MEMORY`）。
   *
   * 〔实测〕嵌套 Job 下**有效**（峰值卡在限额）。
   *
   * 〔为什么用字节而不是 MB〕与 Win32 API 一致；换算交给调用方，
   * 免得"MB 是 1000 还是 1024"这种歧义。
   */
  maxProcessMemoryBytes?: number;
  /**
   * 整个 Job 的内存上限（字节，`JOB_MEMORY`）。
   *
   * 〔与 maxProcessMemoryBytes 的区别〕
   * 前者限制**单个**进程；后者限制**所有进程之和**。
   * 都设时以更严的为准（内核各自检查）。
   */
  maxJobMemoryBytes?: number;
  /**
   * 单进程 CPU 时间上限（毫秒）。
   *
   * 〔★ 未实测〕`PerJobUserTimeLimit` / `PerProcessUserTimeLimit`
   * 在嵌套下的有效性**没有测过**。
   * 所以本字段标为"表达存在，强制未验证"。
   */
  maxCpuTimeMs?: number;
  /**
   * 单条命令的墙钟超时（毫秒）。
   *
   * 〔为什么这个不在 Job 里〕
   * 它由 `execConfined` 的定时器实现（已有）。
   * 列在这里是为了让"资源限制"在一个地方表达完整。
   *
   * 〔★ 已实现〕这一条**确实被强制**（`DEFAULT_TIMEOUT_MS`）。
   */
  maxWallClockMs?: number;
}

// ── ★★ 强制能力 ─────────────────────────────────────

/**
 * 某项配额在当前后端下能否强制。
 */
export type QuotaEnforcement = 'enforced' | 'not-enforced' | 'unknown';

export interface QuotaStatus {
  /** 哪一项。 */
  name: keyof ResourceLimits;
  /** 强制能力。 */
  enforcement: QuotaEnforcement;
  /** 为什么。 */
  note: string;
}

/**
 * ★★ 判定各项配额的强制能力。
 *
 * 〔为什么按后端区分〕
 * - `windows-restricted-token`：沙箱 exe 建 Job → 实测有效
 * - 没有后端：根本没有 Job → 不强制
 * - macOS/Linux：未实现
 */
export function quotaStatus(
  limits: ResourceLimits,
  backend: string,
): readonly QuotaStatus[] {
  const out: QuotaStatus[] = [];

  const windowsJob = backend === 'windows-restricted-token';

  /*
   * 〔为什么把 note 写这么细〕
   * "不强制"如果只说一句，运维会以为"设了就是有"。
   * 必须说清是"没实现"还是"实测无效"。
   */

  if (limits.maxProcesses !== undefined) {
    out.push({
      name: 'maxProcesses',
      enforcement: windowsJob ? 'enforced' : 'not-enforced',
      note: windowsJob
        ? 'ACTIVE_PROCESS：嵌套 Job 下实测有效（第 2 次 Assign → 1816）'
        : `后端 ${backend} 没有 Job Object，无法强制`,
    });
  }

  if (limits.maxProcessMemoryBytes !== undefined) {
    out.push({
      name: 'maxProcessMemoryBytes',
      enforcement: windowsJob ? 'enforced' : 'not-enforced',
      note: windowsJob
        ? 'PROCESS_MEMORY：嵌套 Job 下实测有效（峰值卡在限额，有对照组）'
        : `后端 ${backend} 没有 Job Object，无法强制`,
    });
  }

  if (limits.maxJobMemoryBytes !== undefined) {
    /*
     * ★ 第 43 步：**已实测有效**。
     *
     * 实测：JOB_MEMORY = 64 MB，2 个进程各分配 ~100 MB
     *   → Job 峰值卡在 64.5 MB，两个进程退出码 0xFFFF0000。
     *
     * 〔此前标 unknown 的理由已消失〕
     * 之前只测了 PROCESS_MEMORY，没有单独测 JOB_MEMORY ——
     * 那时"同族不等于同一个"是对的顾虑。现在测过了。
     */
    out.push({
      name: 'maxJobMemoryBytes',
      enforcement: windowsJob ? 'enforced' : 'not-enforced',
      note: windowsJob
        ? 'JOB_MEMORY：嵌套 Job 下实测有效（峰值卡在限额，两进程均被杀）'
        : `后端 ${backend} 没有 Job Object，无法强制`,
    });
  }

  if (limits.maxCpuTimeMs !== undefined) {
    /*
     * ★ 第 43 步：**已实测有效**。
     *
     * 实测：PerJobUserTimeLimit = 2 秒，子进程忙循环 60 秒
     *   → 实际 2.6 秒就结束（退出码 0xC0000004 / STATUS_CONTROL_C_EXIT 族）。
     *
     * 〔注意：这个限制不受 windowsJob 影响〕
     * 实测是在**本进程已在外部 Job 内**（嵌套）的条件下做的 ——
     * 所以嵌套下也有效。而没有 Job Object 的后端当然没有这个能力。
     */
    out.push({
      name: 'maxCpuTimeMs',
      enforcement: windowsJob ? 'enforced' : 'not-enforced',
      note: windowsJob
        ? 'PerJobUserTimeLimit：嵌套 Job 下实测有效（2s 限额下 2.6s 结束）'
        : `后端 ${backend} 没有 Job Object，无法强制`,
    });
  }

  if (limits.maxWallClockMs !== undefined) {
    out.push({
      name: 'maxWallClockMs',
      enforcement: 'enforced',
      note: '由 execConfined 的定时器实现（不依赖 Job）',
    });
  }

  return out;
}

// ── ★ 校验 ───────────────────────────────────────────

/**
 * 校验配额值的合理性。
 *
 * 〔返回什么〕第一个问题的描述，或 `null` 表示没问题。
 *
 * 〔为什么做这个校验〕
 * 配额是**安全边界**：一个荒唐的值（0 / 负数 / 超出系统上限）会让
 * 沙箱要么完全不可用，要么形同虚设。**必须在配置时就拒绝。**
 */
export function validateLimits(limits: ResourceLimits): string | null {
  const p = limits.maxProcesses;
  if (p !== undefined) {
    if (!Number.isInteger(p)) return `maxProcesses 必须是整数（实际 ${String(p)}）`;
    /*
     * 〔为什么 0 也不行〕
     * `ACTIVE_PROCESS = 0` 在 Win32 里表示"不限制" ——
     * 而用户写 0 很可能想说"一个都不许"。
     * 语义歧义 → 拒绝，让用户显式不设。
     */
    if (p < 1) return `maxProcesses 必须 ≥ 1（0 在 Win32 里表示"不限制"，语义歧义）`;
    if (p > 65_536) return `maxProcesses 超出合理范围（${String(p)} > 65536）`;
  }

  for (const key of ['maxProcessMemoryBytes', 'maxJobMemoryBytes'] as const) {
    const v = limits[key];
    if (v === undefined) continue;
    if (!Number.isInteger(v)) return `${key} 必须是整数`;
    if (v < 1024 * 1024) {
      return `${key} 至少要 1 MiB（实际 ${String(v)} 字节）—— 更小的限制连进程启动都做不到`;
    }
    /*
     * 〔为什么上限设 1 TiB〕
     * Win32 的 `usize` 能表达更大，但超过物理内存的限制没有意义，
     * 而"我设了 100 TiB"会让运维误以为有保护。
     */
    if (v > 1024 ** 4) return `${key} 超出合理范围（${String(v)} > 1 TiB）`;
  }

  const cpu = limits.maxCpuTimeMs;
  if (cpu !== undefined) {
    if (!Number.isInteger(cpu)) return 'maxCpuTimeMs 必须是整数';
    if (cpu < 100) return `maxCpuTimeMs 至少 100 ms（实际 ${String(cpu)}）`;
  }

  const wall = limits.maxWallClockMs;
  if (wall !== undefined) {
    if (!Number.isInteger(wall)) return 'maxWallClockMs 必须是整数';
    if (wall < 100) return `maxWallClockMs 至少 100 ms（实际 ${String(wall)}）`;
  }

  /*
   * 〔跨字段检查〕进程内存上限不应大于 Job 内存上限
   * —— 否则前者永远先触发，后者形同虚设。
   */
  const pm = limits.maxProcessMemoryBytes;
  const jm = limits.maxJobMemoryBytes;
  if (pm !== undefined && jm !== undefined && pm > jm) {
    return `maxProcessMemoryBytes(${String(pm)}) 大于 maxJobMemoryBytes(${String(jm)}) —— 后者永远不会生效`;
  }

  return null;
}

// ── ★ 报告 ───────────────────────────────────────────

/**
 * 把配额状态渲染成诊断行（进 trace / 日志）。
 */
export function describeQuotas(status: readonly QuotaStatus[]): string {
  if (status.length === 0) return '配额：未设置';
  const parts = status.map((s) => {
    const mark =
      s.enforcement === 'enforced'
        ? '✓'
        : s.enforcement === 'not-enforced'
          ? '✗'
          : '?';
    return `${mark} ${s.name}`;
  });
  return `配额：${parts.join('  ')}`;
}

/**
 * 未被强制或未知的配额 —— 需要告知模型的那些。
 *
 * 〔为什么单独一个函数〕
 * 上层要决定"要不要在 hint 里提"。
 * 全部强制时不该刷屏；有缺口时必须说。
 */
export function unenforcedQuotas(
  status: readonly QuotaStatus[],
): readonly QuotaStatus[] {
  return status.filter((s) => s.enforcement !== 'enforced');
}

/**
 * 配额缺口的提示文本。
 *
 * 〔为什么要告诉模型〕
 * 若它以为有内存上限，会在分配失败时误判原因；
 * 若它以为没有进程数上限，会开太多子进程然后神秘失败。
 */
export function unenforcedQuotaHint(status: readonly QuotaStatus[]): string {
  const gaps = unenforcedQuotas(status);
  if (gaps.length === 0) return '';
  const items = gaps.map((g) => `${g.name}(${g.enforcement === 'unknown' ? '未验证' : '未强制'})`);
  return `[sandbox: 以下配额**未生效**：${items.join('、')} —— 不要依赖它们做边界]`;
}

/**
 * 默认配额：**全不设**。
 *
 * 〔为什么不给默认值〕
 * 合理的配额取决于工作负载（`npm install` 与 `grep` 差几个数量级）。
 * 给一个拍脑袋的默认会让人以为"有保护"。
 *
 * 〔但超时是例外〕
 * `maxWallClockMs` 有默认（`DEFAULT_TIMEOUT_MS`），因为"命令卡死"
 * 是**无条件的错误**，与工作负载无关。
 */
export const DEFAULT_LIMITS: ResourceLimits = {};
