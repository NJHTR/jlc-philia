/**
 * 运行时主循环：把五个模块串起来跑。
 *
 * 为什么需要它：`wake` / `assemble` / `turn` / `taskboard` 现在**只在测试里被调用**。
 * 没有这一层，接模型也没有地方接。
 *
 * 一轮 step 的顺序（运行时 §2 的落地）：
 *
 *   ① 取唤醒      从队列里拿一个；没有 → 去睡（不是空转）
 *   ② 标记在跑    beginTurn（turn 期间到来的唤醒会被合并，不排队）
 *   ③ 装配        用唤醒的 seq 作为 watermark
 *   ④ 装配失败    CONTEXT_TOO_SMALL → 不跑 turn，记一条 SKIPPED 留痕
 *   ⑤ 决策        由调用方注入（真实实现调模型；测试用桩）
 *   ⑥ 跑 turn     校验 + 提交
 *   ⑦ 留痕        写 WakeRecord，包括沉默
 *   ⑧ 结束        endTurn（合并的唤醒会在下一次 step 拿到）
 *
 * **这里不调模型。** `decide` 是一个注入的函数——这样运行时可以独立测试，
 * 也能换不同模型而不改这里的代码。
 */

import type { TurnDecision, TurnDrivers, TurnPermissions, TurnTrace } from './turn.js';
import { runTurn, type TurnAction } from './turn.js';
import type { WakeLog, WakeRequest, WakeQueue } from './wake.js';
import type { AssembleResult, Segment } from './assemble.js';
import { assemble } from './assemble.js';

/** 一次 step 的结果。 */
export interface RuntimeStep {
  /** 取到的唤醒；null 表示没活可做（去睡了）。 */
  wake: WakeRequest | null;
  /** 装配结果；没跑装配则为 null。 */
  context: AssembleResult | null;
  /** turn 的执行记录；没跑 turn 则为 null。 */
  trace: TurnTrace | null;
  /** 为什么没跑 turn。 */
  skipped: 'IDLE' | 'CONTEXT_TOO_SMALL' | 'DECISION_FAILED' | null;
  /** 决策抛错时的信息。 */
  error: string | null;
  /**
   * 沉默原因（WATCH / WAIT / SKIPPED 时有值）。
   *
   * 〔为什么从 runtime 暴露出去〕之前 worker 自己又算了一遍，只算了 SKIPPED，
   * 于是 WAIT 的留痕永远是空的。同一件事有两份实现，修了一份另一份还在。
   * 现在只算一次，worker 直接用。
   */
  skippedReason?: string;
}

export interface RuntimeDeps {
  agentId: string;
  conversationId: string;
  wakeQueue: WakeQueue;
  wakeLog: WakeLog;
  /** 给唤醒与待办，产出要装配的段。 */
  collectSegments: (wake: WakeRequest) => Segment[] | Promise<Segment[]>;
  /** 模型窗口；装配用它算预算。 */
  windowTokens: number;
  /** 决策函数：真实实现调模型，测试用桩。 */
  decide: (
    context: AssembleResult,
    wake: WakeRequest,
  ) => TurnDecision | Promise<TurnDecision>;
  /** turn 的提交驱动。 */
  drivers: TurnDrivers;
  /** 权限上下文；可为函数以便每轮重算。 */
  permissions: () => TurnPermissions | Promise<TurnPermissions>;
  /** 时钟，便于测试。 */
  now?: () => number;
  /** turnId 生成，便于测试。 */
  nextTurnId?: () => string;
}

export class AgentRuntime {
  private readonly deps: RuntimeDeps;
  private stepCount = 0;
  /**
   * 附到本轮消息上的额外信息（工具轨迹）。
   *
   * 运行时**不知道**它的形状——只负责把这个不透明的值转发给驱动层。
   * 这样"轨迹是什么"的知识只存在于产生它（tool-loop）和使用它（驱动）的两端。
   */
  private messageExtra: { trace?: unknown; reasoning?: string } | undefined;

  /** 跑一步之前设置；下一步会清空。 */
  setMessageExtra(extra: { trace?: unknown; reasoning?: string } | undefined): void {
    this.messageExtra = extra;
  }

  constructor(deps: RuntimeDeps) {
    this.deps = deps;
  }

