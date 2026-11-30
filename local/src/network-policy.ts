/**
 * 网络策略（§17 第 31 步，设计 §8.2 + 实测修正 §8.2.1）。
 *
 * ══════════════════════════════════════════════════
 * ★★★ 先说最重要的：本模块**不能强制网络隔离**
 * ══════════════════════════════════════════════════
 *
 * 实测（`probe_wfp_filter.rs`，未提权，Windows 11）：
 *
 * ```text
 * FwpmEngineOpen0    → 0 ERROR_SUCCESS        engine 能开
 * FwpmSubLayerAdd0   → 5 ERROR_ACCESS_DENIED  ★
 * FwpmFilterAdd0     → 5 ERROR_ACCESS_DENIED  ★
 * ```
 *
 * **WFP 过滤器安装需要管理员。**
 *
 * 而 Windows 上**没有免管理的网络隔离手段**：
 *   · `netsh advfirewall` 同样需要管理员
 *   · 受限令牌不影响网络
 *   · 私有桌面不影响网络
 *
 * 〔所以本模块做什么〕
 * ① 表达策略（`NetworkPolicy` 已在 `sandbox-seam.ts`）
 * ② **判断当前后端能否强制它**
 * ③ 不能强制时**如实报告**，而不是假装做到了
 *
 * ══════════════════════════════════════════════════
 * ★★ fail-closed 的两种可能语义（必须区分）
 * ══════════════════════════════════════════════════
 *
 * ```text
 * ① "拒绝运行联网命令"   —— 但我们无法判断一条命令是否会联网
 * ② "拒绝运行任何命令"   —— 太粗暴，会让沙箱完全不可用
 * ```
 *
 * **两者都不对。** 正确做法是：
 *
 * ```text
 * ③ 如实标注 enforcement = 'partial'，并在策略要求 deny 时
 *    给出"网络未被强制"的明确信号
 * ```
 *
 * 〔为什么不是 ②〕
 * §6.1 的默认模式是 `read-only`，而 `read-only` 的命令仍然可能联网
 * （`git fetch`、`npm install` 都要网络）。
 * 若"不能强制网络 → 拒绝一切"，**沙箱就完全不能用了**。
 *
 * **但也不能静默放行** —— 那等于把"没做到"说成"做到了"。
 *
 * 所以：**返回一个明确的 `unenforced` 结果，由上层决定怎么呈现。**
 */

import {
  DEFAULT_NETWORK,
  type NetworkPolicy,
} from './sandbox-seam.js';

// ── ★ 网络强制能力 ───────────────────────────────────

/**
 * 当前后端能否强制网络策略。
 *
 * 〔为什么是三个值而不是布尔〕
 * `'unknown'` 与 `'no'` 不同：
 *   · `'no'`       —— 实测过，确实不能（WFP 未提权）
 *   · `'unknown'`  —— 没测过（非 Windows 平台、或 probe 未跑）
 * 把"没测"说成"不能"和说成"能"一样有害。
 */
export type NetworkEnforcement = 'yes' | 'no' | 'unknown';

/**
 * WFP 实测结论（`probe_wfp_filter.rs`）。
 *
 * 〔为什么写成常量而不是每次 probe〕
 * ① 结果稳定（同一台机器上不会变）
 * ② 每次探测要开 engine，有成本
 * ③ **但要能被覆盖** —— 见 `networkEnforcementFor`
 */
export const WINDOWS_WFP_UNELEVATED: NetworkEnforcement = 'no';

/**
 * 判定某个后端在当前进程权限下的网络强制能力。
 *
 * 〔为什么需要 `elevated` 参数〕
 * 提权后 WFP **能装**（未实测，但从错误码推断 —— 那是权限拒绝）。
 * 所以提权时返回 `'unknown'`（未实测）而不是 `'yes'`。
 *
 * **〔诚实标注〕提权后能否装成功，本会话未实测。**
 * 我们只有"未提权被拒"这一条实测。
 */
export function networkEnforcementFor(
  backend: string,
  elevated: boolean,
): NetworkEnforcement {
  switch (backend) {
    case 'windows-restricted-token':
      return elevated ? 'unknown' : WINDOWS_WFP_UNELEVATED;
    case 'windows-elevated-account':
      /*
       * 〔为什么是 unknown〕这条路径没实现，也没测。
       * 说 'yes' 就是编。
       */
      return 'unknown';
    case 'none':
      /* 没有沙箱 → 当然不强制 */
      return 'no';
    case 'fs-fence':
      /* 围栏只管文件，不管网络 */
      return 'no';
    default:
      /*
       * macOS / Linux 后端只有设计，没实现。
       * §8.2 说"Linux 用 namespace"——那是**设计**，不是实测。
       */
      return 'unknown';
  }
}

// ── ★★ 判定结果 ─────────────────────────────────────

export type NetworkVerdict =
  /** 策略是 allow-all，不需要强制。 */
  | { kind: 'not-needed'; policy: NetworkPolicy }
  /** 策略被强制了。 */
  | { kind: 'enforced'; policy: NetworkPolicy }
  /** 策略**没被强制** —— 必须如实告诉上层。 */
  | { kind: 'unenforced'; policy: NetworkPolicy; enforcement: NetworkEnforcement; reason: string };

