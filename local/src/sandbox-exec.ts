/**
 * 执行层（§17 第 2 步）。
 *
 * ══════════════════════════════════════════════════
 * 这一层做什么
 * ══════════════════════════════════════════════════
 *
 * 接 seam 层产出的 `ConfinedCommand`，真正 spawn 它，并负责：
 *   · stdio（只继承/接管标准三句柄）
 *   · 超时（内核强制，不是"希望它自己退出"）
 *   · 输出截断（**边读边截断**，不缓全量）
 *   · 退出码（原样带出，不改判）
 *   · PID 树清理（因为 Job Object 在嵌套下失效，§21.3）
 *
 * ══════════════════════════════════════════════════
 * 三条硬要求（都有实测依据）
 * ══════════════════════════════════════════════════
 *
 * ① **边读边截断**（§13.2）
 *    设计原话："输出流式截断 —— 不用缓全量再截"。
 *    理由：agent 可能 `cat` 一个 500MB 文件，缓全量会 OOM。
 *
 * ② **超时必须真杀进程**，不是只停止读
 *    否则进程还在跑，继续占 CPU / 写文件。
 *
 * ③ **PID 树兜底清理**
 *    实测（§21.3）：宿主在 Job 内时，`TerminateJobObject` 与
 *    `KILL_ON_JOB_CLOSE` **返回成功但杀不掉**。
 *    所以不能只靠 Job，必须记 PID 并在超时/结束时按树清理。
 *
 * ══════════════════════════════════════════════════
 * 不改判原则
 * ══════════════════════════════════════════════════
 *
 * 退出码原样带出。**不在这一层判断"是不是沙箱拒绝"** ——
 * 那是 §9.1 的三路判定，属于上层。这一层只报告事实。
 */

import { spawn } from 'node:child_process';
import {
  DEFAULT_ENV_POLICY,
  buildEnv,
  type EnvPolicy,
} from './env-policy.js';
import {
  classify,
  recoveryHint,
  type Classification,
  type ExecClass,
} from './exit-classify.js';
import {
  checkNetwork,
  unenforcedNetworkHint,
} from './network-policy.js';

import { DEFAULT_NETWORK, type ConfinedCommand } from './sandbox-seam.js';

// ── 上限 ────────────────────────────────────────────

/** stdout 上限（§12.2）。 */
export const MAX_STDOUT_BYTES = 20 * 1024;
/** stderr 上限（§12.2）。 */
export const MAX_STDERR_BYTES = 8 * 1024;
/** 命令执行时间上限（§12.2）。 */
export const DEFAULT_TIMEOUT_MS = 120_000;

// ── 结果 ────────────────────────────────────────────

/** 一条命令执行完的事实。**不做任何判定**，只报告。 */
export interface ExecResult {
  /** 退出码。`null` 表示进程被信号杀掉或没跑起来。 */
  exitCode: number | null;
  /** 杀进程的信号（POSIX 才有；Windows 通常 null）。 */
  signal: string | null;
  /** 已截断的 stdout。 */
  stdout: string;
  /** 已截断的 stderr。 */
  stderr: string;
  /** stdout 是否被截断。 */
  stdoutTruncated: boolean;
  /** stderr 是否被截断。 */
  stderrTruncated: boolean;
  /** 是否因超时被杀。 */
  timedOut: boolean;
  /** 是否因外部 abort 被杀。 */
  aborted: boolean;
  /** 端到端耗时。 */
  durationMs: number;
  /**
   * 输出里是否检测到二进制内容（NUL 字节）。
   *
   * 〔为什么要这个标记〕§3.4：「检测到 NUL 字节 → 不按文本返回」。
   * 但我们不在这里改输出 —— 只标记，让上层决定怎么呈现。
   */
  binaryOutput: boolean;

