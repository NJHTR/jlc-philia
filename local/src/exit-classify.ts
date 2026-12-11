/**
 * 三路退出码判定（§17 第 6 步，设计 §9.1）。
 *
 * ══════════════════════════════════════════════════
 * 解决什么问题
 * ══════════════════════════════════════════════════
 *
 * 三种完全不同的失败必须能区分：
 *
 * ```text
 * ① 沙箱坏了      —— 命令根本没跑；重试命令没有意义
 * ② 被沙箱拒绝    —— 命令跑了但被挡；可以升权重试
 * ③ 命令自己失败  —— 沙箱没问题；该看命令的输出
 * ```
 *
 * **混在同一个信号里，上层只能靠文案猜** —— 那是 codex 的路子，
 * 它自己承认不可靠：
 * > We don't have a fully deterministic way to tell if our command
 * > failed because of the sandbox.
 *
 * ══════════════════════════════════════════════════
 * 我们的做法：独立退出码（不是 stderr 猜）
 * ══════════════════════════════════════════════════
 *
 * 沙箱进程（`sandbox/src/main.rs`）的约定：
 *
 * ```text
 * 0     命令成功
 * n     命令自己的退出码
 * 125   沙箱自身失败（SandboxFailed）
 * 126   被沙箱拒绝（SandboxDenied）
 * ```
 *
 * 〔为什么这比 stderr 关键词强〕
 * 应用自己打印 "Access denied" 是**正常输出**，不是沙箱拒绝。
 * 用关键词判断会把这类输出误判成拒绝。
 *
 * ══════════════════════════════════════════════════
 * 三路优先级（第 91 项**重排了顺序**）
 * ══════════════════════════════════════════════════
 *
 * ★★★★★ 旧顺序（**已废弃**）：①退出码 -> ②stderr 前缀 -> ③命令退出码
 * 〔★★★★ 为什么废弃〕退出码与「命令自己的退出码」**是同一个数** ->
 * 把「退出码」放第一位等于**先看一个不可信的信号** ->
 * 用户命令 `exit 126` 被误判成「沙箱拒绝」。
 *
 * ★★★★★ 新顺序：
 * ⓪ 沙箱**故障** stderr 前缀（`jlc-sandbox: `）—— **最强的来源证据**
 * ① 沙箱进程退出码 125/126 —— **但必须有前缀才算数**
 * ② 命令自身退出码
 *
 * 〔为什么 ① 先于 ②〕退出码是**离散的、由我们控制的**信号；
 * 〔★★★★★ 第 91 项反转了这里原来的结论〕
 * **原结论**：「前缀是文本、可能被伪造 -> 离散信号（退出码）优先」。
 * **为什么原结论错**：**退出码同样能被伪造** —— 用户命令 `exit 126` 与
 * 「沙箱拒绝」位数值完全相同 -> 离散信号并不比前缀更可信。
 * **→ 正确判据不是「谁优先」，而是「哪个能证明来源」。**
 * 实测：沙箱失败路径**必然**打印 `jlc-sandbox: `（见 `main.rs` 的 `Err(e)` 分支），
 * 而用户 `exit 125/126` **不会** -> **前缀才是来源证据** -> 前缀优先。
 */

// ── 退出码约定 ──────────────────────────────────────

/** 沙箱自身失败。命令没有运行。 */
export const EXIT_SANDBOX_FAILED = 125;

/** 被沙箱拒绝。命令运行了但被挡。 */
export const EXIT_SANDBOX_DENIED = 126;

/** 沙箱往 stderr 打错误时的前缀（`sandbox/src/main.rs` 实际使用）。 */
/**
 * 沙箱**故障**的前缀（→ `sandbox-failed`）。
 *
 * 〔只认故障，不认诊断〕实测发现的真 bug：第 14 步的 `job-degraded`
 * 诊断也用了 `jlc-sandbox:` 前缀，于是**每一次成功都被判成沙箱失败**。
 * 修法是分两个前缀：故障用这个，诊断用 `SANDBOX_STDERR_NOTE_PREFIX`。
 */
export const SANDBOX_STDERR_PREFIX = 'jlc-sandbox:';

/**
 * ★★★★★ 沙箱**拒绝**的前缀（第 92 项新增）。
 *
 * 〔★★★★ 为什么与下面前缀区分〕
 * · **失败**（`jlc-sandbox:`）-> 沙箱自身出问题 -> 重试/降级/报环境问题
 * · **拒绝**（`jlc-sandbox-denied:`）-> 策略决定 -> 改策略/升权
 * 两者处置**完全不同** -> 必须可区分。
 *
 * 〔★★★ 与 Rust 侧一致〕`sandbox/src/exit_code.rs` 的
 * `SANDBOX_DENIED_PREFIX = "jlc-sandbox-denied: "` ->
 * Rust 的拒绝路径（`main.rs` 的 `REPAIR_REFUSED` / `--check-full-access` 参数错误）
 * 现在打印这个前缀 -> TS 能识别出 `denied`。
 */
