/**
 * agent 之间的消息路由（阶段 D）。
 *
 * 依据：
 *   · 协作 §5.7「没有发言人、没有轮次、没有抢麦……谁想说谁说」
 *   · 协作 §18.2 风险表：「退化闲聊 | **多 LLM 互相客气、无限寒暄** |
 *     Tier1 注意力过滤 + 性格与示范 + **人可随时叫停**」
 *     —— 这条风险的存在本身就证明 agent 之间**应该**能对话
 *
 * ── 这个文件要解决什么 ────────────────────────────
 *
 * 之前的断层：`notifyWorkers` 只在 HTTP POST（人发消息）里调用；
 * agent 落盘消息走 `appendToMirror`，**从不通知别人**。
 * 所以 agent 之间根本无法对话——不是它们不想说，是从来不知道。
 *
 * ── 防循环的三层（缺一不可）────────────────────────
 *
 * ① **传播深度**：一条消息带 `depth`。人发的消息 depth = 0；
 *    agent 因另一条 agent 消息而醒时，它产生的消息 depth = 上一条 + 1。
 *    超过 `maxDepth` 就不再向其他 agent 传播。
 *
 *    〔为什么不叫"限制说话"〕它限制的是**自动唤醒的传播**，不是说话本身。
 *    agent 依然可以说，只是它说的话不再自动惊动别人。
 *
 * ② **一轮只通知一次**：一个 turn 里可能连发 5 条 burst（§5.4）。
 *    逐条通知会让别人收到 5 次唤醒、跑 5 次模型——这正是"无限对喊"的开端。
 *    所以按 turn 合并：一轮结束只 publish 一次。
 *
 * ③ **人可随时叫停**：文档 §18.2 明确要求的能力。
 *    暂停后 agent 消息不再自动传播（人发消息仍然正常唤醒——人在主动说话）。
 *
 * ── 明确不做的事（§17 已否决）────────────────────
 *
 *   ❌ `maxConsecutiveTurns`（#3）：不许限制"一个人最多连发几条"
 *   ❌ 「没有新信息就不说话」（#4）：不许把附和当噪音过滤
 *   ❌ 连续沉默指数退避（#8）：不许因沉默降低唤醒概率
 */

import type { ConversationRef } from './wake.js';

export interface PeerMessage {
  conversationId: string;
  /** 最后一条消息的 seq（用最新那条代表这次发言）。 */
  seq: number;
  /** 说话者。不会被通知自己。 */
  actorId: string;
  text: string;
  /** 传播深度。人发的消息为 0。 */
  depth: number;
}

export interface PeerNotifyResult {
  /** 通知了哪些 agent。 */
  notified: string[];
  /** 为什么没通知（留痕用）。 */
  skipped?: 'DEPTH_EXCEEDED' | 'PAUSED' | 'NO_PEERS';
}

/** 收到通知后要做什么（由 serve 接上 worker.onMessage）。 */
export type PeerSink = (
  message: PeerMessage,
  conversation: ConversationRef,
) => Promise<void>;

/** 默认传播深度上限。 */
const DEFAULT_MAX_DEPTH = 2;

export class PeerBus {
  /**
   * 内部存的是**已绑定会话快照**的单参数函数。
   *
   * 〔为什么与 PeerSink 分开两个类型〕对外要 conv（调用方需要知道成员构成），
   * 对内不要——conv 已经在 register 时解析好了。混用一个类型会让
   * publish 里不得不造一个占位 conv，而占位 conv 会让路由判断出错。
   */
  private readonly sinks = new Map<string, (message: PeerMessage) => Promise<void>>();
  private readonly conversations = new Map<string, ConversationRef>();
  private paused = false;
  private readonly maxDepth: number;

  constructor(options: { maxDepth?: number } = {}) {
    this.maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  }

  /**
   * 登记一个 agent 的收信方式。
   *
   * 〔为什么要在登记时给 conversation 快照〕路由需要知道"哪些成员是 agent"、
   * "是否单聊"。这些事实在会话 meta 里，而 worker 手里没有。
   * 由 serve 在登记时提供，比让每个 agent 自己去读 meta 更省、也更一致。
   */
  register(
    agentId: string,
    conversations: () => Promise<Array<{ conversationId: string; conv: ConversationRef }>>,
    sink: PeerSink,
  ): void {
    this.sinks.set(agentId, async (message) => {
      // ★ 必须用**查到的真实 conv**，不能用占位对象。
      //
      // 〔为什么〕唤醒路由要用 conv.agentIds 判断"谁在场"、用 isDirect 判断
      // 是否单聊。占位对象（memberIds: []）会让路由认为这个会话没有别的 agent，
      // 于是 alsoWoken 为空、presence 段说"只唤醒了你"——**信息全错**。
      const list = await conversations().catch(() => []);
      const hit = list.find((x) => x.conversationId === message.conversationId);
      if (hit === undefined) return; // 这个 agent 不在该会话里
      await sink(message, hit.conv);
    });
  }

  unregister(agentId: string): void {
    this.sinks.delete(agentId);
  }

  /** 人可随时叫停自动传播（§18.2 的对策）。 */
  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  isPaused(): boolean {
    return this.paused;
  }

