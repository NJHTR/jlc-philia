/**
 * 会话级广播：把 agent 的实时增量推给所有在看这个会话的人。
 *
 * **为什么是进程内 pub/sub 而不是先落盘再读**：
 * 流式内容在生成过程中**还没完成**，不该进消息日志（日志是 append-only 的真相，
 * 只记完整消息）。所以增量走内存广播，完整后才落盘。
 *
 * **鲁棒性要求：**
 *   · 订阅者抛错不能影响其他订阅者，也不能中断 agent 的生成
 *   · 没有订阅者时是零开销（不能因为没人看而阻塞）
 *   · 慢消费者不能拖慢生产——队列有上限，超了就丢弃旧增量
 *     （宁可丢增量也不能让 agent 卡住；前端接到下一次增量会自然补齐）
 */

export type BroadcastKind =
  | 'reasoning'
  | 'content'
  | 'tool'
  /**
   * 整轮开始。**前端据此重置累积状态**。
   *
   * 必须整轮只发一次——如果每一步都发，前端会把之前累积的思考清掉，
   * 表现为"思考内容出来又消失，一直这样"。
   */
  | 'turn_start'
  /** 某一步开始。前端**不清空**累积内容，只是知道模型又开始调了。 */
  | 'step_start'
  | 'turn_end'
  | 'error';

export interface BroadcastEvent {
  /** 事件类型。 */
  kind: BroadcastKind;
  conversationId: string;
  agentId: string;
  /** 这一轮的唯一 id——前端据此把增量归到同一条"正在生成"的消息。 */
  turnId: string;
  /** 增量文本（kind 为 reasoning / content 时）。 */
  text?: string;
  /** 工具事件（kind 为 tool 时）。 */
  tool?: { name: string; args: string; ok: boolean; digest?: string; code?: string };
  /** 错误信息（kind 为 error 时）。 */
  error?: string;
  /** 序号——前端可据此丢弃乱序/重复。 */
  seq: number;
}

type Subscriber = (event: BroadcastEvent) => void;

/**
 * 每个会话一个频道，每频道最多 8 个订阅者（一个会话不会有很多窗口在看）。
 * 每个订阅者一个**有界队列**，满了就丢最老的增量。
 */
const MAX_SUBSCRIBERS = 8;
const MAX_QUEUE = 256;

interface Slot {
  subscriber: Subscriber;
  queue: BroadcastEvent[];
  draining: boolean;
}

class Channel {
  private readonly slots: Slot[] = [];
  private counter = 0;

  subscribe(subscriber: Subscriber): () => void {
    if (this.slots.length >= MAX_SUBSCRIBERS) {
      // 满了：退掉最老的那个（大概是关掉的窗口没来得及 unsubscribe）
      this.slots.shift();
    }
    const slot: Slot = { subscriber, queue: [], draining: false };
    this.slots.push(slot);

    return () => {
      const index = this.slots.indexOf(slot);
      if (index >= 0) this.slots.splice(index, 1);
    };
  }

  publish(event: Omit<BroadcastEvent, 'seq'>): void {
    if (this.slots.length === 0) return;
    this.counter += 1;
    const full: BroadcastEvent = { ...event, seq: this.counter };

    for (const slot of this.slots) {
      // 有界队列：超了就丢最老的。丢增量比卡住 agent 好得多。
      if (slot.queue.length >= MAX_QUEUE) slot.queue.shift();
      slot.queue.push(full);
      if (!slot.draining) {
        slot.draining = true;
        // 异步排空，避免订阅者的同步异常影响 publish 的调用方
        queueMicrotask(() => this.drain(slot));
      }
    }
  }

  private drain(slot: Slot): void {
    try {
      for (;;) {
        const next = slot.queue.shift();
        if (next === undefined) break;
        try {
          slot.subscriber(next);
        } catch {
          // 单个订阅者出错不影响别人，也不中断 agent
        }
      }
    } finally {
      slot.draining = false;
    }
  }

  subscriberCount(): number {
    return this.slots.length;
  }
}

export class Broadcaster {
  private readonly channels = new Map<string, Channel>();

  subscribe(conversationId: string, subscriber: Subscriber): () => void {
    let channel = this.channels.get(conversationId);
    if (channel === undefined) {
      channel = new Channel();
      this.channels.set(conversationId, channel);
    }
    const unsubscribe = channel.subscribe(subscriber);

    return () => {
      unsubscribe();
      // 频道空了就回收，避免长期运行时 Map 无限增长
      const c = this.channels.get(conversationId);
      if (c !== undefined && c.subscriberCount() === 0) {
        this.channels.delete(conversationId);
      }
    };
  }

  publish(event: Omit<BroadcastEvent, 'seq'>): void {
    this.channels.get(event.conversationId)?.publish(event);
  }

  /** 有人在看吗——没人看时可以跳过增量回调的开销。 */
  hasSubscribers(conversationId: string): boolean {
    return (this.channels.get(conversationId)?.subscriberCount() ?? 0) > 0;
  }
}