export const SANDBOX_DENIED_PREFIX = 'jlc-sandbox-denied:';

/**
 * 沙箱**诊断/警告**的前缀（**不影响分类**）。
 *
 * 〔为什么单独一个前缀〕
 * `job-degraded`、`D2 未应用`、`清理了 N 个残留进程` 都是**正常情况下的提示**，
 * 命令仍然成功。若它们与故障共用前缀，分类就被污染。
 */
export const SANDBOX_STDERR_NOTE_PREFIX = 'jlc-sandbox-note:';

// ── 判定结果 ────────────────────────────────────────

/**
 * 一条命令的最终分类。
 *
 * 〔为什么是这四个〕它们对应四种**处置方式**，不是四个技术原因：
 * · `succeeded`   —— 继续
 * · `denied`      —— 给模型"可以升权重试"的提示
 * · `sandbox-failed` —— 告诉模型"沙箱问题，重试命令没有意义"
 * · `command-failed` —— 把命令输出给模型看
 */
export type ExecClass = 'succeeded' | 'denied' | 'sandbox-failed' | 'command-failed';

export interface Classification {
  class: ExecClass;
  /** 原始退出码（`null` 表示没跑起来）。 */
  exitCode: number | null;
  /**
   * 判定依据 —— 进 trace，供人下钻。
   *
   * 〔为什么要有这个字段〕事后要能回答"为什么这条被判成沙箱失败"。
   * 只给结论不给依据，等于无法复核。
   */
  basis:
    | 'exit-code'
    | 'stderr-prefix'
    | 'exit-code-other'
    | 'no-exit-code'
    /** ★★★★★ 退出码是 125/126 但 **无 stderr 前缀** -> 数字不可信（第 91 项）。 */
    | 'exit-code-ambiguous'
    /** ★★★★★ 有**拒绝**前缀 -> denied（第 92 项）。 */
    | 'stderr-denied-prefix';
}

/** 判定的输入（只取需要的字段，便于测试）。 */
export interface ClassifyInput {
  exitCode: number | null;
  stderr: string;
  /** 是否超时被杀。 */
  timedOut?: boolean;
  /** 是否被外部 abort。 */
  aborted?: boolean;
}

// ── ★★ 判定 ─────────────────────────────────────────

/**
 * 三路判定。
 *
 * 〔顺序（第 91 项调整）〕
 *   ⓪-1 stderr 以**拒绝**前缀开头 → denied（第 92 项新增）
 *   ⓪ stderr 以沙箱前缀开头 → sandbox-failed  **（必须在 125/126 之前）**
 *   ① 退出码 125 但**无前缀** → command-failed（数字不可信，basis=exit-code-ambiguous）
 *   ② 退出码 126 但**无前缀** → command-failed（同理）
 *   ③ 无退出码 → sandbox-failed
 *   ④ 退出码 0 → succeeded
 *   ⑤ 其它 → command-failed
 *
 * 〔★★★★★ 为什么 ⓪ 必须在 ①②③ 之前（第 91 项修的真实缺陷）〕
 * 退出码是**单一整数**，无法表达「谁设的」->
 * 用户命令 `exit 125/126` 与沙箱的 125/126 **数字完全相同**。
 * 旧实现先判数字 -> **用户命令 exit 126 被误判成「被沙箱拒绝」**。
 * **→ 用 stderr 前缀（沙箱失败路径必然打印 `jlc-sandbox: `）区分来源。**
 *
 * 〔注意 ⓪ 的位置〕它在 0 之前。
 * 因为沙箱可能在**命令成功但收尾失败**时返回 0 并打前缀
 * （例如 ACL 撤销失败）—— 那种情况必须报"沙箱问题"而不是"成功"。
 * 〔★★★★ 而且它也在 125/126 之前 —— 那才是第 91 项的核心修复。〕
 */
