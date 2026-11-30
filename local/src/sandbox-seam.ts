/**
 * 沙箱 seam 抽象（§17 第 1 步）。
 *
 * ══════════════════════════════════════════════════
 * 这一层做什么，不做什么
 * ══════════════════════════════════════════════════
 *
 * **只做包装**：`confine(argv, policy)` 返回一条**新的 argv**，
 * **不执行**。执行属于第 1 层（`spawn`）。
 *
 * 〔为什么必须这样切〕照 DSH 的 seam（`dsh-sandbox`）：
 *   "confine() 异步返回用于强制执行限制的 argv，或以 SandboxUnavailableError
 *    拒绝；绝不允许静默无限制放行。"
 *
 * 好处：
 *   · 换后端不动执行器（bwrap / 受限令牌 / Seatbelt 都只是"包装 argv"）
 *   · 可测（近似纯函数：argv + policy 进，argv 出）
 *   · 失败关闭容易实现（没有 runner 就直接不返回 argv）
 *
 * ══════════════════════════════════════════════════
 * 三条不变式（§8.6，实测支撑见 §21–§24）
 * ══════════════════════════════════════════════════
 *
 * ① 失败关闭：无可用后端 → 抛 SandboxUnavailableError，绝不静默裸跑
 * ② seam 只报告拒绝，从不授予权限（批准流程在工具层）
 * ③ **只约束文件影响** —— 实测证明这个边界是真实的：
 *      · 设备对象（`\\.\nul`）**不受 ACL 约束**（§24.1）
 *      · 命名管道**可创建**但连接被拒（§24.2）
 *    所以本模块的"沙箱"始终指**文件系统沙箱**，
 *    不能延伸成"进程内一切资源都被管"。
 *
 * ══════════════════════════════════════════════════
 * 与实测的关系
 * ══════════════════════════════════════════════════
 *
 * · `confine` 形态：实测成立（§21.2 U1）
 * · 强制执行完整度：Windows ACL 自认 `partial`（DSH 同样自认）
 * · Job Object：**降级为尽力而为**，因为嵌套 Job 下失效（§8.1、§21.3）
 *   → 所以 `ConfinedCommand` 里带 `pidTreeCleanup` 字段，
 *     表示"清理靠 PID 树兜底，不靠 Job"
 */

import { resolve, sep } from 'node:path';
import type { ResourceLimits } from './quota.js';

// ── 模式 ────────────────────────────────────────────

/**
 * 三种执行模式（§6.1）。
 *
 * 〔为什么默认 read-only〕DSH 原话："故障安全默认值是 read-only，
 * 需要 agent 可写入工作区的部署必须显式选择 workspace-write。"
 *
 * 〔实测缺口〕`read-only` 下"只允许 `\\.\nul`"这句**不成立** ——
 * 设备对象不受 ACL 约束（§24.1）。实现 read-only 时必须在令牌层处理。
 */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** 断电安全的默认值。 */
export const DEFAULT_SANDBOX_MODE: SandboxMode = 'read-only';

// ── 强制执行完整度 ──────────────────────────────────

/**
 * 后端对模式的管辖程度。
 *
 * · `full`    —— 管辖模式承诺的每个文件操作
 * · `partial` —— 只管辖子集（Windows ACL、旧 Landlock ABI）
 *
 * 〔为什么要这个字段〕DSH："需要绝对边界的消费方可以拒绝或向上暴露它们。"
 * 我们的策略：`sandboxPreference: 'require'` 时把 `partial` 视为不可用。
 */
export type Enforcement = 'full' | 'partial';

// ── 后端标识 ────────────────────────────────────────

/** 违规事件与诊断要靠它区分来源（§9.2）。 */
export type SandboxBackend =
  | 'windows-restricted-token'
  | 'windows-elevated-account'
  | 'macos-seatbelt'
  | 'linux-bwrap'
  | 'linux-landlock'
  | 'fs-fence'
  | 'none';

/** 每个后端自报的完整度。**不在这里写死 full** —— 实测说了算。 */
export const BACKEND_ENFORCEMENT: Readonly<Record<SandboxBackend, Enforcement>> = {
  'windows-restricted-token': 'partial', // §24：设备对象不受 ACL 约束
  'windows-elevated-account': 'partial', // 同上（未单独实测 → 保守取 partial）
  'macos-seatbelt': 'full',
  'linux-bwrap': 'full',
  'linux-landlock': 'partial', // 旧 ABI 只管辖子集
  'fs-fence': 'partial', // 进程内围栏不是内核边界（DSH 原文）
  none: 'partial',
};