  /**
   * ★ 第 19 步：四分类（§9.1）。
   *
   * 〔为什么必须有这个字段〕
   * 实测（probe-class-gap.cjs）：写工作区外时 Node 抛 EPERM → 退出码 1。
   * 只给 exitCode=1 的话，上层无法区分「命令自己失败」与「被沙箱拒绝」。
   * 前者该看输出，后者该升权 —— **处置完全不同**。
   */
  class: ExecClass;
  /** 判定依据（进 trace，供人下钻）。 */
  basis: Classification['basis'];
  /**
   * 给模型的恢复提示（§8.4）。
   *
   * 〔为什么在这里生成而不是让上层的工具层生成〕
   * 它需要 mode 与分类两个事实 —— 这里两者都有。
   * 若放到上层，上一层要再传一遍 mode，多一次出错机会。
   */
  hint: string;
}

export interface ExecOptions {
  timeoutMs?: number;
  /** 外部取消信号。 */
  signal?: AbortSignal;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  /**
   * 环境变量策略（§11）。默认 `DEFAULT_ENV_POLICY`（core + 默认排除）。
   *
   * 〔为什么默认是裁剪而不是全继承〕
   * 实测（probe-env-gap.cjs）：注入 ANT_API_TOKEN 后，沙箱内命令**直接读到**
   * "sk-probe-1234567890abcdef"。而本机 ~/.claude/settings.json 里就有真 token ——
   * 任何命令跑一次 `env` 就能拿到。
   *
   * 〔为什么不给"全继承"选项〕
   * 需要某个变量时用 `set` 显式给 —— 那是**有意为之**，不是"顺手继承"。
   */
  envPolicy?: EnvPolicy;
  /**
   * ★ 第 31 步：当前进程是否已提权。
   *
   * 〔为什么需要〕WFP 过滤器安装实测需要管理员（§8.2.1）。
   * 提权与未提权的网络强制能力不同。
   *
   * 〔不给时按 false〕—— 未提权是默认状态。
   */
  elevated?: boolean;
}

// ── 截断 ────────────────────────────────────────────

/**
 * 按字节上限截断一段 Buffer，返回文本 + 是否截断。
 *
 * 〔为什么按字节而不是字符〕上限是按字节定的（20 KB）。
 * 按字符截会把中文算成一个字符 1 字节，实际写入 3 倍字节。
 *
 * 〔为什么在末尾保留"被截断"的痕迹〕
 * 调用方要能告诉模型"还有更多"。**静默丢弃是最坏的做法** ——
 * 模型会以为输出就这么多，然后基于不完整信息下结论。
 */
