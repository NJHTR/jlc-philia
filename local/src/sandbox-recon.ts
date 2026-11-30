/**
 * 侦察数据的解析（§17 第 50 步）。
 *
 * ★★★ 实测发现的一个**关键归属约束**
 * ══════════════════════════════════════════════════
 *
 * 实测这台机器上有：
 *   `CodexSandboxOffline` / `CodexSandboxOnline`（账号）
 *   `CodexSandboxUsers`（组）
 *
 * **那是 Codex 的沙箱账号，不是我们的。**
 *
 * 所以：
 * > **doctor 绝不能用「名字含 Sandbox」判断归属。**
 * > **必须靠 marker。**
 *
 * 若按名字匹配，我们会把 Codex 的账号报成"孤儿" ——
 * 那会让用户删掉别人的东西。**比不检测更糟。**
 *
 * ══════════════════════════════════════════════════
 * WFP 采集的诚实处理
 * ══════════════════════════════════════════════════
 *
 * 实测 `FwpmFilterEnum0` 返回 `0x8032xxxx`（WFP 错误域，非 ACCESS_DENIED）——
 * **无法区分参数错误与枚举受限**，所以标 INCONCLUSIVE。
 *
 * 解析层必须区分「有规则列表（可能为空）」与「查不到」——
 * 混在一起会把"查不到"报成"没装"。
 */

import type { ObservedState } from './sandbox-doctor.js';

// ── ★ NDJSON 的形状 ─────────────────────────────────

export interface ReconAccount {
  kind: 'accounts';
  data: readonly string[];
}

/**
 * 采集某项失败。
 *
 * 〔为什么单独一种 kind〕
 * 「查不到」与「查到但没有」是两件事。
 * 用同一种形态表示会让 doctor 把前者误判成后者。
 */
export interface ReconError {
  kind: 'accounts-error' | 'groups-error';
  data: string;
}

export interface ReconGroups {
  kind: 'groups';
  data: readonly string[];
}

export interface ReconElevated {
  kind: 'elevated';
  data: boolean | null;
}

/** WFP 规则采集成功（可能为空数组）。 */
export interface ReconWfpRules {
  kind: 'wfp-rules';
  data: readonly string[];
}

/**
 * WFP 规则**查不到**。
 *
 * ★ 实测得到的就是这一种（`0x8032xxxx`）。
 */
export interface ReconWfpUnavailable {
  kind: 'wfp-unavailable';
  data: string;
}

export type ReconLine =
  | ReconElevated
  | ReconAccount
  | ReconError
  | ReconGroups
  | ReconWfpRules
  | ReconWfpUnavailable;

// ── ★★★ 解析结果 ────────────────────────────────────

export interface ReconResult {
  /** 是否提权。`null` = 无法判定。 */
  elevated: boolean | null;
  /** 本地账号。`null` = 采集失败（不是"没有"）。 */
  accounts: readonly string[] | null;
  /** 本地组。`null` = 采集失败。 */
  groups: readonly string[] | null;
  /**
   * WFP 规则。
   *
   * - `{ kind: 'ok', rules }` —— 采集成功（`rules` 可能为空）
   * - `{ kind: 'unavailable', reason }` —— **查不到**
   */
  wfp: { kind: 'ok'; rules: readonly string[] } | { kind: 'unavailable'; reason: string } | { kind: 'not-reported' };
  /** 解析过程中遇到的问题（不影响其它行）。 */
  problems: readonly string[];
}

/**
 * 解析 `--recon` 的 NDJSON 输出。
 *
 * 〔为什么逐行容错〕
 * 一行坏了不该让整个采集失败 —— 其它行可能都有用。
 */
export function parseRecon(ndjson: string): ReconResult {
  let elevated: boolean | null = null;
  let accounts: readonly string[] | null = null;
  let groups: readonly string[] | null = null;
  let wfp: ReconResult['wfp'] = { kind: 'not-reported' };
  const problems: string[] = [];

  for (const rawLine of ndjson.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      problems.push(`无法解析行：${line.slice(0, 60)}（${e instanceof Error ? e.message : ''}）`);
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) {
      problems.push(`行不是对象：${line.slice(0, 60)}`);
      continue;
    }

    const r = parsed as Record<string, unknown>;
    const kind = r['kind'];
    const data = r['data'];

    switch (kind) {
      case 'elevated':
        if (typeof data === 'boolean') elevated = data;
        else if (data === null) elevated = null;
        else problems.push(`elevated 的值类型不对：${typeof data}`);
        break;

      case 'accounts':
        if (Array.isArray(data) && data.every((x) => typeof x === 'string')) {
          accounts = data as string[];
        } else {
          problems.push('accounts 不是字符串数组');
        }
        break;

      case 'groups':
        if (Array.isArray(data) && data.every((x) => typeof x === 'string')) {
          groups = data as string[];
        } else {
          problems.push('groups 不是字符串数组');
        }
        break;

      case 'accounts-error':
      case 'groups-error':
        /*
         * 〔为什么记 problem 而不是静默〕
         * 采集失败意味着 doctor 判不了 —— 必须让上层知道。
         */
        problems.push(`${String(kind)}：${String(data)}`);
        break;

      case 'wfp-rules':
        if (Array.isArray(data) && data.every((x) => typeof x === 'string')) {
          wfp = { kind: 'ok', rules: data as string[] };
        } else {
          problems.push('wfp-rules 不是字符串数组');
        }
        break;

      case 'wfp-unavailable':
        /*
         * ★ 实测得到的就是这一种。
         * 保留原因 —— doctor 要据此报 warn。
         */
        wfp = { kind: 'unavailable', reason: String(data) };
        break;

      default:
        problems.push(`未知的 kind：${String(kind)}`);
    }
  }

  return { elevated, accounts, groups, wfp, problems };
}