  /**
   * 跑一轮。
   *
   * 没有唤醒时返回 `skipped: 'IDLE'` —— 调用方据此决定是睡还是退出。
   * **不空转**：不要用 `while(true) step()`，那会烧 CPU。
   */
  async step(wakeOverride?: WakeRequest | null): Promise<RuntimeStep> {
    const now = this.deps.now ?? Date.now;
    // 允许调用方把已经取出的唤醒直接传进来。
    // 为什么需要：常驻 worker 在收件箱上等待时已经 `takeNext` 过，
    // 如果再塞回队列让 step 重新取，多一次往返且容易漏标记。
    const wake =
      wakeOverride === undefined ? this.deps.wakeQueue.takeNext(this.deps.agentId) : wakeOverride;

    if (wake === null) {
      return { wake: null, context: null, trace: null, skipped: 'IDLE', error: null };
    }

    const conversationId = wake.conversationId || this.deps.conversationId;

    // 标记在跑：期间到来的唤醒会被合并，结束后再醒一次
    this.deps.wakeQueue.beginTurn(this.deps.agentId);

    try {
      // ③ 装配：watermark 用唤醒那条的 seq
      const segments = await this.deps.collectSegments(wake);
      /**
       * 装配的 watermark 必须与 collectSegments 内部用的是同一个截止，
       * 否则会出现"段被收集了、又被 watermark 过滤掉"的空上下文。
       *
       * 〔具体错误〕心跳的 wake.seq 是 null，这里原本 `?? 0` 会让所有
       * seq > 0 的段（也就是全部）在装配里被当成"还没发生的未来"滤掉。
       * collectSegments 那边已经改成用消息流末尾，这里必须跟上。
       */
      const context = assemble({
        segments,
        windowTokens: this.deps.windowTokens,
        contextWatermark:
          wake.seq ??
          segments.reduce((max, s) => (s.seq !== undefined && s.seq > max ? s.seq : max), 0),
      });

      // ④ 装配失败 → 不跑 turn。信息不全的 agent 比不动的 agent 更危险。
      if (!context.ok) {
        this.deps.wakeLog.append({
          agentId: this.deps.agentId,
          conversationId,
          source: wake.source,
          seq: wake.seq,
          reason: wake.reason,
          decision: 'WATCH',
          skippedReason: `装配失败（${context.reason ?? '未知'}），本轮不动手`,
          at: new Date(now()).toISOString(),
        });
        return {
          wake,
          context,
          trace: null,
          skipped: 'CONTEXT_TOO_SMALL',
          error: null,
        };
      }

      // ⑤ 决策
      let decision: TurnDecision;
      try {
        decision = await this.deps.decide(context, wake);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        this.deps.wakeLog.append({
          agentId: this.deps.agentId,
          conversationId,
          source: wake.source,
          seq: wake.seq,
          reason: wake.reason,
          decision: 'WATCH',
          skippedReason: `决策失败：${message}`,
          at: new Date(now()).toISOString(),
        });
        return { wake, context, trace: null, skipped: 'DECISION_FAILED', error: message };
      }

      // ⑥ 跑 turn
      this.stepCount += 1;
      const turnId = this.deps.nextTurnId?.() ?? `${this.deps.agentId}-turn-${this.stepCount}`;
      const trace = await runTurn({
        turnId,
        agentId: this.deps.agentId,
        conversationId,
        decision,
        permissions: await this.deps.permissions(),
        drivers: this.deps.drivers,
        contextWatermark: wake.seq ?? 0,
        ...(this.messageExtra === undefined ? {} : { messageExtra: this.messageExtra }),
        now,
      });

      // ⑦ 留痕：**包括沉默**。没有这条就无法回答"它为什么没回"。
      //
      // 〔为什么 WAIT 也要填〕第一版只填了 WATCH。
      // 但 WAIT（稍后回）才是最需要解释的状态：
      //   人看到"它读了但没回"，会以为它漏了；实际上它是**主动选择**推迟。
      // 运行时 §3.2 的样例里 decision 是 WATCH，但真实会话里 WAIT 更常见——
      // 只填 WATCH 等于漏掉了绝大多数沉默。
      //
      // 〔为什么要带 seq〕只说"我先不回"没有信息量；
      // 说"我把 seq 47 推迟了"才能让人核对是哪条、多久还没回。
      const skippedReason =
        trace.state === 'SKIPPED'
          ? `校验未通过：${trace.issues.map((i) => i.code).join(', ')}`
          : trace.label === 'WATCH'
            ? decision.reason
            : trace.label === 'WAIT'
              ? `稍后回${describeDeferredReason(decision.actions)}：${decision.reason}`
              : null;

      const record = {
        agentId: this.deps.agentId,
        conversationId,
        source: wake.source,
        seq: wake.seq,
        reason: wake.reason,
        decision: trace.label,
        at: new Date(now()).toISOString(),
      };
      // exactOptionalPropertyTypes：可选字段不能用 undefined 赋值
      this.deps.wakeLog.append(
        skippedReason === null ? record : { ...record, skippedReason },
      );

      return {
        wake,
        context,
        trace,
        skipped: null,
        error: null,
        ...(skippedReason === null ? {} : { skippedReason }),
      };
    } finally {
      // ⑧ 结束：合并进来的唤醒会在下一次 step 拿到
      this.deps.wakeQueue.endTurn(this.deps.agentId);
    }
  }

  /**
   * 连续跑，直到没有唤醒为止。
   *
   * `maxSteps` 是硬上限：防止决策函数总是产出新唤醒时无限跑。
   * 达到上限时返回，`hitLimit: true` —— 调用方应该记一条日志并检查是不是打转。
   */
  async drain(maxSteps = 20): Promise<{ steps: RuntimeStep[]; hitLimit: boolean; idle: boolean }> {
    const steps: RuntimeStep[] = [];
    for (let i = 0; i < maxSteps; i += 1) {
      const step = await this.step();
      steps.push(step);
      if (step.skipped === 'IDLE') {
        return { steps, hitLimit: false, idle: true };
      }
    }
    return { steps, hitLimit: true, idle: false };
  }

  /** 诊断：队列里还有多少待唤醒（每 agent 恒 ≤1）。 */
  pending(): number {
    return this.deps.wakeQueue.diagnostics(this.deps.agentId).pendingDepth;
  }
}

/**
 * 把 defer 动作描述成"哪几条被推迟了"。
 *
 * 〔为什么单独抽出来〕留痕里的措辞会被人读，也会被后续轮次的统计脚本解析。
 * 两种用途都要求形状稳定，所以不要在各处拼字符串。
 */
export function describeDeferredReason(actions: TurnAction[]): string {
  const seqs = actions
    .filter((a): a is Extract<TurnAction, { type: 'defer' }> => a.type === 'defer')
    .map((a) => a.seq);
  if (seqs.length === 0) return '';
  return `（seq ${seqs.join('、')}）`;
}
