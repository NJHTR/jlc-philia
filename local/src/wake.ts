/**
 * 唤醒：谁在什么时候醒。
 *
 * 设计取舍（运行时 §3）：
 *   · **一条消息只唤醒该醒的 agent**，绝不广播。广播会让所有 agent 同时醒，
 *     既浪费又制造"抢话"——而真实群聊里没被 @ 的人也会看情况介入，
 *     所以需要两级判断：
 *       Tier 0（确定性）：点名我 / 单聊对方 / 我是这个会话里某任务的负责人
 *       Tier 1（可插拔）：关键词 / 领域 / 向量等轻量判断，由调用方注入
 *   · **合并唤醒**：agent 已在 turn 中时，新来的唤醒不排队 N 次，
 *     合并成"结束后再醒一次"，并保留最高优先级与最大 seq。
 *   · **沉默也要留痕**：`WATCH` 不是"没发生"，是"发生了并且决定不介入"。
 *     没有这条记录，就无法回答"它刚才为什么没回我"。
 *
 * 本模块不调模型：Tier 1 是一个注入的判分函数，默认恒为 0（不唤醒）。
 * 这样 R1 可以独立测试，装配模型判断留给 R3。
 */

import type { TurnLabel } from './turn.js';

export type WakeSource = 'MENTION' | 'DELEGATION' | 'MESSAGE' | 'HEARTBEAT';

/** 数值越大越优先；合并时取最大。 */
const PRIORITY: Readonly<Record<WakeSource, number>> = {
  MENTION: 3,
  DELEGATION: 2,
  MESSAGE: 1,
  HEARTBEAT: 0,
};

export function priorityOf(source: WakeSource): number {
  return PRIORITY[source];
}

// ── 事件 ────────────────────────────────────────────

export interface ConversationRef {
  conversationId: string;
  memberIds: readonly string[];
  /**
   * 哪些成员是 Agent。
   *
   * **必须显式给**：参与者同构意味着人也可以是成员，而唤醒只该发给 Agent —
   * 给人排唤醒是纯粹的错误。早期版本把 memberIds 全当 Agent，
   * 结果单聊里给人类成员排了唤醒。
   */
  agentIds: readonly string[];
  /** 单聊：成员恰好两人时，对方说话必然唤醒。 */
  isDirect: boolean;
}

export interface MessageEvent {
  kind: 'message';
  conversation: ConversationRef;
  seq: number;
  actorId: string;
  text: string;
  /** 被 @ 的 actorId。 */
  mentions: readonly string[];
  /** 这个会话里由哪些 agent 负责的任务——Tier 0 的一条规则。 */
  taskOwners?: readonly string[];
}

export interface DelegationEvent {
  kind: 'delegation';
  conversationId: string;
  seq: number;
  to: string;
  instruction: string;
}

export interface HeartbeatEvent {
  kind: 'heartbeat';
  agentIds: readonly string[];
}

export type WakeEvent = MessageEvent | DelegationEvent | HeartbeatEvent;

export interface WakeRequest {
  agentId: string;
  conversationId: string;
  source: WakeSource;
  /** 触发它的消息 seq；心跳为 null。 */
  seq: number | null;
  /** 为什么它该醒——进留痕，供人下钻。 */
  reason: string;
  /**
   * 同一次路由里，**还有哪些 agent 也被叫醒了**（不含自己）。
   *
   * ★ 这是阶段 C 的全部内容：让"沉默"变成理性的选择。
   *
   * 〔为什么需要〕运行时 §3.2 的唤醒记录样例里，`skippedReason` 写的是
   * **"别人在对话，与我无关"** —— 这句话证明设计**预期** agent 会因为
   * "别人在场"而不说话。但要让这个判断成立，它得先知道"别人在场"。
   * 不知道的情况下，"不回"不是一个理性选择，于是必然全员抢答。
   *
   * 〔为什么放在 WakeRequest 而不是装配时去查〕`routeEvent` 是唯一
   * 知道"这次谁被叫醒"的地方。装配阶段再去推算会重复一遍路由逻辑，
   * 两份实现迟早不一致。
   *
   * 〔注意〕这只是**事实**，不是规则。不要拿它来写
   * "如果别人也被唤醒了你就别说"——那就成了被否决的中央调度器（§17 #1）。
   */
  alsoWoken?: readonly string[];
  /**
   * 传播深度（阶段 D）。
   *
   * 人发的消息唤醒 agent 时是 0；agent 因另一条 agent 消息醒来时 +1。
   * 超过上限就不再向其他 agent 传播。
   *
   * 〔为什么这个字段在 WakeRequest 上〕因为它是"这次唤醒是怎么来的"的一部分，
   * 和 `source` / `reason` 同类。放进消息里会让唤醒层看不见因果链。
   */
  depth?: number;
}