/**
 * ★★ 判定网络策略是否被强制。
 *
 * 〔关键〕返回 `unenforced` **不是错误** —— 它是一个事实。
 * 上层可以据此：
 *   · 在 trace/日志里标注"网络未隔离"
 *   · 在给模型的提示里说明
 *   · 或（严格模式）拒绝执行
 *
 * 〔为什么不在这里拒绝〕
 * 本模块不知道调用方的严格程度。**拒绝策略属于上层选择。**
 */
export function checkNetwork(
  policy: NetworkPolicy,
  backend: string,
  elevated: boolean,
): NetworkVerdict {
  // allow-all：不需要强制
  if (policy.kind === 'allow-all') {
    return { kind: 'not-needed', policy };
  }

  const enforcement = networkEnforcementFor(backend, elevated);

  if (enforcement === 'yes') {
    return { kind: 'enforced', policy };
  }

  /*
   * 〔为什么 allow-hosts 也算 unenforced〕
   * §8.2 说它列入 §16 E2（未实现）。
   * 连 `deny` 都强制不了，`allow-hosts` 更不可能。
   */
  const reason =
    policy.kind === 'allow-hosts'
      ? 'allow-hosts 未实现（§16 E2），且底层 WFP 在未提权下不可用'
      : enforcement === 'no'
        ? '当前后端在未提权模式下无法安装 WFP 过滤器（实测 ERROR_ACCESS_DENIED）'
        : '当前后端的网络强制能力未实测';

  return { kind: 'unenforced', policy, enforcement, reason };
}

// ── ★ 给模型的提示 ───────────────────────────────────

/**
 * 网络未被强制时的提示文本。
 *
 * 〔为什么必须有〕
 * 若给模型一个"在 deny 模式下运行"的假象，它会假设网络不通 ——
 * 于是它可能以为"我的 curl 失败了是因为被挡"，而实际是别的错误。
 * **反过来也一样**：它可能以为自己不能联网，而实际上能。
 *
 * 〔为什么写进 content 而不是日志〕
 * 日志给人看；这条事实**模型必须知道**，否则它的判断会错。
 */
export function unenforcedNetworkHint(verdict: NetworkVerdict): string {
  if (verdict.kind !== 'unenforced') return '';
  return (
    `[sandbox: 网络策略 ${verdict.policy.kind} **未被强制**]` +
    `[sandbox: ${verdict.reason}]` +
    `[sandbox: 命令仍可自由联网 —— 不要假设网络被隔离]`
  );
}

// ── ★ 环境变量层面的"礼貌性"缓解 ─────────────────────

/**
 * 把代理环境变量指向黑洞，作为**礼貌性**缓解。
 *
 * 〔这是"礼貌性"的，不是强制的〕
 * 任何程序都可以忽略 `HTTP_PROXY`。**不能说它等于网络隔离。**
 *
 * 〔为什么仍然实现〕
 * 它为零成本地挡住"遵守约定"的程序（curl、npm、pip 大部分场景）。
 * 挡不住恶意代码，但**能减少意外联网**。
 *
 * 〔为什么用 `127.0.0.1:1`〕
 * 端口 1 几乎不会有服务监听 → 连接立刻失败（快速失败，不是超时）。
 * 比用一个不存在的主机名好：那要走 DNS 解析，会拖慢。
 */
export function withProxyBlackhole(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const blackhole = 'http://127.0.0.1:1';
  return {
    ...env,
    // 小写与大写都设 —— 不同程序读不同的（惯例上是两者都试）
    HTTP_PROXY: blackhole,
    http_proxy: blackhole,
    HTTPS_PROXY: blackhole,
    https_proxy: blackhole,
    ALL_PROXY: blackhole,
    all_proxy: blackhole,
    /*
     * 〔为什么要 NO_PROXY 为空〕
     * 若继承宿主机的 NO_PROXY，那些域会**绕过**黑洞 —— 那就不礼貌了。
     * 显式设成空字符串，表示"没有例外"。
     */
    NO_PROXY: '',
    no_proxy: '',
  };
}

/**
 * 描述网络策略（诊断用，进 trace）。
 */
export function describeNetwork(policy: NetworkPolicy): string {
  switch (policy.kind) {
    case 'deny':
      return '网络：全部拒绝';
    case 'allow-all':
      return '网络：全部允许';
    case 'allow-hosts':
      return `网络：只允许 ${policy.hosts.join(', ')}（未实现，§16 E2）`;
  }
}

/**
 * 默认策略就是 deny。
 *
 * 〔为什么〕§8.2："默认 `deny`"。
 * 而实测告诉我们 deny 在未提权下**不生效** ——
 * 这个矛盾必须让上层看到（见 `checkNetwork` 的返回值）。
 */
export const DEFAULT_NETWORK_POLICY: NetworkPolicy = DEFAULT_NETWORK;