// ── 网络策略 ────────────────────────────────────────

/**
 * 三档网络策略（§8.2）。
 *
 * `allow-hosts` 设计里保留但**未实现**（§16 E2）：
 * DNS 解析位置、IP 漂移、WFP 提权三个问题未解决。
 */
export type NetworkPolicy =
  | { kind: 'deny' }
  | { kind: 'allow-all' }
  | { kind: 'allow-hosts'; hosts: readonly string[] };

export const DEFAULT_NETWORK: NetworkPolicy = { kind: 'deny' };

// ── 策略 ────────────────────────────────────────────

/**
 * 逐调用策略（§6.2）。
 *
 * **策略随调用传递，绝不在 provider 上固定。**
 * DSH："两个消费方可以同时按不同策略隔离，获批的升权重试只是用更宽策略发起的新调用。"
 */
export interface SandboxPolicy {
  mode: SandboxMode;
  /** 工作区根（绝对路径，已规范化）。 */
  workspaceRoot: string;
  /**
   * 额外可写根（如私有临时目录）。
   *
   * 〔为什么单独列而不是拼进 workspaceRoot〕因为 fs 围栏与 shell runner
   * 必须共享**同一个**可写根集合（§7.5 的硬要求），
   * 拼进去会让两者算出的根不同。
   */
  extraWritableRoots?: readonly string[];
  /** 禁写模式（glob，相对工作区根）。 */
  denyWrite?: readonly string[];
  /** 禁读模式。默认空。 */
  denyRead?: readonly string[];
  network?: NetworkPolicy;
  /**
   * ★ 第 34 步：资源配额（§8.1.5.1 实测嵌套下有效）。
   *
   * 〔为什么在 SandboxPolicy 上〕
   * 配额与 mode / 可写根一样是**逐调用的策略**（§6.2）。
   * 同一个 agent 可以给 `npm install` 宽配额、给 `grep` 紧配额。
   *
   * 〔不给时〕不限制 —— 见 quota.ts 的 DEFAULT_LIMITS 理由。
   */
  limits?: ResourceLimits;
}

// ── ★ 共享的可写根推导 ───────────────────────────────

/**
 * 从策略推导**可写根集合**。
 *
 * ★★ 这是 §7.5 的硬要求：**`FileFence` 与 shell runner 必须调用同一个函数**。
 *
 * 〔为什么必须共享〕如果我们各自实现一份，迟早会出现
 * "沙箱挡住但 apply_patch 放行"的裂缝。DSH 的做法也是共享：
 * "writableRoots 以规范化方式推导该白名单，解析符号链接并去重，
 *  使 Seatbelt profile 与进程内 fs 栅栏授予完全相同的根目录。"
 *
 * 〔为什么去重〕同一个目录可能既在工作区里又在 extra 里，
 * 重复会让下面 `isUnderWritableRoot` 的语义变得依赖顺序。
 */