// ── 路由（谁该醒） ──────────────────────────────────

export interface RouteOptions {
  /**
   * Tier 1：轻量相关度判断。返回 >= threshold 就唤醒。
   * 默认恒为 0 —— 即"群聊里没被点名就不醒"。
   */
  relevance?: (agentId: string, event: MessageEvent) => number;
  /** Tier 1 的唤醒阈值，默认 0.5。 */
  threshold?: number;
}

/**
 * 把事件路由成一组唤醒请求。
 *
 * 返回空数组是常态：群聊里一句"好"不应该唤醒任何人。
 */
export function routeEvent(event: WakeEvent, options: RouteOptions = {}): WakeRequest[] {
  const threshold = options.threshold ?? 0.5;
  const out: WakeRequest[] = [];

  if (event.kind === 'heartbeat') {
    for (const agentId of event.agentIds) {
      out.push({
        agentId,
        conversationId: '',
        source: 'HEARTBEAT',
        seq: null,
        reason: '心跳：检查是否有积压的活',
      });
    }
    return out;
  }

  if (event.kind === 'delegation') {
    // 委派只唤醒目标，不惊动会话里其他人
    out.push({
      agentId: event.to,
      conversationId: event.conversationId,
      source: 'DELEGATION',
      seq: event.seq,
      reason: '有人委派了任务给我',
    });
    return out;
  }

  const { conversation, seq, actorId, mentions, taskOwners = [] } = event;
  // 只考虑 Agent 成员：人是参与者，但不是唤醒目标
  const agents = conversation.agentIds.filter((id) => id !== actorId);

  // Tier 0 —— 点名
  const mentioned = new Set(mentions.filter((id) => id !== actorId));
  for (const agentId of agents) {
    if (mentioned.has(agentId)) {
      out.push({
        agentId,
        conversationId: conversation.conversationId,
        source: 'MENTION',
        seq,
        reason: '消息里点名了我',
      });
    }
  }

  // Tier 0 —— 单聊：对方说话必然唤醒
  if (conversation.isDirect) {
    for (const agentId of agents) {
      if (mentioned.has(agentId)) continue; // 已按 MENTION 记过，不重复
      out.push({
        agentId,
        conversationId: conversation.conversationId,
        source: 'MESSAGE',
        seq,
        reason: '这是单聊，对方直接对我说',
      });
    }
    return out;
  }

  // Tier 0 —— 我是这个会话里某任务的负责人
  const owners = new Set(taskOwners.filter((id) => id !== actorId));
  for (const agentId of agents) {
    if (mentioned.has(agentId) || !owners.has(agentId)) continue;
    out.push({
      agentId,
      conversationId: conversation.conversationId,
      source: 'MESSAGE',
      seq,
      reason: '我是这个会话里相关任务的负责人',
    });
  }

  // Tier 1 —— 注意力过滤。
  //
  // ★ 这里曾经是「有 relevance 才命中，否则群聊闲聊不惊动任何人」。
  // 那是错的：体系 §17 第 7 条把「必须被 @ 才能介入」列为**被否决的设计**，
  // 理由一句话——"真实群聊里有人没被 @ 也主动播报"。
  //
  // 而且运行时 §3.1 对 MESSAGE 的定义是"**否**——先过注意力过滤"，
  // 意思是"被唤醒后自己判断"，不是"不过滤就不唤醒"。
  // 我们的实现把过滤退化成了丢弃，于是群聊里不 @ 就永远不理。
  //
  // 现在的做法：
  //   · 给了 relevance 就用它算分（轻量判断，可以是关键词/领域）
  //   · 没给 relevance 就**默认唤醒**，让 agent 自己决定说还是不说
  //     （WATCH 是合法结果，而且有留痕——人能看到"它看了但没接话"）
  //
  // 〔代价〕群聊每条消息都会叫醒所有 agent 一次模型调用。
  // 文档明确接受这个代价：质量优先，成本用工程手段解决（§17 第 22 条）。
  for (const agentId of agents) {
    if (mentioned.has(agentId) || owners.has(agentId)) continue;

    if (options.relevance !== undefined) {
      const score = options.relevance(agentId, event);
      if (score < threshold) continue;
      out.push({
        agentId,
        conversationId: conversation.conversationId,
        source: 'MESSAGE',
        seq,
        reason: `内容与我相关（相关度 ${score.toFixed(2)}）`,
      });
      continue;
    }

    out.push({
      agentId,
      conversationId: conversation.conversationId,
      source: 'MESSAGE',
      seq,
      reason: '会话里有人说了一句，我看看要不要接',
    });
  }

  // ★ 给每条唤醒补上"还有谁也被叫醒了"。
  //
  // 在**出口统一补**而不是每处 push 时补：路由有六条分支（点名/单聊/负责人/
  // Tier1/心跳/委派），逐处补必然漏。出口只补一次，天然一致。
  for (const wake of out) {
    const others = out.map((w) => w.agentId).filter((id) => id !== wake.agentId);
    if (others.length > 0) wake.alsoWoken = Object.freeze([...new Set(others)]);
  }
  return out;
}