export function classify(input: ClassifyInput): Classification {
  const { exitCode, stderr } = input;

  // ⓪ ★★★★★ 沙箱内部失败标记（stderr 前缀）—— **必须在 125/126 之前**
  //
  // 〔★★★★★ 为什么必须在前面（第 91 项修的真实缺陷）〕
  // 退出码是**单一整数**，无法表达「谁设的」->
  // 用户命令自己 `exit 125` / `exit 126` 与「沙箱失败」/「沙箱拒绝」**数字完全相同**。
  //
  // 〔★★★★ 旧实现〕先判 `exitCode === 125/126` ->
  // **用户命令 `exit 126` 被直接判成 denied** -> 上层去改策略/降级 -> 而实际只是命令失败。
  //
  // 〔★★★ 为什么 stderr 前缀是**可靠**的判据〕
  // `sandbox/src/main.rs` 的沙箱失败路径**总是**打印 `jlc-sandbox: {e}`：
  // ```rust
  // Err(e) => { eprintln!("jlc-sandbox: {e}"); ExitCode::from(EXIT_SANDBOX_FAILED) }
  // ```
  // -> 「沙箱自己产生 125」**必然**带前缀；「命令自己 exit 125」**不会**带。
  // **-> 用前缀区分来源，而不是靠数字。**
  //
  // 〔★★ 与 Rust 侧 `classify_exit(code, from_sandbox)` 的对应关系〕
  // Rust 侧由**产生退出码的地方**显式传 `from_sandbox`；
  // TS 侧拿不到那个参数 -> 用**可观测的等价信号**（stderr 前缀）推断。
  // **两条路径得到同一个结论。**
  // ⓪-1 ★★★★★ **拒绝**前缀（第 92 项）：必须**先于**失败前缀检查
  //
  // 〔★★★★ 为什么先于失败〕两个前缀不互为前缀（`jlc-sandbox: ` vs
  // `jlc-sandbox-denied: `）-> 技术上顺序无关；但**显式先查拒绝**更清晰，
  // 且防止将来有人把失败前缀改成更宽的形式时把拒绝吞掉。
  if (hasDeniedPrefix(stderr)) {
    return { class: 'denied', exitCode, basis: 'stderr-denied-prefix' };
  }

  // ⓪ **失败**前缀 -> sandbox-failed
  if (hasSandboxPrefix(stderr)) {
    return { class: 'sandbox-failed', exitCode, basis: 'stderr-prefix' };
  }

  // ① 沙箱自身失败（**仅在无前缀时**才靠数字 —— 见下方「保守降级」）
  if (exitCode === EXIT_SANDBOX_FAILED) {
    /*
     * ★★★★★ 走到这里说明：**退出码是 125 但 stderr 无沙箱前缀**。
     *
     * 〔★★★★ 两种可能，无法区分〕
     * · 用户命令自己 `exit 125`
     * · 沙箱失败但**前缀被截断/丢失**（如 stderr 截断、命令自己清空了 stderr）
     *
     * 〔★★★★★ 保守选择：按 **command-failed** 处理〕
     * 理由：「把命令失败误报成沙箱失败」比反过来更危险 ——
     * 前者会让上层以为「沙箱坏了」-> 去降级/重试/改配置，
     * 而实际只是命令自己退出了 125。
     * **-> 宁可漏报沙箱问题，也不误报。**
     *
     * 〔★★★ 但**保留** 125 这个退出码〕调用方仍能看到数字，
     * 结合 `basis: 'exit-code-ambiguous'` 判断「这个 125 不可信」。
     */
    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };
  }

  // ② 被沙箱拒绝（同理：无前缀时不信任数字）
  if (exitCode === EXIT_SANDBOX_DENIED) {
    /*
     * ★★★★★ 与 ① 同理：无前缀的 126 **不可信**。
     *
     * 〔★★★★ 为什么这里也保守〕用户命令 `exit 126` 很常见
     * （例如某些工具用 126 表示「命令不可执行」，与 shell 约定一致）。
     */
    return { class: 'command-failed', exitCode, basis: 'exit-code-ambiguous' };
  }

  // ③ 沙箱**拒绝**的可靠信号（无退出码 126 但 stderr 有前缀已在 ⓪ 处理）——
  // 这里无需再判。

  // ④ 没跑起来（spawn 失败 / 被信号杀）
  if (exitCode === null) {
    /*
     * 〔为什么这里算 sandbox-failed 而不是 command-failed〕
     * `exitCode === null` 意味着**进程没有正常退出** ——
     * 要么 spawn 失败（沙箱 exe 不在、令牌创建失败），
     * 要么被信号杀死（超时/abort）。
     *
     * 这三种都不是"命令自己跑完但返回非零"。
     * 归到 command-failed 会让模型去读一个空的输出找原因。
     */
    return { class: 'sandbox-failed', exitCode: null, basis: 'no-exit-code' };
  }

  // ⑤ 命令成功
  if (exitCode === 0) {
    return { class: 'succeeded', exitCode, basis: 'exit-code' };
  }

  // ⑥ 命令自己失败
  return { class: 'command-failed', exitCode, basis: 'exit-code-other' };
}