// ── ★★ 转成 doctor 的输入 ───────────────────────────

/**
 * 把侦察结果转成 `ObservedState`。
 *
 * 〔★★ 关键的归属问题〕
 * `ObservedState.accounts` 应该是**我们建的账号**还是**机器上所有账号**？
 *
 * **必须是我们建的** —— 否则 doctor 会把 Codex 的账号报成孤儿。
 *
 * 但我们**无法从名字判断**（§59 的教训：不能按名字猜）。
 *
 * 〔解法〕
 * 侦察结果给出**全量**；doctor 需要的是**「我们关心的那些」**。
 * 所以这一层要做**筛选**：只保留 marker 里声明的那些 + 名字带我们前缀的那些。
 *
 * 〔为什么还要"名字带我们前缀"〕
 * 孤儿检测的核心场景恰恰是 **marker 缺失** ——
 * 那时我们不知道 marker 里有什么，只能靠前缀找疑似残留。
 *
 * **但前缀必须是我们的专有前缀**（`JlcSandbox*`），不是 `*Sandbox*` ——
 * 后者会命中 Codex 的。
 */
export const OUR_ACCOUNT_PREFIX = 'JlcSandbox';
export const OUR_GROUP_PREFIX = 'JlcSandbox';

/**
 * 判断一个账号名是不是**我们的**。
 *
 * 〔为什么用专有前缀而不是"含 Sandbox"〕
 * 实测这台机器上有 `CodexSandboxOffline` / `CodexSandboxOnline` ——
 * 用"含 Sandbox"会把它们误判成我们的。
 *
 * `JlcSandbox` 是**我们的专有前缀**，不会命中别人。
 */
export function isOurAccount(name: string): boolean {
  return name.startsWith(OUR_ACCOUNT_PREFIX);
}

/** 判断一个组名是不是我们的。 */
export function isOurGroup(name: string): boolean {
  return name.startsWith(OUR_GROUP_PREFIX);
}

/**
 * 从侦察结果筛出「可能是我们的」账号与组。
 *
 * 〔诚实标注〕
 * 这是**前缀筛选**，不是"归属证明"。
 * 若有人手工建了同名账号，会误判。但那比"报出别人的账号"安全。
 */
export function filterOurs(recon: ReconResult): {
  accounts: readonly string[];
  groups: readonly string[];
  wfpRules: readonly string[];
} {
  return {
    accounts: (recon.accounts ?? []).filter(isOurAccount),
    groups: (recon.groups ?? []).filter(isOurGroup),
    wfpRules: recon.wfp.kind === 'ok' ? recon.wfp.rules : [],
  };
}

/**
 * 把侦察结果转成 doctor 的 `ObservedState`。
 *
 * 〔关键〕只包含**我们的**账号与组 —— 见 `filterOurs` 的注释。
 */
export function toObservedState(
  recon: ReconResult,
  directoriesExist: readonly { path: string; exists: boolean }[],
): ObservedState {
  const ours = filterOurs(recon);
  return {
    accounts: ours.accounts,
    groups: ours.groups,
    wfpRules: ours.wfpRules,
    directoriesExist,
  };
}

// ── ★★ 采集能力的诚实报告 ───────────────────────────

/**
 * 描述本次采集的能力（给 doctor 的 warn 用）。
 *
 * 〔为什么需要〕
 * 若 WFP 查不到、或账号采集失败，doctor 的结论就**不完整** ——
 * 那必须如实告诉用户，否则"没发现孤儿"会被理解成"确实没有"。
 */
export function reconLimitations(recon: ReconResult): readonly string[] {
  const out: string[] = [];
  if (recon.accounts === null) out.push('账号采集失败 —— 无法检测账号孤儿');
  if (recon.groups === null) out.push('组采集失败 —— 无法检测组孤儿');
  if (recon.wfp.kind === 'unavailable') {
    out.push(`WFP 规则查不到（${recon.wfp.reason}）—— 无法检测规则孤儿`);
  }
  if (recon.wfp.kind === 'not-reported') {
    out.push('WFP 规则未报告 —— 无法检测规则孤儿');
  }
  for (const p of recon.problems) out.push(`解析问题：${p}`);
  return out;
}