// ── 合并队列 ────────────────────────────────────────

interface AgentSlot {
  inTurn: boolean;
  /** 合并后的待唤醒；**每 agent 最多一个**，这就是"不排队 N 次"。 */
  pending: WakeRequest | null;
  /** 被合并了多少次，用于诊断。 */
  mergedCount: number;
  /** 合并进来的消息 seq，本轮可见范围会用到。 */
  mergedSeqs: number[];
}

export interface EnqueueResult {
  accepted: boolean;
  /** true 表示被合并进已有的待唤醒，而不是新排一个。 */
  merged: boolean;
  /** 合并后队列里待唤醒的数量（恒为 0 或 1）。 */
  pendingDepth: number;
}

/**
 * 唤醒队列。
 *
 * 核心不变量：**每个 agent 的待唤醒数量恒为 ≤ 1**。
 * 无论是 1 条还是 1000 条消息到达，都只合并成一次唤醒。
 */
export class WakeQueue {
  private readonly slots = new Map<string, AgentSlot>();

  private slot(agentId: string): AgentSlot {
    const existing = this.slots.get(agentId);
    if (existing) return existing;
    const fresh: AgentSlot = { inTurn: false, pending: null, mergedCount: 0, mergedSeqs: [] };
    this.slots.set(agentId, fresh);
    return fresh;
  }

  /** agent 开始跑 turn。 */
  beginTurn(agentId: string): void {
    const slot = this.slot(agentId);
    slot.inTurn = true;
    slot.pending = null; // 本轮已消费
    slot.mergedSeqs = [];
    slot.mergedCount = 0;
  }

  /** turn 结束。若期间有合并进来的唤醒，下一次 takeNext 会拿到它。 */
  endTurn(agentId: string): void {
    this.slot(agentId).inTurn = false;
  }

  isInTurn(agentId: string): boolean {
    return this.slot(agentId).inTurn;
  }

  enqueue(request: WakeRequest): EnqueueResult {
    const slot = this.slot(request.agentId);

    if (!slot.inTurn && slot.pending === null) {
      slot.pending = request;
      return { accepted: true, merged: false, pendingDepth: 1 };
    }

    // 合并：保留最高优先级、最大 seq；次数累加
    if (slot.pending === null) {
      slot.pending = request;
    } else {
      slot.pending = mergeWake(slot.pending, request);
    }
    slot.mergedCount += 1;
    if (request.seq !== null) slot.mergedSeqs.push(request.seq);

    return { accepted: true, merged: true, pendingDepth: 1 };
  }