/**
 * stderr 是否带沙箱前缀。
 *
 * 〔只在**行首**匹配〕
 * 如果命令自己输出 "... jlc-sandbox: xxx"（在一行中间），
 * 那不是沙箱打的。只看行首能大幅降低误判。
 *
 * 〔为什么要考虑 Windows 的 \r\n〕沙箱用 `eprintln!`，
 * 在 Windows 上输出 `\r\n`。按 `\n` 切之后行尾会有 `\r`。
 */
export function hasSandboxPrefix(stderr: string): boolean {
  if (stderr === '') return false;
  for (const rawLine of stderr.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    /*
     * 〔为什么先排除 note〕
     * 'jlc-sandbox-note:' **以** 'jlc-sandbox' 开头但不以 'jlc-sandbox:' 开头
     * ——（第 6 个字符是 - 不是 :）。所以 startsWith 本来就不会误命中。
     * 这里显式写一句是为了让意图可见，避免将来有人把前缀改成
     * 'jlc-sandbox'（无冒号）时静默出错。
     */
    if (line.startsWith(SANDBOX_STDERR_NOTE_PREFIX)) continue;
    if (line.startsWith(SANDBOX_STDERR_PREFIX)) return true;
  }
  return false;
}

/**
 * ★★★★★ stderr 是否带**拒绝**前缀（第 92 项）。
 *
 * 〔★★★★ 与 [`hasSandboxPrefix`] 的区别〕
 * · 失败前缀 `jlc-sandbox:` -> 沙箱坏了
 * · 拒绝前缀 `jlc-sandbox-denied:` -> 策略拒绝
 * 两者不互为前缀（后者以 `jlc-sandbox-` 开头，不含冒号）->
 * **各自独立匹配，不会互吞**。
 *
 * 〔★★★ 同样只在行首匹配〕理由同 [`hasSandboxPrefix`]。
 */
export function hasDeniedPrefix(stderr: string): boolean {
  for (const line of stderr.split('\n')) {
    if (line.trimStart().startsWith(SANDBOX_DENIED_PREFIX)) return true;
  }
  return false;
}

// ── 给模型看的标记（§8.4） ───────────────────────────

/**
 * 生成给模型的恢复提示。
 *
 * 〔三条标记各自的用途〕
 * · denied       → 告诉它"可以升权重试一次"
 * · sandbox-failed → 告诉它"这是沙箱问题，重试命令没用"
 * · command-failed → 不需要特殊标记，输出本身就是线索
 *
 * 〔为什么保留英文前缀 `[sandbox: …]`〕它可被机器解析（用于分类与统计），
 * 中文部分给人读。DSH 也是这个结构。
 */
export function recoveryHint(cls: ExecClass, mode: string): string {
  switch (cls) {
    case 'denied':
      return (
        `[sandbox: 在 ${mode} 模式下该文件操作被拒]\n` +
        `[sandbox: 可以升权重试 —— 用最窄的充分宽模式加 justification ` +
        `重试这条命令一次；审批会询问用户]`
      );
    case 'sandbox-failed':
      return (
        `[sandbox: 沙箱自身在 ${mode} 模式下失败 —— 命令没有运行；` +
        `这是沙箱问题，不是命令失败]`
      );
    case 'succeeded':
    case 'command-failed':
      /*
       * 〔为什么这两种不加标记〕
       * · 成功：没什么要说的
       * · 命令失败：命令自己的输出就是线索，加标记会分散注意力
       */
      return '';
  }
}

// ── 工具失败码映射 ──────────────────────────────────

/**
 * 把判定结果映射成工具层的 `FailureCode`。
 *
 * 〔为什么要映射〕工具层已经有 `forbidden / transient / invalid` 等码，
 * 上层据此决定"能不能重试"。判定层不该自己发明一套。
 */
export type ToolFailureCode = 'forbidden' | 'transient' | 'invalid' | 'unknown';

export function toToolFailureCode(cls: ExecClass): ToolFailureCode | null {
  switch (cls) {
    case 'succeeded':
      return null;
    case 'denied':
      /*
       * 〔为什么是 forbidden 而不是 transient〕
       * 被拒是**策略决定**，不是暂时故障。重试同样的命令会得到同样结果；
       * 唯一的出路是升权（那是新调用）。
       */
      return 'forbidden';
    case 'sandbox-failed':
      /*
       * 〔为什么是 transient〕
       * 沙箱失败是环境问题（令牌创建失败、exe 不在、任务杀不掉）。
       * 这类问题**可能**是暂时的 —— 但重试命令本身不该由模型决定，
       * 上层可以重试一次。
       */
      return 'transient';
    case 'command-failed':
      /*
       * 〔为什么是 invalid〕
       * 命令自己失败通常意味着参数/环境不对 —— 模型该改命令。
       * 这与 `transient` 的区别是"重试同一条没用"。
       */
      return 'invalid';
  }
}
