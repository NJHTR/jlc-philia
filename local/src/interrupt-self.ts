/**
 * 「干活时被人插话」→ `self` 候选。
 *
 * ══════════════════════════════════════════════════
 * 为什么用"时序事实"而不是"识别叫停意图"
 * ══════════════════════════════════════════════════
 *
 * 协作 §8.3「没有打断」：
 *
 *   > 人想插话时，就是发一条消息——因为他在这个会话里，本来就能说话。
 *   > **系统不需要识别"这是打断"。** 一旦系统去判断"这是插话/这是指令/
 *   > 这是打断"，它就开始替人猜意图了。
 *   >
 *   > | 不需要的 | 原因 |
 *   > | `interrupt()` 原语 | 发消息就够了 |
 *   > | "谁有权打断"的权限 | 你在群里，你本来就能说 |
 *
 * 所以我**不判断**"这条消息是不是叫停"。我只记录一个**可观察的时序事实**：
 *
 *   > 我这一轮从开始到结束之间，有人的消息进来了。
 *
 * 这个事实不需要理解意图，但它正是"人的干预"的可观测形式——
 * **人在我干活的时候说话了**。
 *
 * ══════════════════════════════════════════════════
 * 为什么这值得记成记忆
 * ══════════════════════════════════════════════════
 *
 * 记忆 §1.6.4 的重放优先级表：
 *
 *   > | 情况 | surprise | 重放优先级 |
 *   > | 被人类纠正 | 高 | **最先** |
 *
 * 而 §1.6.4 的截断保留优先级里：
 *
 *   > ① 未完成的任务相关消息
 *   > ② **被人类纠正过的消息**
 *
 * **"人的干预"是最高优先级的经验来源。** 它不是控制信号，是学习信号。
 *
 * 这也是 codex 的做法（`codex-rs/memories/write/templates/memories/
 * stage_one_system.md`）：
 *
 *   > · what the user repeatedly asks for, corrects, or **interrupts to enforce**
 *   > · If the user interrupts because the agent overreached...
 *   > · if the user interrupts, this may indicate they want more clarification,
 *   >   control, or discussion
 *
 * codex 也有 `turn/interrupt`，但那是**客户端取消自己的 turn**（等价于终端
 * Ctrl+C，参数是 `(thread_id, turn_id)`，取消**一个** turn），
 * 不是一个"暂停所有 agent"的全局开关。两者不是一回事。
 */

/** 一次"干活时被人插话"的观察。 */
export interface InterruptionObservation {
  conversationId: string;
  /** 我这一轮在处理哪条消息。 */
  wakeSeq: number;
  /** 我这一轮用的时间（毫秒）。 */
  durationMs: number;
  /** 期间插进来的人的消息（按 seq 升序，已截断）。 */
  interruptions: ReadonlyArray<{
    seq: number;
    actorId: string;
    excerpt: string;
  }>;
}

/** 摘录的最大长度（记忆要短才能进索引）。 */
const MAX_EXCERPT_CHARS = 60;

function brief(raw: string): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (flat === '') return '';
  return flat.length > MAX_EXCERPT_CHARS
    ? `${flat.slice(0, MAX_EXCERPT_CHARS - 1)}…`
    : flat;
}

/**
 * 判断这一轮是否被人插话了。
 *
 * 〔输入为什么是"消息列表 + 时间窗"而不是"事件"〕因为不需要事件。
 * 一轮的开始/结束时间与消息的 ts 都是已知的，**纯函数就能判断**。
 * 引入事件会让它依赖时序竞态，反而不可测。
 *
 * 〔为什么只看人〕agent 之间的插话属于正常对话（阶段 D 的互相对话），
 * 不是"人的干预"。混进来会让这条记忆失去焦点。
 */
export function detectInterruption(input: {
  conversationId: string;
  wakeSeq: number;
  startedAt: number;
  endedAt: number;
  messages: ReadonlyArray<{
    seq: number;
    actorId: string;
    kind?: string;
    text?: string;
    ts: string;
  }>;
  /** 判断某 actor 是不是人。 */
  isHuman: (actorId: string) => boolean;
}): InterruptionObservation | null {
  const seen: Array<{ seq: number; actorId: string; excerpt: string }> = [];

  for (const m of input.messages) {
    if (m.seq <= input.wakeSeq) continue;
    if (!input.isHuman(m.actorId)) continue;
    const at = Date.parse(m.ts);
    if (Number.isNaN(at)) continue;
    // ★ 只算**这一轮进行期间**发生的。之后才来的消息不是"干预"。
    if (at <= input.startedAt || at > input.endedAt) continue;
    const excerpt = brief(m.text ?? '');
    if (excerpt === '') continue;
    seen.push({ seq: m.seq, actorId: m.actorId, excerpt });
  }

  if (seen.length === 0) return null;
  return {
    conversationId: input.conversationId,
    wakeSeq: input.wakeSeq,
    durationMs: Math.max(0, input.endedAt - input.startedAt),
    interruptions: seen.slice(-3), // 最多留 3 条，避免 claim 过长
  };
}

/**
 * 把观察转成 `self` 候选。
 *
 * 〔claim 写什么〕只写"发生了什么"，**不写"所以下次该怎样"**。
 * 与第 53/59/63 轮一致：判断留给 agent，代码只记录事实。
 */
export function interruptionToCandidate(obs: InterruptionObservation): {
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
  const who = [...new Set(obs.interruptions.map((x) => x.actorId))].sort().join('、');
  const first = obs.interruptions[0];
  const seconds = Math.max(1, Math.round(obs.durationMs / 1000));

  const claim =
    `处理 seq ${obs.wakeSeq} 这条消息时（耗时约 ${seconds} 秒），` +
    `${who} 在期间又插了一句「${first?.excerpt ?? ''}」` +
    (obs.interruptions.length > 1 ? `（共 ${obs.interruptions.length} 条）` : '');

  return {
    category: 'self',
    claim,
    // ★ 反例必须具体到可观察：下次同类活若没人插话，这条就不再成立
    falsifiable:
      '若之后再处理同类消息时，从开始到结束期间没有人的消息进来，则这条不再成立',
    layer: 'SEMANTIC',
    scope: 'SELF',
    scopeRef: 'self',
    evidence: [
      { kind: 'wake', agentId: obs.conversationId, seq: obs.wakeSeq, decision: 'SPEAKING' },
      ...obs.interruptions.map((x) => ({
        kind: 'wake' as const,
        agentId: x.actorId,
        seq: x.seq,
        decision: 'INTERRUPTED_DURING_TURN',
      })),
    ],
    // 记忆 §1.6.4：「被人类纠正 → 高 → 最先」
    surprise: 0.8,
    confidence: 0.3,
    importance: 4,
    selfShield: {
      symptom: `答 seq ${obs.wakeSeq} 期间，${who} 插了 ${obs.interruptions.length} 条消息`,
      cause:
        '我在这一轮里花的时间偏长，或者我在做的方向不是对方想要的——' +
        '对方等不及就先说了',
      fix:
        '遇到同类问题，先把"我打算怎么做"用一两句说出来再动手；' +
        '如果确实要长时间查证，先说一句"我去查一下，大概几十秒"',
      verification: '同类消息处理期间，没有人的插话',
      stopRule: '若一次插话后我仍然继续同样的方向，而对方又插了一次，就停下来先确认再动手',
    },
  };
}