  /** 取下一个可处理的唤醒；在 turn 中则返回 null（合并到结束之后）。 */
  takeNext(agentId: string): WakeRequest | null {
    const slot = this.slot(agentId);
    if (slot.inTurn) return null;
    const next = slot.pending;
    slot.pending = null;
    slot.mergedCount = 0;
    slot.mergedSeqs = [];
    return next;
  }

  /** 诊断：这个 agent 合并了多少条、涉及哪些 seq。 */
  diagnostics(agentId: string): { mergedCount: number; mergedSeqs: number[]; pendingDepth: number } {
    const slot = this.slot(agentId);
    return {
      mergedCount: slot.mergedCount,
      mergedSeqs: [...slot.mergedSeqs],
      pendingDepth: slot.pending === null ? 0 : 1,
    };
  }

  agentIds(): string[] {
    return [...this.slots.keys()];
  }
}

function mergeWake(a: WakeRequest, b: WakeRequest): WakeRequest {
  const pa = priorityOf(a.source);
  const pb = priorityOf(b.source);
  const winner = pb > pa ? b : a;
  const maxSeq = Math.max(a.seq ?? -1, b.seq ?? -1);

  // ★ alsoWoken 合并时取**并集**，不能直接丢掉。
  //
  // 〔为什么〕合并发生在"我还在跑 turn，期间又来了一条"。两条消息可能叫醒了
  // 不同的人——只留 winner 的那份会让 agent 误以为"只有 X 在场"，
  // 而实际上 Y 也被叫醒了。信息错比没信息更糟：它会基于错的在场判断决定说不说。
  const also = new Set<string>();
  for (const id of a.alsoWoken ?? []) if (id !== winner.agentId) also.add(id);
  for (const id of b.alsoWoken ?? []) if (id !== winner.agentId) also.add(id);

  return {
    agentId: winner.agentId,
    conversationId: winner.conversationId,
    source: winner.source,
    seq: maxSeq === -1 ? null : maxSeq,
    reason:
      pa === pb
        ? `${winner.reason}（合并了另一次同类唤醒）`
        : `${winner.reason}（合并了 ${winner === a ? b.source : a.source} 唤醒）`,
    ...(also.size > 0 ? { alsoWoken: Object.freeze([...also]) } : {}),
  };
}

/**
 * 仅供测试：暴露合并逻辑。
 *
 * 〔为什么允许这个出口〕合并时会丢掉 alsoWoken 是个**静默**缺陷——
 * 不报错、不崩，只是信息少了，然后 agent 基于错的在场判断做决定。
 * 这种缺陷只能靠直接断言合并结果来防，所以需要一个可测入口。
 */
export function mergeWakeForTest(a: WakeRequest, b: WakeRequest): WakeRequest {
  return mergeWake(a, b);
}

// ── 留痕（含沉默） ──────────────────────────────────

/** 决策标签；`SLEEP` 只在主动去睡时用，其余复用 turn 的派生标签。 */
export type WakeDecision = TurnLabel | 'SLEEP';

export interface WakeRecord {
  agentId: string;
  conversationId: string;
  source: WakeSource;
  seq: number | null;
  reason: string;
  decision: WakeDecision;
  /** decision 为 WATCH/WAIT 时，为什么不动手。 */
  skippedReason?: string;
  at: string;
}

export interface WakeLog {
  append(record: WakeRecord): void;
  list(filter?: { agentId?: string; conversationId?: string }): WakeRecord[];
}

export function createWakeLog(): WakeLog {
  const records: WakeRecord[] = [];
  return {
    append(record) {
      records.push(record);
    },
    list(filter = {}) {
      return records.filter(
        (r) =>
          (filter.agentId === undefined || r.agentId === filter.agentId) &&
          (filter.conversationId === undefined || r.conversationId === filter.conversationId),
      );
    },
  };
}

/**
 * 回答"它刚才为什么没回我"。
 *
 * 这是整个观测体系的最小可用诊断（运行时 §8.2）：
 * 找不到记录，就等于系统不可调试。
 */
export function explainSilence(
  log: WakeLog,
  agentId: string,
  conversationId: string,
): WakeRecord | null {
  const records = log.list({ agentId, conversationId });
  return records.length === 0 ? null : (records[records.length - 1] ?? null);
}
