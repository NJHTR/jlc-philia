/**
 * 沉默分析：C 阶段的验收指标。
 *
 * ── 为什么需要这个工具 ──────────────────────────────
 *
 * C 的目标是「唤醒时提供他人上下文（消除全员抢答）」。
 *
 * 我前两次都用同一个指标测：「一条消息之后，几个 agent 发言」。
 * 两次都得到 5/5，于是两次都判"未达成"。
 *
 * 但第 60 轮查痕迹时发现了一条 WATCH：
 *
 *   "a-writer 已经完整回答了 u-1 关于开源模型的印象式评价，
 *    我手上没有可补的内容"
 *
 * **它看到了别人已回复并因此沉默。** 这说明指标测错了地方：
 *
 * ┌──────────────┬──────────────────────────┬──────────────────┐
 * │ 沉默类型     │ 时机                     │ 旧指标测得到吗   │
 * ├──────────────┼──────────────────────────┼──────────────────┤
 * │ 同时性沉默   │ 同一刻被唤醒，看谁先说   │ ❌ 结构上不可能  │
 * │ 时序性沉默   │ 后续轮次看到别人已答     │ ❌ 完全漏掉      │
 * └──────────────┴──────────────────────────┴──────────────────┘
 *
 * 同时性沉默**不可能发生**：所有 agent 同时被唤醒，那一刻谁都没说话。
 * 所以"一条消息几人回"只测得出同时性沉默——而那不是 C 能解决的事。
 *
 * ── 正确的指标 ────────────────────────────────────
 *
 * 「在所有沉默里，有多少次是因为**看到了别人的存在**？」
 *
 * 这个数字直接回答 C 的目标：如果 agent 的沉默里有相当比例是
 * "因为别人在场/已答"，那 C 就在工作。
 *
 * ── 怎么判定"因为别人"────────────────────────────
 *
 * 靠 `skippedReason` 的文本。这是**启发式**，不是语义判断——
 * 所以必须在报告里标明"这是关键词匹配，不是理解"。
 */

import { readTextFile } from './fsx.js';
import { agentPaths } from './agent-state.js';

/** 一条唤醒痕迹（与 agent-state 的 `WakeTraceLine` 同形，此处只取需要的字段）。 */
export interface WakeRecordLike {
  at?: unknown;
  decision?: unknown;
  skippedReason?: unknown;
  source?: unknown;
  seq?: unknown;
}

export interface SilenceStats {
  /** 总唤醒数。 */
  total: number;
  /** 各决策的计数。 */
  decisions: Record<string, number>;
  /** 沉默 = WATCH + WAIT。 */
  silence: number;
  /** 沉默占比（0..1）。 */
  silenceRatio: number;
  /** 沉默里有理由的条数（没理由的无法归因）。 */
  silenceWithReason: number;
  /** ★ 其中因"看到别人"而沉默的条数。 */
  silenceDueToOthers: number;
  /** ★ 这个比例是 C 的核心指标。 */
  silenceDueToOthersRatio: number;
  /** 命中的理由样本（供人工核对关键词是否合理）。 */
  samples: string[];
}

/**
 * 判定"这条沉默的理由是不是指向别人"。
 *
 * 〔为什么用关键词而不是语义〕唤醒痕迹是自由文本（第 42 轮已记这个缺口）。
 * 语义判断要再调模型，成本高且不可复现。关键词匹配**可复现、可审计**，
 * 代价是会有误判——所以报告里必须标明这是启发式。
 *
 * 关键词按"别人的存在"分组：
 *   · 别人已经回答（最直接）
 *   · 别人正在处理
 *   · 别人在场 / 别的人在说
 *   · 不重复（"我不重复列缺料清单"）
 */
const OTHERS_PATTERNS: readonly RegExp[] = [
  /已经(完整)?(回答|答|回复|说过|提到)/,
  /已经(有|被).{0,6}(回答|回复)/,
  /别人.{0,6}(已|正在|在)/,
  /其他.{0,6}(agent|人|成员).{0,8}(已|正在|在)/,
  /正在处理/,
  /不重复/,
  /没必要重复/,
  /有人.{0,6}(已经|在)/,
  /前面.{0,4}已经/,
  /刚刚.{0,6}(回答|说|回复)/,
];

/** 判断一条理由是否指向"别人"。 */
export function reasonMentionsOthers(reason: string): boolean {
  if (reason.trim() === '') return false;
  return OTHERS_PATTERNS.some((re) => re.test(reason));
}

/** 从唤醒记录算沉默统计。 */
export function analyzeSilence(records: readonly WakeRecordLike[]): SilenceStats {
  const decisions: Record<string, number> = {};
  let silence = 0;
  let silenceWithReason = 0;
  let silenceDueToOthers = 0;
  const samples: string[] = [];

  for (const r of records) {
    const decision = typeof r.decision === 'string' ? r.decision : 'UNKNOWN';
    decisions[decision] = (decisions[decision] ?? 0) + 1;

    if (decision !== 'WATCH' && decision !== 'WAIT') continue;
    silence += 1;

    const reason = typeof r.skippedReason === 'string' ? r.skippedReason : '';
    if (reason.trim() === '') continue;
    silenceWithReason += 1;

    if (reasonMentionsOthers(reason)) {
      silenceDueToOthers += 1;
      if (samples.length < 5) samples.push(reason.slice(0, 120));
    }
  }

  return {
    total: records.length,
    decisions,
    silence,
    silenceRatio: records.length === 0 ? 0 : silence / records.length,
    silenceWithReason,
    silenceDueToOthers,
    // 〔为什么分母用 silenceWithReason 而不是 silence〕
    // 没理由的沉默无法归因，算进分母会把比例稀释成"看起来很低"。
    // 报告里同时给出 silenceWithReason，人能看出分母有多大。
    silenceDueToOthersRatio:
      silenceWithReason === 0 ? 0 : silenceDueToOthers / silenceWithReason,
    samples,
  };
}

/** 读一个 agent 的全部唤醒记录并分析。 */
export async function analyzeAgentSilence(
  root: string,
  agentId: string,
): Promise<SilenceStats> {
  const p = agentPaths(root, agentId);
  const text = await readTextFile(p.wakes);
  if (text === null) return analyzeSilence([]);
  const records: WakeRecordLike[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line) as WakeRecordLike);
    } catch {
      // 坏行跳过——痕迹不是真相源
    }
  }
  return analyzeSilence(records);
}