export function truncate(
  buf: Buffer,
  limit: number,
): { text: string; truncated: boolean } {
  if (buf.length <= limit) {
    return { text: buf.toString('utf8'), truncated: false };
  }
  /*
   * 截断点可能落在多字节字符中间。
   * UTF-8 的续字节以 10xxxxxx 开头 —— 从截断点往回退到字符边界，
   * 否则 toString 会产出 U+FFFD（替换符），看起来像乱码。
   */
  let end = limit;
  while (end > 0) {
    const byte = buf[end];
    if (byte === undefined) break;
    if ((byte & 0b1100_0000) !== 0b1000_0000) break; // 不是续字节 → 是边界
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

/** 检查是否含 NUL 字节（二进制信号）。 */
export function looksBinary(buf: Buffer): boolean {
  return buf.includes(0);
}

// ── 执行 ────────────────────────────────────────────

/**
 * 执行一条已被沙箱包装的命令。
 *
 * 〔与 seam 的边界〕`cmd` 里已经有 program/args/env/cwd，
 * 这一层**不再做任何策略判断**。它只管"怎么跑"。
 */
export function execConfined(
  cmd: ConfinedCommand,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOut = opts.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  const maxErr = opts.maxStderrBytes ?? MAX_STDERR_BYTES;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    /*
     * ★ 第 18 步：裁剪环境变量（§11）。
     *
     * 〔为什么在这里而不是调用方〕
     * execConfined 是所有命令的**唯一出口** —— 放这里不会漏。
     * 调用方（工具层/编排层）不需要知道凭证规则。
     *
     * 〔实测（probe-env-gap.cjs）〕
     * 接 env-policy 之前：注入 ANT_API_TOKEN 后，沙箱内命令读到明文。
     * 接之后：应该只剩 core 白名单里的变量。
     */
    const policy = opts.envPolicy ?? DEFAULT_ENV_POLICY;
    const envResult = buildEnv(cmd.env, policy);
    const sanitizedEnv = envResult.env;

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let outTruncated = false;
    let errTruncated = false;

    /*
     * 〔为什么用 spawn 而不是 exec〕
     * `exec` 会缓全量输出到内存再回调 —— 正是 §13.2 禁止的做法。
     * `spawn` 流式给 chunk，我们可以边读边丢。
     */
    const child = spawn(cmd.program, [...cmd.args], {
      cwd: cmd.cwd,
      env: sanitizedEnv,
      /*
       * 〔为什么 stdio 用 pipe〕需要边读边截断。
       * 但只接管标准三句柄 —— 不额外开任何管道（避免 zshrc 之类的注入面）。
       */
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    /** 收集一块，超限就丢弃但记住"截过"。 */
    /*
     * 〔这里原来有个真 bug〕
     * 旧实现**无条件 push 整个 chunk**，只在返回值里标记"超了"。
     * 于是缓冲区会一直增长到完整输出大小，真正的截断靠最后的
     * truncate() 兜住 —— 那是"**先缓全量再截**"，
     * 正是设计 §13.2 明确禁止的做法：
     *   "输出流式截断 —— 不用缓全量再截"。
     *
     * 后果：agent 跑 `cat 500MB-file` 会先把 500MB 读进内存。
     *
     * 〔修法〕超过上限的部分**直接丢弃**，只保留 limit 以内的字节。
     * 这样内存占用被硬性限制在 limit，与"边读边截断"一致。
     */
    const collect = (
      chunk: Buffer,
      chunks: Buffer[],
      bytesSoFar: number,
      limit: number,
    ): { bytes: number; truncated: boolean } => {
      if (bytesSoFar >= limit) {
        // 已经满了：整块丢弃，不增长内存
        return { bytes: bytesSoFar, truncated: true };
      }
      const room = limit - bytesSoFar;
      if (chunk.length <= room) {
        chunks.push(chunk);
        return { bytes: bytesSoFar + chunk.length, truncated: false };
      }
      // 只保留装得下的部分，其余丢弃
      chunks.push(chunk.subarray(0, room));
      return { bytes: limit, truncated: true };
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      const r = collect(chunk, outChunks, outBytes, maxOut);
      outBytes = r.bytes;
      if (r.truncated) outTruncated = true;
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const r = collect(chunk, errChunks, errBytes, maxErr);
      errBytes = r.bytes;
      if (r.truncated) errTruncated = true;
    });

    let timedOut = false;
    let aborted = false;
    let settled = false;

    /**
     * 结算。**只有它能 resolve 这个 Promise。**
     *
     * 〔为什么集中在一处〕如果多处各自 resolve，很容易出现
     * "迟到的 close 事件覆盖了兜底结果"。用 settled 做一次性门闩。
     */
    const finish = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleTimer !== null) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      opts.signal?.removeEventListener('abort', onAbort);

      const outBuf = Buffer.concat(outChunks);
      const errBuf = Buffer.concat(errChunks);

      const out = truncate(outBuf, maxOut);
      const err = truncate(errBuf, maxErr);

      /*
       * ★ 第 19 步：三路判定（§9.1）。
       *
       * 〔为什么用 err.text 而不是 errBuf〕
       * 判定只看行首前缀，截断后的文本足够；
       * 用完整 Buffer 反而会因为我们没转成字符串而多做一次转换。
       *
       * 〔为什么放在 resolve 之前〕
       * 它决定 hint，而 hint 与 class 必须同源 —— 分开算会漂移。
       */
      const cls = classify({ exitCode, stderr: err.text, timedOut, aborted });
      const hintBase = recoveryHint(cls.class, cmd.mode);

      /*
       * ★ 第 31 步：网络策略是否被强制。
       *
       * 〔为什么必须告诉模型〕
       * 若它以为网络被隔离，它会把"连接失败"归因于沙箱 ——
       * 而实际可能是别的错。反过来也危险：它可能以为自己不能联网，
       * 而实际上能。
       */
      const netPolicy = cmd.network ?? DEFAULT_NETWORK;
      const netVerdict = checkNetwork(netPolicy, cmd.backend, opts.elevated === true);
      const netHint = unenforcedNetworkHint(netVerdict);
      const hint = [hintBase, netHint].filter((s) => s !== '').join('\n');

      resolve({
        exitCode,
        signal,
        stdout: out.text,
        stderr: err.text,
        stdoutTruncated: out.truncated || outTruncated,
        stderrTruncated: err.truncated || errTruncated,
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
        binaryOutput: looksBinary(outBuf) || looksBinary(errBuf),
        class: cls.class,
        basis: cls.basis,
        hint,
      });
    };

    /**
     * 〔杀后兜底〕杀掉进程后，若宽限期内没收到 'close'，也要结算。
     *
     * 〔为什么必须有〕破坏验证暴露：killTree 一旦失效
     * （taskkill 不可用、权限不足、进程脱离进程树），
     * 只靠 'close' 事件会让 Promise **永远挂住**。
     * 挂住的 Promise 比抛错更糟 —— 调用方既拿不到结果，也没有错误可处理。
     *
     * 〔宽限期 2 秒〕足够让正常进程完成退出，又不至于让调用方等太久。
     * 它只在"杀不掉"的异常路径上生效。
     */
    const KILL_GRACE_MS = 2000;
    let settleTimer: NodeJS.Timeout | null = null;
    const scheduleSettleAfterKill = (): void => {
      if (settleTimer !== null) return;
      settleTimer = setTimeout(() => {
        finish(null, null);
      }, KILL_GRACE_MS);
    };

    /** 杀进程树。 */
    const killTree = (): void => {
      if (child.pid === undefined) return;
      if (process.platform === 'win32') {
        /*
         * 〔为什么用 taskkill /T /F 而不是 child.kill()〕
         * child.kill() 只杀直接子进程。agent 可能跑 `node server.js &`，
         * 孙进程会留下来。/T 杀整棵树，/F 强制。
         *
         * 〔为什么不用 Job Object〕实测（§21.3）：宿主已把进程树放进 Job 时，
         * 内层 Job 的 Terminate 与 KILL_ON_JOB_CLOSE **返回成功但杀不掉**。
         * 所以这里走 PID 树兜底。
         */
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        });
      } else {
        // POSIX：负 pid = 整个进程组
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* 已经退出 */
          }
        }
      }
    };

    /**
     * 〔顺序很重要〕先安排兜底，再尝试杀。
     *
     * 如果反过来（或把兜底塞进 killTree 里），killTree 一旦失效
     * 就等于没有兜底 —— 破坏验证证明过这一点：
     * 删掉 killTree() 那一行后，Promise 永远挂住，测试直接卡死。
     */
    const timer = setTimeout(() => {
      timedOut = true;
      scheduleSettleAfterKill();
      killTree();
    }, timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      scheduleSettleAfterKill();
      killTree();
    };
    if (opts.signal?.aborted === true) {
      aborted = true;
      scheduleSettleAfterKill();
      killTree();
    } else {
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', () => {
      // spawn 本身失败（ENOENT 等）：没有退出码
      finish(null, null);
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}
