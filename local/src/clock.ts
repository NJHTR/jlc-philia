/**
 * 时间抽象：可插拔的时钟 + 单调分配器。
 *
 * 〔为什么需要这个模块〕
 * 判据 6「一切留痕」要求日志**可重放**。如果时间戳来自墙上时钟，
 * 系统时钟回拨会让「后写的事件时间戳更早」—— 排序错乱，重放结果不一致。
 *
 * 所以需要两样东西：
 *   ① 可插拔的时钟（测试要固定时钟，审计要真实时钟）
 *   ② **单调分配器**（保证同一进程内分配出的时间戳永不倒退）
 *
 * 〔源码依据〕
 *   codex:codex-rs/core/src/current_time.rs:18
 *     pub trait TimeProvider {
 *         fn current_time(&self, thread_id: ThreadId) -> Result<DateTime<Utc>>;
 *         fn sleep(&self, thread_id: ThreadId, duration: Duration) -> SleepFuture<'_>;
 *     }
 *     —— 带 thread_id 说明每股线程可以有独立的时间视图；
 *        sleep 可被 drop 取消。
 *
 *   codex:codex-rs/core/src/current_time.rs:28   SystemTimeProvider（真实实现）
 *   codex:codex-rs/core/src/current_time.rs:43   resolve_time_provider（fail closed）
 *   codex:codex-rs/core/src/config/mod.rs:1451   clock_source 配置项
 *   codex:codex-rs/core/src/observation_clock.rs:20
 *     let time = self.last_assigned_ms.unwrap_or(wall_clock_ms).max(wall_clock_ms);
 *     —— 取 max(上次分配, 墙上时钟)：即使时钟回拨，分配值仍单调递增。
 *   codex:codex-rs/core/src/observation_clock.rs:11   restore（从历史恢复水位）
 */

// ── 时钟来源 ──────────────────────────────────────

/**
 * 时钟来源。
 *
 * 〔为什么不照抄 codex 的 `CurrentTimeSource { System, External }`〕
 * 我方多一个 `Fixed` —— 测试需要固定时钟，而 codex 用 trait 注入解决。
 * 两者等价，但我方把「测试模式」显式化，避免测试代码各处手写假时钟。
 *
 * 对应 `codex:codex-rs/core/src/config/mod.rs:1451`。
 */
export type ClockSource = 'system' | 'external' | 'fixed';

/**
 * 时间提供者。
 *
 * 〔为什么没有 sleep 方法〕
 * codex 的 trait 有 `sleep`，因为它要支持「可取消的等待」。
 * 我方用 `AbortSignal` + `setTimeout` 已经覆盖了这个需求，
 * 再包一层只会多一跳。所以只保留 `now()`。
 *
 * 〔为什么带 agentId〕
 * 照 codex 的 `thread_id`：不同 agent 可以有独立时间视图
 * （例如回溯重放时，某个 agent 看到的「现在」是历史某刻）。
 * 当前实现忽略它，但签名保留 —— 将来做重放时不用改接口。
 *
 * INCONCLUSIVE（I37）：agentId 是否真的需要独立时间视图，
 * 本轮推不出（没有重放场景）。保留签名，实现忽略。
 */
export interface TimeProvider {
  /** 读当前时间（epoch ms）。 */
  now(agentId?: string): number;
}

/** 真实系统时钟。对应 `codex:codex-rs/core/src/current_time.rs:28`。 */
export class SystemClock implements TimeProvider {
  /**
   * {@inheritDoc TimeProvider.now}
   *
   * 〔为什么接 agentId 却不用〕
   * codex 的 SystemTimeProvider 也是这样（`fn current_time(&self, _thread_id: ThreadId)`）——
   * 签名保留是为了接口一致，实现忽略参数。
   */
  now(_agentId?: string): number {
    return Date.now();
  }
}

/** 固定时钟（测试用）。 */
export class FixedClock implements TimeProvider {
  private current: number;

  constructor(startMs = 0) {
    this.current = startMs;
  }

  now(): number {
    return this.current;
  }

  /** 手动推进。 */
  advance(ms: number): void {
    this.current += ms;
  }

  /** 手动设置（可用于模拟时钟回拨）。 */
  set(ms: number): void {
    this.current = ms;
  }
}

// ── fail closed 解析 ──────────────────────────────