export function writableRoots(policy: SandboxPolicy): readonly string[] {
  const base = normalizeRoot(policy.workspaceRoot);
  const out: string[] = [];

  // read-only 时没有任何可写根 —— **不返回工作区**
  if (policy.mode === 'read-only') return out;

  // danger-full-access：不限制，用空数组表示"不需要包含检查"
  if (policy.mode === 'danger-full-access') return out;

  /*
   * 〔空根必须过滤〕否则 `resolve('')` 得到 cwd 或空串，
   * 前者会把 cwd 悄悄变成可写根，后者会产出一个"空字符串根"。
   * 两种都不是调用方的意图。**策略里没给根，就不该有根。**
   */
  if (base !== '') out.push(base);
  for (const extra of policy.extraWritableRoots ?? []) {
    const n = normalizeRoot(extra);
    if (n !== '' && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * 规范化根路径：解析 `.`/`..`、去尾斜杠。
 *
 * 〔注意〕这里**不做 realpath** —— 那是调用方的事（需要 IO）。
 * 本函数必须保持纯函数，才能在 fs 围栏与 shell 两侧得到一致结果。
 */
function normalizeRoot(p: string): string {
  if (p === '') return '';
  const r = resolve(p);
  // resolve 已经去掉了尾斜杠（根目录除外）
  return r;
}

/**
 * 判断某路径是否落在可写根内（含根本身）。
 *
 * 〔为什么要用 `root + sep` 比较而不是 `startsWith(root)`〕
 * 否则 `/work` 会误判 `/workspace/x` 为"在 /work 内"。
 * 这是路径校验最经典的 off-by-one。
 */
export function isUnderWritableRoot(target: string, roots: readonly string[]): boolean {
  const t = normalizeRoot(target);
  for (const root of roots) {
    if (root === '') continue;
    if (t === root) return true;
    if (t.startsWith(root + sep)) return true;
    // Windows 上根可能是 `C:\`，此时 root + sep 变成 `C:\\`
    if (root.endsWith(sep) && t.startsWith(root)) return true;
  }
  return false;
}

// ── confine 的产物 ──────────────────────────────────

/** 后端包装后的命令。**执行由第 1 层做，本层不 spawn。** */
export interface ConfinedCommand {
  program: string;
  args: readonly string[];
  cwd: string;
  /** 后端需要的策略文件路径（Windows 后端用 policy.json）。 */
  policyPath?: string;
  /** 已按 §11 裁剪的环境变量。 */
  env: Readonly<Record<string, string>>;
  backend: SandboxBackend;
  enforcement: Enforcement;
  /**
   * 进程树清理方式。
   *
   * 〔为什么有这一项〕实测发现 **Job Object 在嵌套 Job 下失效**（§21.3）：
   * 宿主若已把整个进程树放进一个 Job，内层的 TerminateJobObject 与
   * KILL_ON_JOB_CLOSE 都**返回成功但杀不掉**。
   * 所以清理不能只靠 Job：
   *   · 'job'     —— 有可用 Job（非嵌套）
   *   · 'pid-tree' —— 靠记录 PID 树再 taskkill /T /F
   *   · 'none'    —— 后端不提供清理（调用方要知道）
   */
  pidTreeCleanup: 'job' | 'pid-tree' | 'none';
  /**
   * 这条命令以哪个模式执行。
   *
   * 〔为什么出现在这里而不是只在 policy 里〕
   * 执行层要生成给模型的恢复提示（§8.4），那句提示必须说
   * "在 xxx 模式下被拒" —— 模式是提示的必要输入。
   * 让执行层再去 policy 里找一遍，多一次出错机会。
   *
   * 〔为什么必填而不给默认值〕
   * "忘了填"会退化成 read-only（更安全的默认），但那样
   * 提示里的模式就是错的 —— **误导比缺失更糟**。必填让编译器提醒。
   */
  mode: SandboxMode;
  /**
   * ★ 第 22 步：私有临时目录（绝对路径）。
   *
   * 〔为什么必须在 ConfinedCommand 上〕
   * 沙箱侧 (main.rs) 支持 `Policy.temp_dir`，local 侧有 `session-temp.ts` 建目录，
   * 但**中间没有这个字段** —— 于是 confine 从不把 temp 传给沙箱，
   * 沙箱那段代码永远走 `None` 分支 → 临时目录写不了。
   *
   * 〔为什么由调用方给而不是 confine 自己建〕
   * 临时目录的生命周期属于**会话**，不属于单次命令。
   * confine 是无状态的纯函数，它不该管目录的创建与清理。
   *
   * 〔不给时〕沙箱不授予临时写权限 —— 与当前行为一致（不发散）。
   */
  tempDir?: string;
  /**
   * ★ 第 31 步：这条命令的网络策略。
   *
   * 〔为什么在 ConfinedCommand 上〕
   * 执行层要判断"策略是否被强制"（§8.2.1 实测：未提权装不了 WFP）。
   * 没有这个字段就无从判断 —— 那正是"策略表达了但没被执行"。
   *
   * 〔不给时〕按 `DEFAULT_NETWORK`（deny）处理 —— 但同样未被强制。
   */
  network?: NetworkPolicy;
}

// ── 失败 ────────────────────────────────────────────

/**
 * 无法强制该模式。
 *
 * 〔为什么必须有这个类型〕不变式 1：**绝不静默无隔离运行**。
 * 没有它，调用方只能"尽力而为"，而那恰恰是最危险的。
 */
export class SandboxUnavailableError extends Error {
  readonly attempts: ReadonlyArray<{ backend: SandboxBackend; reason: string }>;
  constructor(attempts: ReadonlyArray<{ backend: SandboxBackend; reason: string }>) {
    const detail = attempts.map((a) => `${a.backend}: ${a.reason}`).join('; ');
    super(`无法强制沙箱模式（${detail || '没有可用后端'}）`);
    this.name = 'SandboxUnavailableError';
    this.attempts = attempts;
  }
}

// ── provider ────────────────────────────────────────

export interface ConfineOptions {
  /** 命令的 cwd（必须已在策略范围内，由调用方保证）。 */
  cwd: string;
  /** 已裁剪的环境变量。 */
  env: Readonly<Record<string, string>>;
}

export interface SandboxProvider {
  readonly backend: SandboxBackend;
  /**
   * 可用性探测（仲裁多 runner 链）。
   *
   * 〔为什么单独一个方法〕DSH："功能探测用于仲裁多 runner 链。"
   * 探测失败不应让 confine 抛错到不可恢复 —— 由 selectBackend 决定。
   */
  probe(): Promise<boolean>;
  /**
   * **只包装，不执行。**
   *
   * 无法强制 → 抛 SandboxUnavailableError（绝不静默无限制）。
   */
  confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    opts: ConfineOptions,
  ): Promise<ConfinedCommand>;
}

// ── 后端选择 ────────────────────────────────────────

/** 强制偏好（照 codex 的 SandboxablePreference）。 */
export type SandboxPreference = 'auto' | 'require' | 'forbid';

export interface BackendSelection {
  backend: SandboxBackend;
  /** 为什么选它 / 为什么降级 —— 进日志，不给人看。 */
  reason: string;
  /** danger-full-access 或 forbid 时为 true。 */
  unrestricted: boolean;
}

/**
 * 选后端。
 *
 * 〔为什么纯函数〕选择逻辑要有测试，不能依赖环境。
 * 环境事实（平台、账号是否已装）由调用方查好传进来。
 */
export function selectBackend(
  env: {
    platform: NodeJS.Platform;
    /** 专用账号是否已安装（elevated 路径可用）。 */
    elevatedAccountsInstalled: boolean;
    /** 线程池里哪些后端 probe 通过了。 */
    available: ReadonlySet<SandboxBackend>;
  },
  preference: SandboxPreference = 'auto',
): BackendSelection {
  // forbid：明确不沙箱
  if (preference === 'forbid') {
    return { backend: 'none', reason: 'preference=forbid（明确不沙箱）', unrestricted: true };
  }

  const candidates: SandboxBackend[] = [];
  if (env.platform === 'win32') {
    if (env.elevatedAccountsInstalled) candidates.push('windows-elevated-account');
    candidates.push('windows-restricted-token');
  } else if (env.platform === 'darwin') {
    candidates.push('macos-seatbelt');
  } else {
    candidates.push('linux-bwrap', 'linux-landlock');
  }

  for (const c of candidates) {
    if (env.available.has(c)) {
      return {
        backend: c,
        reason: `平台 ${env.platform} 的首个可用后端`,
        unrestricted: false,
      };
    }
  }

  // 一个都没有
  return {
    backend: 'none',
    reason: `平台 ${env.platform} 没有可用后端（候选：${candidates.join(', ')}）`,
    unrestricted: false,
  };
}

/**
 * 判断一个选择是否必须失败关闭。
 *
 * 〔为什么要这个函数〕`preference=require` 时，没有可用后端
 * 或只有 `partial` 完整度，都必须拒绝 —— 这是不变式 1 的落地。
 */
export function mustFailClosed(
  selection: BackendSelection,
  preference: SandboxPreference,
  mode: SandboxMode,
): { closed: boolean; reason: string } {
  // danger-full-access 不咨询 provider，不算失败关闭
  if (mode === 'danger-full-access') {
    return { closed: false, reason: 'danger-full-access 显式无约束模式' };
  }
  if (selection.backend === 'none') {
    return { closed: true, reason: selection.reason };
  }
  if (preference === 'require') {
    const enf = BACKEND_ENFORCEMENT[selection.backend];
    if (enf === 'partial') {
      return {
        closed: true,
        reason: `preference=require 但后端 ${selection.backend} 只有 partial 完整度`,
      };
    }
  }
  return { closed: false, reason: 'ok' };
}

// ── 为后续步骤预留的窄接口 ──────────────────────────

/**
 * 进程内文件围栏（§7.5）。
 *
 * 〔为什么现在就定义接口〕因为 §17 第 4 步要用它，
 * 而它的**唯一硬要求**是"与沙箱共享 writableRoots" ——
 * 这条要求必须在类型上体现，否则实现时容易各写一份。
 */
export interface FileFence {
  /** 写入前必须重新规范化（缩小 TOCTOU）。 */
  check(target: string, policy: SandboxPolicy): FenceResult;
}

export type FenceResult =
  | { kind: 'allow'; normalized: string }
  | { kind: 'deny'; reason: FenceDenyReason; rule?: string }
  | { kind: 'escalate'; current: SandboxMode };

export type FenceDenyReason =
  | 'outside-writable-root'
  | 'deny-write-rule'
  | 'read-only-mode'
  | 'absolute-path-escape';
