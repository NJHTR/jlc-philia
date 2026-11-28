/**
 * 同题抢答 → 自我认知。
 *
 * ── 这是 C 的第三种尝试，机制不同 ──────────────────
 *
 * 前两次都想在**唤醒时**提供信息：
 *   第 40 轮：还有谁被叫醒（静态事实）→ 无效
 *   第 60 轮：此刻还有谁正在处理（动态事实）→ 仍 5/5
 *
 * 结论（第 61 轮指标）：因"别人在场"而沉默只占 3–6%。
 *
 * 〔为什么前两次结构上不可能成功〕所有 agent 是**同时**被唤醒的，
 * 那一刻谁都没说话——"有人已答"这个信息在唤醒时不存在。
 * 再提供任何"当下"的信息都不会改变这一点。
 *
 * ── 第三次的思路：让它**事后**学到 ────────────────
 *
 * 这一轮跑完后，代码可以知道："我和另一个 agent 对同一条消息都发言了"。
 * 那是**事后才知道**的事实，但可以写成一条 `self` 记忆：
 *
 *   "在群里被问到 X 时，我和 a-writer 同时各说了一遍"
 *
 * 下次唤醒时，这条记忆**在提示里**（如果它被确认或复现）。
 * 于是它不是"系统的规则"，而是"我自己记住的教训"。
 *
 * 〔为什么这符合文档〕记忆 §1.2 的三分法里 `self` 就是"关于我自己"。
 * 而 §17 #1 否决的是"中央调度器决定谁说话"——记忆不是调度器，
 * 它是 agent 自己的经验，用不用由它判断。
 *
 * ── 边界 ─────────────────────────────────────────
 *
 * 这里**只记录事实**，不写"所以下次别回"。claim 写的是"发生过什么"，
 * falsifiable 是"下次同类情况只有一个人回"。**判断留给 agent。**
 */

/** 一次同题发言的观察。 */
export interface OverlapObservation {
  /** 触发这条的 seq。 */
  seq: number;
  conversationId: string;
  /** 我自己的名字（写进 claim 更具体）。 */
  selfId: string;
  /** 同时发言的其他 agent。 */
  others: readonly string[];
  /** 这条消息的简要内容（截断，用于让记忆具体）。 */
  topic: string;
}

/** 同题发言的最大主题长度。 */
const MAX_TOPIC_CHARS = 40;

function briefTopic(raw: string): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat === '') return '（内容为空）';
  return flat.length > MAX_TOPIC_CHARS ? `${flat.slice(0, MAX_TOPIC_CHARS - 1)}…` : flat;
}

/**
 * 把"我和别人同时发言"转成 `self` 候选。
 *
 * 〔为什么 evidence 用 wake 而不是 message〕来源是"我们两个都发了言"
 * 这个**行为事实**，不是某句话的内容。用 message 证据会误导人
 * 以为因果在某段文字上。
 */
export function overlapToCandidate(obs: OverlapObservation): {
  category: 'self';
  claim: string;
  falsifiable: string;
  layer: 'SEMANTIC';
  scope: 'SELF';
  scopeRef: string;
  evidence: Array<{ kind: 'wake'; agentId: string; seq: number | null; decision: string }>;
  surprise: number;
  confidence: number;
  importance: number;
  selfShield: {
    symptom: string;
    cause: string;
    fix: string;
    verification: string;
    stopRule: string;
  };
} {
  const others = [...obs.others].sort().join('、');
  const topic = briefTopic(obs.topic);

  return {
    category: 'self',
    claim:
      `在群里被问到「${topic}」时，我和 ${others} 对同一条消息（seq ${obs.seq}）` +
      '各自都说了一遍，内容重叠',
    // ★ 反例必须具体：下次同类情况若只有一个人回，这条就不成立
    falsifiable:
      '若之后再遇到同类群聊提问时，只有一个 agent 发言（其他人选择沉默或推迟），' +
      '则这条不再成立',
    layer: 'SEMANTIC',
    scope: 'SELF',
    scopeRef: 'self',
    evidence: [
      { kind: 'wake', agentId: obs.selfId, seq: obs.seq, decision: 'SPEAK' },
      ...obs.others.map((id) => ({
        kind: 'wake' as const,
        agentId: id,
        seq: obs.seq,
        decision: 'SPEAK',
      })),
    ],
    // 同题重复发言的"意外"程度高于搁置：它说明我没看别人在不在说
    surprise: 0.6,
    confidence: 0.3,
    importance: 3,
    selfShield: {
      symptom: `同一条消息（seq ${obs.seq}）上，${obs.selfId} 与 ${others} 都发了言`,
      cause: '被唤醒时只看得到"这条消息"，看不到"别人也在处理"。' +
        '而所有人是同时被唤醒的，所以那一刻确实没有"别人已经回答"这个事实',
      fix: '下次遇到群聊提问，可以先决定"这条由我来答吗"——' +
        '如果要答，就答得深一些（别人答过的部分不重复）',
      verification: '同类群聊提问里，只有一个 agent 发言，或者两个发言内容不重叠',
      stopRule: '若发现自己正在重复别人已经说过的内容，就停下来改成补充或直接不说',
    },
  };
}

/**
 * 从一轮的结果里判断是否发生了同题抢答。
 *
 * 〔什么时候算"抢答"〕我发言了，且**在我发言之前**已经有别人对同一条 seq 发过言，
 * 或者在我发言之后别人也发了言。两者都算——关键是**同一条消息被多人回答**。
 *
 * 返回 null 表示没有发生（不该产出记忆）。
 */
export function detectOverlap(input: {
  selfSpoke: boolean;
  selfId: string;
  seq: number | null;
  conversationId: string;
  topic: string;
  /** 同一条 seq 上发过言的其他 agent（去重）。 */
  othersOnSameSeq: readonly string[];
}): OverlapObservation | null {
  if (!input.selfSpoke) return null;
  if (input.seq === null) return null;
  const others = [...new Set(input.othersOnSameSeq)].filter((id) => id !== input.selfId).sort();
  if (others.length === 0) return null;
  return {
    seq: input.seq,
    conversationId: input.conversationId,
    selfId: input.selfId,
    others,
    topic: input.topic,
  };
}