/**
 * 解析时钟来源。
 *
 * 〔★★★ fail closed〕
 * 配置要求 `external` 但没提供外部时钟 → **报错，不静默降级成 system**。
 *
 * 这是 codex 的做法（`codex:codex-rs/core/src/current_time.rs:43`）：
 *   CurrentTimeSource::External => external_provider.ok_or_else(|| anyhow!(
 *       "clock_source is external, but no external current-time provider is available"))
 *
 * 〔为什么不能降级〕
 * 「以为在用外部时钟，实际在用系统时钟」是最坏的失败模式：
 * 测试以为自己控制了时间，实际没有 —— 于是测试通过但生产有问题。
 * 静默降级会把「配置错误」变成「隐藏的行为差异」。
 */
export function resolveClock(
  source: ClockSource,
  external?: TimeProvider,
  fixed?: TimeProvider,
): TimeProvider {
  switch (source) {
    case 'system':
      return new SystemClock();
    case 'external':
      if (external === undefined) {
        throw new Error(
          'clock source 是 external，但没有提供外部时钟 —— fail closed（不降级成 system）',
        );
      }
      return external;
    case 'fixed':
      if (fixed === undefined) {
        throw new Error(
          'clock source 是 fixed，但没有提供固定时钟 —— fail closed（不降级成 system）',
        );
      }
      return fixed;
  }
}

// ── 单调分配器 ────────────────────────────────────

/**
 * 单调时间分配器。
 *
 * 〔核心只有一行〕
 *   time = max(上次分配, 墙上时钟)
 *
 * 效果：即使系统时钟回拨，分配出的时间戳仍单调递增。
 * 照 `codex:codex-rs/core/src/observation_clock.rs:20`。
 *
 * 〔为什么要包一层而不是直接用 clock.now()〕
 * clock.now() 给的是「墙上时间」，可能倒退。
 * 分配器给的是「可排序的时间」，永不倒退。
 * 留痕需要后者，展示需要前者。
 */
export class ObservationClock {
  private lastAssignedMs: number | undefined;

  /**
   * 分配一个单调递增的时间戳。
   *
   * @param provider 时钟来源（墙上时间）。
   * @param agentId 可选，照 codex 的 thread_id。
   */
  now(provider: TimeProvider, agentId?: string): number {
    return this.observe(provider.now(agentId));
  }

  /**
   * 观察一个墙上时间，返回分配值。
   *
   * 这是核心：`max(上次分配, 墙上)`。
   */
  observe(wallClockMs: number): number {
    const time = this.lastAssignedMs === undefined
      ? wallClockMs
      : Math.max(this.lastAssignedMs, wallClockMs);
    this.lastAssignedMs = time;
    return time;
  }

  /** 当前水位（分配过的最大值）；从未分配则为 undefined。 */
  floorMs(): number | undefined {
    return this.lastAssignedMs;
  }

  /**
   * 从历史恢复水位。
   *
   * 〔为什么必须有〕重启后分配器从 undefined 开始。
   * 如果历史里最大的时间戳是 1000，而重启后墙上时钟是 900（回拨），
   * 不恢复水位就会分配 900 —— 比历史记录还早，日志乱序。
   *
   * 照 `codex:codex-rs/core/src/observation_clock.rs:11`（restore）：
   *   从历史里找最大时间戳做 floor，然后 observe(floor)。
   *
   * @param historicalMs 历史里所有时间戳（会取最大值）。
   */
  restore(historicalMs: readonly number[]): void {
    let floor: number | undefined;
    for (const ms of historicalMs) {
      if (!Number.isFinite(ms)) continue;
      if (floor === undefined || ms > floor) floor = ms;
    }
    if (floor !== undefined) this.observe(floor);
  }

  /** 清空（测试用）。 */
  reset(): void {
    this.lastAssignedMs = undefined;
  }
}

// ── 默认实例 ──────────────────────────────────────

/**
 * 进程级默认时钟（系统时钟）。
 *
 * 〔为什么不直接 export new SystemClock()〕
 * 导出实例会让「全局可变状态」变得诱人（比如某处偷偷换掉它）。
 * 这里导出的是工厂函数，调用方每次拿到新实例 —— 只是无状态的包装，代价可忽略。
 */
export function defaultClock(): TimeProvider {
  return new SystemClock();
}