  /**
   * 一条 agent 消息落盘后，通知同会话的其他 agent。
   *
   * 返回通知结果——**调用方要把它写进留痕**，
   * 否则"为什么没人接话"又会变成不可解释的事。
   */
  async publish(message: PeerMessage): Promise<PeerNotifyResult> {
    // ③ 暂停开关
    if (this.paused) return { notified: [], skipped: 'PAUSED' };

    // ① 传播深度
    //
    // 〔为什么 depth 由发送方带、而不是这里自己数〕因为合并唤醒会打断计数。
    // 让 depth 跟着消息走，因果链才清楚：这条消息是第几跳。
    if (message.depth > this.maxDepth) {
      return { notified: [], skipped: 'DEPTH_EXCEEDED' };
    }

    const notified: string[] = [];
    for (const [agentId, sink] of this.sinks) {
      if (agentId === message.actorId) continue; // 不通知自己
      try {
        await sink(message);
        notified.push(agentId);
      } catch {
        // 单个 agent 收信失败不该影响其他人，也不该让发送方失败
      }
    }

    return notified.length > 0 ? { notified } : { notified: [], skipped: 'NO_PEERS' };
  }
}

/**
 * "谁正在处理这条消息"——群聊里"正在输入"的等价物。
 *
 * ── 为什么这个信息能解决抢答 ──────────────────────
 *
 * 第 40 轮我加过"还有谁被叫醒了"，实测**无效**（仍 5/5 全员回）。
 * 原因后来想清楚了：
 *
 *   所有 agent 是**同时**被唤醒的。那一刻**谁都没说话**——
 *   所以"有人已经回了"这个信息在唤醒时根本不存在。
 *   而"有人也在场"是个**静态**事实，它不随时间变化，也就无法告诉 agent
 *   "该不该现在说"。
 *
 * 人类群聊靠的不是"知道有人在"，而是**看到别人正在打字**。
 * 那是一个**动态**事实：此刻有人正在处理，我可以等。
 *
 * 所以这里记录"谁正在处理哪个 seq"，并在装配时如实告诉 agent。
 *
 * ── 边界（不越线）────────────────────────────────
 *
 * 它只说"X 正在处理这条"。**不说"所以你别回"** ——
 * 那是规则，是 §17 #1 否决的中央调度器。
 */
export class InFlight {
  /** key = conversationId + '#' + seq */
  private readonly holders = new Map<string, Set<string>>();

  private static key(conversationId: string, seq: number): string {
    return `${conversationId}#${seq}`;
  }

  /** 开始处理：登记自己。 */
  begin(conversationId: string, seq: number, agentId: string): void {
    const k = InFlight.key(conversationId, seq);
    let set = this.holders.get(k);
    if (set === undefined) {
      set = new Set();
      this.holders.set(k, set);
    }
    set.add(agentId);
  }

  /** 结束处理：撤销登记，并在空了以后回收 key（避免长期运行内存涨）。 */
  end(conversationId: string, seq: number, agentId: string): void {
    const k = InFlight.key(conversationId, seq);
    const set = this.holders.get(k);
    if (set === undefined) return;
    set.delete(agentId);
    if (set.size === 0) this.holders.delete(k);
  }

  /**
   * 除了我之外，还有谁正在处理这条。
   *
   * 返回排序后的数组，保证同一状态产生同样的文本（可测试、可审计）。
   */
  othersOn(conversationId: string, seq: number, selfId: string): string[] {
    const set = this.holders.get(InFlight.key(conversationId, seq));
    if (set === undefined) return [];
    return [...set].filter((id) => id !== selfId).sort();
  }

  /** 当前登记总数（诊断用）。 */
  size(): number {
    let n = 0;
    for (const set of this.holders.values()) n += set.size;
    return n;
  }

  // ── 已发言记录 ──────────────────────────────────
  //
  // 〔为什么和"正在处理"分开〕它们是两个不同的事实：
  //   · "正在处理"是瞬时的（开始到现在结束），用于唤醒时的在场提示
  //   · "已发言"是永久的（这条消息上谁说过话），用于**事后**判定同题抢答
  // 混在一起会让"处理完了"看起来像"没说过话"。
  //
  // 〔为什么存在内存里而不是落盘〕它只用于当轮的判定；跨轮的信息
  // 在消息流里（谁发了言就是消息）。落盘会变成第二份真相。

  /** key = conversationId + '#' + seq → 发过言的 agent 集合 */
  private readonly speakers = new Map<string, Set<string>>();

  /** 记录"我在这个 seq 上发了言"。 */
  markSpoke(conversationId: string, seq: number, agentId: string): void {
    const k = InFlight.key(conversationId, seq);
    let set = this.speakers.get(k);
    if (set === undefined) {
      set = new Set();
      this.speakers.set(k, set);
    }
    set.add(agentId);
  }

  /**
   * 这个 seq 上除了我之外，还有谁发过言。
   *
   * 返回排序后的数组（可复现）。
   */
  othersSpokeOn(conversationId: string, seq: number, selfId: string): string[] {
    const set = this.speakers.get(InFlight.key(conversationId, seq));
    if (set === undefined) return [];
    return [...set].filter((id) => id !== selfId).sort();
  }

  /** 清掉过老的记录（避免长期运行内存涨）。 */
  pruneSpeakers(keepSeqs: ReadonlySet<string>): number {
    let removed = 0;
    for (const k of [...this.speakers.keys()]) {
      if (!keepSeqs.has(k)) {
        this.speakers.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}
