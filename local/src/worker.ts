/**
 * AgentWorker：常驻在 `jlc serve` 里的 agent 宿主。
 *
 * 设计依据（运行时 §6.2）：
 *
 *   ┌─ jlc serve（单写者，队列串行化所有写入）──┐
 *   │  ├─ AgentWorker(a-easycode)  正在 turn    │
 *   │  ├─ AgentWorker(a-dp)        正在 turn    │
 *   │  └─ AgentWorker(a-contract)  IDLE         │
 *   └───────────────────────────────────────────┘
 *
 * 三条规则：
 *   · **每个 agent 同时最多一个 turn**（单飞），人格一致性
 *   · **不同 agent 完全并行**
 *   · **空闲时在收件箱上等待**，不是轮询空转（对齐 §1 第 2 条引的 DSH 语义：
 *     "任务变更不会结束收件箱等待…需要 agent 处理任务更新时，发送明确消息"）
 *
 * 「收件箱等待」的实现：一个 Promise 挂在 agent 上，`notify()` 唤醒它。
 * **不用 `setInterval` 轮询**——那会让空转的 agent 烧 CPU 和 token。
 */

import { AgentRuntime } from './runtime.js';
import { WakeQueue, createWakeLog, routeEvent, type ConversationRef, type WakeLog, type WakeRequest } from './wake.js';
import type { TurnDecision, TurnDrivers, TurnPermissions } from './turn.js';
import type { AssembleResult, Segment } from './assemble.js';
import type { ModelConfig } from './model.js';
import { decide } from './decide.js';
import { runToolLoop, type ToolLoopStep } from './tool-loop.js';
import { ToolRegistry } from './tools.js';
import { appendWakeTrace } from './agent-state.js';
import { loadMeta, markRead, loadCursor, settle } from './conversation.js';
import { shouldSleep, runSleep, loadLastSleep } from './memory-sleep.js';
import { collectEpisodes, type Episode } from './memory-extract-run.js';
import { readMessages } from './message.js';
import { repeatedDeferToCandidate, type PendingItem } from './memory-decay.js';
import { collectToolFailures, findFailurePatterns, toolFailureToCandidate } from './tool-failure-self.js';
import { detectOverlap, overlapToCandidate } from './overlap-self.js';
import { detectInterruption, interruptionToCandidate } from './interrupt-self.js';
import { consolidate } from './memory-consolidate.js';
import { toStepView } from './agent-activity.js';
import type { Broadcaster } from './broadcast.js';
import type { PeerBus, InFlight } from './peer-bus.js';
import { permissionsFromBoard, applyTaskActions, type TaskOpResult } from './agent-taskboard.js';

export interface WorkerPersona {
  name: string;
  description: string;
  abilities: string[];
  boundaries: string[];
}

export interface AgentWorkerOptions {
  agentId: string;
  /** 这个 agent 参与的会话，以及每个会话的成员快照。 */
  conversations: () => Promise<Array<{ conversationId: string; conv: ConversationRef }>>;
  /** 从会话读可见消息，产出装配段。 */
  collectSegments: (
    conversationId: string,
    wake: WakeRequest,
    /** 还有谁正在处理这条（动态事实）。 */
    othersInFlight?: readonly string[],
  ) => Promise<Segment[]>;
  /** 真正写消息的驱动。 */
  drivers: (
    conversationId: string,
  ) => TurnDrivers;
  /** 权限上下文。 */
  permissions: (conversationId: string) => TurnPermissions | Promise<TurnPermissions>;
  modelConfig: () => Promise<ModelConfig>;
  persona: WorkerPersona;
  /**
   * 可选：覆盖决策实现。
   * 生产走真模型（默认）；测试注入桩函数，避免依赖网络。
   */
  decideOverride?: (
    context: AssembleResult,
    wake: WakeRequest,
  ) => TurnDecision | Promise<TurnDecision>;
  windowTokens?: number;
  /** 心跳间隔（毫秒）。0 表示关闭。默认关闭：先只靠消息唤醒。 */
  heartbeatMs?: number;
  /**
   * agent 私有区所在 root。给了就把唤醒痕迹落盘到
   * `agents/<agentId>/wakes.ndjson` —— 内存日志重启就丢，
   * 而"它为什么没回我"往往是重启之后才被问的。
   */
  stateRoot?: string;
  /**
   * 工具表。给了就走"带工具的决策循环"（runToolLoop）；
   * 不给则退回单次决策（decide）——保持老行为，便于渐进。
   */
  tools?: ToolRegistry;
  /** 这个 agent 被授权的工作区根（绝对路径）；null 表示不能读文件。 */
  workspaceRoot?: string | null;
  /** 内核强制的最大工具步数（范式 §2.4）。默认 8。 */
  maxToolSteps?: number;
  /** 内核强制的单轮总超时。默认 60s。 */
  turnTimeoutMs?: number;
  /**
   * 任务板路径。给了就打开任务板写入权限（claim/release/complete/decline），
   * 并按板上的 revision 做 CAS。
   */
  boardPath?: string;
  /** 实时广播器：把推理/正文/工具增量推给在看的人。 */
  broadcaster?: Broadcaster;
  /** 工具执行的审批通道是否可用；false 时 ask → deny。 */
  approvalAvailable?: boolean;

  /*
   * ★ 第 26 步：会话结束时的清理钩子。
   *
   * 〔为什么需要〕buildWorkerForCli 会为每个 worker 建私有临时目录。
   * 若没人清理，sandbox-tmp 会无限增长（实测：跑两次就有两个目录）。
   *
   * 〔为什么用回调〕worker 不该知道"临时目录在哪" ——
   * 那是装配层的事。
   *
   * 〔为什么清理失败不影响 stop〕清理是收尾工作，
   * 失败不该让"停止"这件事失败。但要如实打 stderr。
   */
  onStop?: () => void | Promise<void>;

  /**
   * ★ 第 29 步：前置闸门（五维判定）。
   *
   * 〔为什么需要〕第 28 步之后 requireApproval 只在"没有 preExecute"时生效；
   * 而五维判定（permission-check）需要一个调用点。
   *
   * 〔不给时〕只有 requireApproval 生效 —— 路径 deny / 命令白名单都不检查。
   */
  preExecute?: (
    def: import('./tools.js').ToolDefinition,
    args: unknown,
  ) => import('./tools.js').PreExecuteDecision | Promise<import('./tools.js').PreExecuteDecision>;

  /*
   * ★ 第 25 步：沙箱模式与审计的输入。
   *
   * 〔为什么放在 AgentWorkerOptions 而不是 runToolLoop 直接读〕
   * worker 是装配点 —— 它知道 currentMode 与审计上下文；
   * runToolLoop 只是执行循环。
   */
  /** 当前生效的沙箱模式（会话级）。 */
  currentMode?: import('./sandbox-seam.js').SandboxMode;
  /** 「一条命令只能升权一次」的记录器。 */
  escalationLedger?: import('./mode-gate.js').EscalationLedger;
  /** 审批落盘 sink。 */
  approvalSink?: import('./approval.js').ApprovalSink;
  /** 违规落盘 sink。 */
  violationSink?: import('./violation.js').ViolationSink;
  /** 审计上下文（jlcHome 等）。 */
  audit?: { agentId: string; conversationId?: string; turnId?: string; jlcHome: string };
  /** 审批路由用的用户 id。 */
  userId?: string;
  /** auto-review agent id。 */
  autoReviewerAgentId?: string;
  now?: () => number;
}

export interface WorkerStats {
  /** 处理过的唤醒数。 */
  wakesHandled: number;
  /**
   * 上次睡眠以来的累计量——睡眠压力公式的三个输入。
   *
   * 〔为什么放在 worker 里数而不是让调用方去扫〕因为这些量是**跑 turn 时顺手
   * 就能数到的**（消息条数、轮数、工具调用数）。让外部扫日志去统计，
   * 既慢又容易漏；而它们本来就是 worker 自己的事实。
   */
  sinceLastSleep?: {
    /** 新经历条数（消息流里见过的条数）。 */
    episodes: number;
    /** 做过的判断数（turn 数 + 工具调用数）。 */
    decisions: number;
  };
  /** 说出口的消息条数。 */
  messagesSpoken: number;
  /** 决策失败的次数。 */
  decisionFailures: number;
  /** 装配失败的次数。 */
  contextFailures: number;
  /** 最近一次错误。 */
  lastError: string | null;
  /** 最近一轮里模型调了几次工具。 */
  lastToolCallCount: number;
  /** 是否正在跑 turn。 */
  busy: boolean;
}

/**
 * 一个 agent 的常驻宿主。
 *
 * `start()` 后它挂在收件箱上；有新消息时 `notify()` 唤醒它跑一轮，
 * 跑完继续等。`stop()` 让它退出。
 */
export class AgentWorker {
  readonly agentId: string;
  private readonly options: AgentWorkerOptions;
  private readonly queue = new WakeQueue();
  private readonly log: WakeLog;
  private runtime: AgentRuntime;

  private waiting: (() => void) | null = null;
  private stopped = false;
  private loopPromise: Promise<void> | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  /** 心跳轮转游标：避免每次都从同一个会话开始。 */
  private heartbeatCursor = 0;
  /**
   * 每个会话"上次唤醒时看到的最大 seq"。
   *
   * 〔为什么需要它〕第 61 轮的沉默分析发现：a-code 130 次唤醒里 74 次沉默，
   * 理由绝大多数是"任务板没变化、revision 未变"。**心跳在空转** ——
   * 每 15 秒唤醒一次，每次都发现没事做，烧掉一次模型调用。
   *
   * 有了这个水位，心跳可以先判断"有没有新东西"，没有就不唤醒。
   */
  private readonly beatWatermark = new Map<string, number>();
  /** 连续无变化了多少次（用于指数退避）。 */
  private idleBeats = 0;
  /**
   * 心跳统计（可观测，供测试与诊断）。
   *
   * 〔为什么需要〕`pending` 不能用来判断"这次心跳排了没有"——
   * 队列里已有未消费的唤醒时，新入队会被**合并**，pending 不变。
   * 第一版测试就是用 pending 差值判断，结果测不出真实行为。
   */
  private readonly beatStats = { dispatched: 0, skipped: 0 };
  /** agent 之间的消息总线；没接则是单机模式（不互相唤醒）。 */
  private peerBus: PeerBus | null = null;
  /** "谁正在处理这条"——装配时要读。 */
  private inFlight: InFlight | null = null;
  /** 这一轮被唤醒时的传播深度，决定它说的话要不要继续传下去。 */
  private currentDepth = 0;

  /** 本轮 turn 的取消信号（由 runOne 设置）。 */
  private turnSignal = new AbortController().signal;
  /** 本轮的工具步骤（进 trace 用）。 */
  private toolSteps: ToolLoopStep[] = [];
  /** 本轮的任务板动作结果。 */
  private taskOpResults: TaskOpResult[] = [];
  /** 本轮的 turnId——决定闭包与 turn_end 必须用同一个。 */
  private currentTurnId = '';

  private recordToolStep(step: ToolLoopStep): void {
    this.toolSteps.push(step);
  }

  private readonly stats: WorkerStats = {
    wakesHandled: 0,
    sinceLastSleep: { episodes: 0, decisions: 0 },
    messagesSpoken: 0,
    decisionFailures: 0,
    contextFailures: 0,
    lastError: null,
    lastToolCallCount: 0,
    busy: false,
  };

  constructor(options: AgentWorkerOptions) {
    this.options = options;
    this.agentId = options.agentId;
    this.log = createWakeLog();
    this.runtime = this.buildRuntime();
  }

  private buildRuntime(): AgentRuntime {
    return new AgentRuntime({
      agentId: this.agentId,
      // 一个 worker 可能有多个会话；具体会话由唤醒携带
      conversationId: '',
      wakeQueue: this.queue,
      wakeLog: this.log,
      windowTokens: this.options.windowTokens ?? 32_000,
      collectSegments: async (wake) => {
        const conversationId = wake.conversationId;
        return conversationId === ''
          ? []
          : this.options.collectSegments(conversationId, wake);
      },
      decide: async (context: AssembleResult, wake: WakeRequest) => {
        if (this.options.decideOverride) {
          return this.options.decideOverride(context, wake);
        }

        const modelConfig = await this.options.modelConfig();

        // 没有工具表 → 退回单次决策（老行为）
        if (this.options.tools === undefined) {
          const decided = await decide(context, wake, {
            modelConfig,
            persona: this.options.persona,
          });
          return decided.decision;
        }

        // 有工具表 → 走带工具的循环，刹车由内核强制
        const outcome = await runToolLoop(context, wake, {
          agentId: this.agentId,
          registry: this.options.tools,
          workspaceRoot: this.options.workspaceRoot ?? null,
          ...(this.options.boardPath === undefined ? {} : { boardPath: this.options.boardPath }),
          ...(this.options.broadcaster === undefined ? {} : { broadcaster: this.options.broadcaster }),
          turnId: turnIdOf(this.agentId, wake.seq ?? 0),
          conversationId: wake.conversationId,
          modelConfig,
          persona: this.options.persona,
          maxSteps: this.options.maxToolSteps ?? 8,
          timeoutMs: this.options.turnTimeoutMs ?? 60_000,
          signal: this.turnSignal,
          approvalAvailable: this.options.approvalAvailable ?? false,
          /*
           * ★ 第 25 步：透传沙箱模式与审计输入。
           * 〔为什么用条件展开〕exactOptionalPropertyTypes 下
           * 显式 undefined 与"不传"不同。
           */
          ...(this.options.currentMode === undefined
            ? {}
            : { currentMode: this.options.currentMode }),
          ...(this.options.escalationLedger === undefined
            ? {}
            : { escalationLedger: this.options.escalationLedger }),
          ...(this.options.approvalSink === undefined
            ? {}
            : { approvalSink: this.options.approvalSink }),
          ...(this.options.violationSink === undefined
            ? {}
            : { violationSink: this.options.violationSink }),
          ...(this.options.audit === undefined ? {} : { audit: this.options.audit }),
          ...(this.options.userId === undefined ? {} : { userId: this.options.userId }),
          ...(this.options.autoReviewerAgentId === undefined
            ? {}
            : { autoReviewerAgentId: this.options.autoReviewerAgentId }),
          ...(this.options.preExecute === undefined
            ? {}
            : { preExecute: this.options.preExecute }),
          onStep: (step) => this.recordToolStep(step),
        });

        // ★ 轨迹在这一刻已经攒好了（工具循环刚结束）。
        // 交给运行时，它会附到本轮 runTurn 产生的消息上。
        //
        // 为什么在这里而不是 step 前：step 前 toolSteps 还是空的。
        // 为什么在这里而不是 step 后：step 内部就要落盘消息了，晚了。
        // 只有收敛成动作时才落消息——其它三种结局不发言。
        if (outcome.kind === 'actions') {
          // 轨迹 + 思维链一起交给运行时，随消息落盘。
          // 思考也存下来：不然刷新页面就看不到"它是怎么想的"了。
          this.runtime.setMessageExtra({
            ...(this.toolSteps.length > 0 ? { trace: this.toolSteps.map(toStepView) } : {}),
            ...(outcome.reasoning !== '' ? { reasoning: outcome.reasoning } : {}),
          });
          return outcome.decision;
        }

        // 其它三种结局：不发言，但留痕。抛一个带原因的错，
        // 让 AgentRuntime 记成 DECISION_FAILED（它会把原因写进痕迹）。
        const why =
          outcome.kind === 'steps_exhausted'
            ? `工具步数用尽（${this.options.maxToolSteps ?? 8} 步）`
            : outcome.kind === 'timeout'
              ? `本轮超时（${this.options.turnTimeoutMs ?? 60_000}ms）`
              : outcome.error;
        throw new Error(why);
      },
      drivers: {
        appendMessages: async (segments, extra) => {
          const conversationId = this.currentConversationId;
          if (conversationId === '') throw new Error('worker 没有当前会话');

          // 必须把 extra 转出去，否则轨迹在包装层被丢掉——
          // 这正是第一次没生效的原因。
          return this.options.drivers(conversationId).appendMessages(segments, extra);
        },
        applyCursorOps: async (ops) => {
          const conversationId = this.currentConversationId;
          if (conversationId === '') throw new Error('worker 没有当前会话');
          // 和 appendMessages 一样必须把 op 转发出去，否则游标动作在包装层被丢掉。
          return this.options.drivers(conversationId).applyCursorOps(ops);
        },
        applyTaskOps: async (ops) => {
          if (this.options.boardPath === undefined) {
            // 没配任务板：交给会话驱动（它可能什么都不做）
            const conversationId = this.currentConversationId;
            if (conversationId === '') return;
            return this.options.drivers(conversationId).applyTaskOps(ops);
          }
          // 有任务板：真正写进去。每条动作独立成败，
          // 一个 claim 失败不该让同一轮的 decline 也不执行。
          this.taskOpResults = await applyTaskActions(
            this.options.boardPath,
            this.agentId,
            ops,
          );
        },
      },
      permissions: async () => {
        const conversationId = this.currentConversationId;
        const base =
          conversationId === ''
            ? { isConversationMember: false, canWriteTasks: false, reachableAgents: [] as string[] }
            : await Promise.resolve(this.options.permissions(conversationId));

        // 有任务板就按板上的真实 revision 算权限——
        // 用旧 revision 做 CAS 会失败，而那正是 CAS 的意义。
        if (this.options.boardPath === undefined) return base;
        return permissionsFromBoard(this.options.boardPath, this.agentId, base);
      },
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
    });
  }

  /** 当前处理的会话——由 step 前设置，供 drivers 读取。 */
  private currentConversationId = '';

  /**
   * 收一条会话消息：路由成唤醒并入队，然后通知等待中的 worker。
   *
   * **只唤醒该醒的**（`routeEvent` 里已经判断），不是广播。
   */
  async onMessage(event: {
    conversation: ConversationRef;
    seq: number;
    actorId: string;
    text: string;
    mentions?: string[];
    taskOwners?: string[];
    /** 传播深度（阶段 D）。人发的消息不带，视为 0。 */
    depth?: number;
  }): Promise<number> {
    const wakes = routeEvent({
      kind: 'message',
      conversation: event.conversation,
      seq: event.seq,
      actorId: event.actorId,
      text: event.text,
      mentions: event.mentions ?? [],
      ...(event.taskOwners === undefined ? {} : { taskOwners: event.taskOwners }),
    });

    const mine = wakes.filter((w) => w.agentId === this.agentId);
    // 把深度带到唤醒上：这一轮我说话时，我的消息深度 = 这次唤醒的深度 + 1
    for (const wake of mine) {
      this.queue.enqueue({ ...wake, depth: event.depth ?? 0 });
    }
    if (mine.length > 0) this.notify();
    return mine.length;
  }

  /**
   * 接上 agent 之间的消息总线（阶段 D）。
   *
   * 〔为什么用"事后接"而不是构造参数〕serve 先造 worker 再造路由，
   * 构造期互相依赖会形成循环。attach 让依赖方向变成单向：serve → worker。
   */
  attachPeerBus(bus: PeerBus): void {
    this.peerBus = bus;
  }

  /**
   * 注入"正在处理"登记表。
   *
   * 〔为什么和 peerBus 分开〕peerBus 管的是"agent 之间的消息传播"，
   * inFlight 管的是"此刻谁在处理哪条"。两件事的生命周期不同，
   * 混在一个对象里会让测试要同时构造两边。
   */
  attachInFlight(inFlight: InFlight): void {
    this.inFlight = inFlight;
  }

  /**
   * 读某条消息的原文（供"同题抢答"记忆取话题）。
   *
   * 〔为什么读文件而不是从 wake 里拿〕wake 里只有 seq 与"为什么醒"，
   * 没有消息内容。话题必须是真实内容，否则记忆会变成空话。
   */
  private async readMessageText(conversationId: string, seq: number): Promise<string> {
    const root = this.options.stateRoot;
    if (root === undefined) return '';
    try {
      const { messages } = await readMessages(root, conversationId);
      const found = messages.find((m) => m.seq === seq);
      return found?.text ?? '';
    } catch {
      return '';
    }
  }

  /**
   * 这个会话里谁是"人"。
   *
   * 〔为什么从会话 meta 读而不是从消息推〕消息里没有 kind 字段的保证，
   * 而 meta.participants 一定有（serve 路由就在用它区分 agent）。
   */
  private async humanIdsOf(conversationId: string): Promise<Set<string>> {
    const out = new Set<string>();
    const root = this.options.stateRoot;
    if (root === undefined) return out;
    try {
      const meta = await loadMeta(root, conversationId);
      // loadMeta 找不到会话时返回 null——这时**不知道谁是"人"**。
      // 〔为什么返回空集而不是猜测〕宁可少记一条记忆，
      // 也不要把人误当成 agent（那会让"人的干预"这条来源彻底失效）。
      if (meta === null) return out;
      for (const p of meta.participants) {
        if (p.kind !== 'agent') out.add(p.actorId);
      }
    } catch {
      // 读不到同理：不猜
    }
    return out;
  }

  /** 装配时读"还有谁正在处理这条"（供 presence 段）。 */
  othersInFlight(conversationId: string, seq: number): string[] {
    return this.inFlight?.othersOn(conversationId, seq, this.agentId) ?? [];
  }

  /** 这个 agent 参与的会话（含成员快照）。路由需要它判断"谁在会话里"。 */
  async conversations(): Promise<Array<{ conversationId: string; conv: ConversationRef }>> {
    return this.options.conversations();
  }

  /** 直接入队一个唤醒（委派、心跳等）。 */
  notifyWith(wake: WakeRequest): void {
    if (wake.agentId !== this.agentId) return;
    this.queue.enqueue(wake);
    this.notify();
  }

  /** 唤醒等待中的 worker。没在等则什么都不做。 */
  notify(): void {
    if (this.waiting) {
      const resume = this.waiting;
      this.waiting = null;
      resume();
    }
  }

  /**
   * 启动常驻循环。返回的 Promise 在 `stop()` 后 resolve。
   *
   * 循环体：
   *   有唤醒 → 跑一轮 → 继续
   *   没唤醒 → 挂起等 `notify()`
   */
  start(): Promise<void> {
    if (this.loopPromise) return this.loopPromise;

    this.loopPromise = (async () => {
      while (!this.stopped) {
        const wake = this.queue.takeNext(this.agentId);
        if (wake === null) {
          // 收件箱等待：没有活就挂起，不轮询
          await new Promise<void>((resolve) => {
            this.waiting = resolve;
          });
          continue;
        }

        await this.runOne(wake);
      }
    })();

    if (this.options.heartbeatMs && this.options.heartbeatMs > 0) {
      // ★ 心跳必须**按会话**排唤醒，不能用一个空的 conversationId。
      //
      // 〔为什么〕空会话 → collectSegments 直接返回 [] → 装配到空上下文
      // → 它醒了一次却什么都没看到，等于白跑一次模型调用。
      // 这个缺口在"被动应答"时代看不出来，主动巡视时是致命的。
      this.heartbeatTimer = setInterval(() => {
        void this.beatAllConversations();
      }, this.options.heartbeatMs);
      this.heartbeatTimer.unref?.();
    }

    return this.loopPromise;
  }

  /**
   * 心跳：把"巡视一遍"拆成每个会话一次唤醒。
   *
   * 〔为什么每个会话单独一次〕因为唤醒携带 conversationId，装配靠它读消息。
   * 一次唤醒只能服务一个会话。
   *
   * 〔为什么不带 seq〕心跳不是由某条消息触发的（运行时 §3.1：seq 为 null）。
   * 装配时会用 `lastReadSeq` 作为可见截止——所以它看到的是"我还没读的"。
   *
   * 〔为什么有上限〕参与者可能同时属于几十个会话，一次全排会让队列瞬间变长。
   * 每轮最多排 HEARTBEAT_MAX 个，按字母序轮转，下次接着来。
   */
  private async beatAllConversations(): Promise<void> {
    // ★ 先判断该不该睡（记忆 §1.6.2）。
    //
    // 〔为什么放在心跳里〕心跳是唯一的"周期性空闲时刻"。
    // 睡眠需要"整理"，而整理只在没有急事时才有意义——心跳正好是这个时机。
    //
    // 〔为什么要 try〕睡眠出错不该让心跳停摆：下次心跳再来。
    try {
      await this.maybeSleep();
    } catch {
      // 睡眠失败不影响巡视
    }

    let list: Array<{ conversationId: string }>;
    try {
      list = await this.options.conversations();
    } catch {
      return; // 读不到会话不算故障：下次心跳再来
    }
    if (list.length === 0) return;

    // ★ 变化检测：没有新消息就不唤醒。
    //
    // 〔为什么这是对的而不是"偷懒"〕文档 §1.6.2 用的是双过程模型
    // （压力 + 节律），不是固定节拍空转。心跳的职责是"看看有没有新事"，
    // 而"什么都没变"这个结论**不需要模型参与**——代码就能判断。
    //
    // 〔为什么不能完全不唤醒〕因为 agent 还需要"主动想做事"的机会
    // （比如 pendingSet 里挂着的东西）。所以：无变化时**降频**而不是停掉——
    // 用 idleBeats 做指数退避，最慢退到 MAX_IDLE_SKIP 个心跳周期一次。
    const root = this.options.stateRoot;
    // 没有状态根就读不到消息——只能退回"全部唤醒"（老行为）
    const changed: Array<{ conversationId: string }> = [];
    if (root === undefined) {
      changed.push(...list);
    } else {
      for (const item of list) {
        try {
          const { messages } = await readMessages(root, item.conversationId);
          const last = messages.length === 0 ? 0 : (messages[messages.length - 1]?.seq ?? 0);
          const seen = this.beatWatermark.get(item.conversationId) ?? 0;
          if (last > seen) changed.push(item);
        } catch {
          // 读不到就当作"有变化"——宁可多唤醒一次，也不要漏掉
          changed.push(item);
        }
      }
    }

    if (changed.length === 0) {
      this.idleBeats += 1;
      /**
       * 指数退避：第 1 次空闲起跳过，间隔按 1→2→4→8 增长，封顶 8。
       *
       * 〔第一版写错了〕我用 `this.idleBeats % skipEvery`，但 skipEvery
       * 随 idleBeats 一起变，两者永远不整除——于是**永远不会放行**，
       * agent 会彻底停止巡视 pendingSet。测试抓到了这个。
       *
       * 正确写法：把间隔取"上一档"，再用固定模数判断。
       * 目标是「越来越稀疏，但一定还会来」。
       */
      const step = Math.min(2 ** Math.max(0, this.idleBeats - 1), 8);
      if (this.idleBeats % step !== 0) {
        this.beatStats.skipped += 1;
        return;
      }
    } else {
      this.idleBeats = 0;
    }

    const source = changed.length > 0 ? changed : list;
    const MAX = 3;
    const sorted = [...source].sort((a, b) => a.conversationId.localeCompare(b.conversationId));
    this.heartbeatCursor %= Math.max(1, sorted.length);
    for (let i = 0; i < Math.min(MAX, sorted.length); i += 1) {
      const item = sorted[(this.heartbeatCursor + i) % sorted.length];
      if (item === undefined) continue;
      // 记下"我已经看过这里了"，下次判断变化用
      try {
        const { messages } = await readMessages(
          root ?? '',
          item.conversationId,
        );
        const last = messages.length === 0 ? 0 : (messages[messages.length - 1]?.seq ?? 0);
        this.beatWatermark.set(item.conversationId, last);
      } catch {
        /* 读不到就跳过记录 */
      }
      this.beatStats.dispatched += 1;
      this.notifyWith({
        agentId: this.agentId,
        conversationId: item.conversationId,
        source: 'HEARTBEAT',
        seq: null,
        reason: '心跳：看看有没有积压的活',
      });
    }
    this.heartbeatCursor = (this.heartbeatCursor + MAX) % sorted.length;
  }

  /**
   * 判断并执行睡眠（记忆 §1.6.2 的触发条件）。
   *
   * 〔为什么这个方法是"尽力而为"的〕睡眠是**维护**，不是主流程。
   * 它失败不该影响 agent 说话/干活；下次心跳会再试。
   *
   * 〔为什么三个输入这样取〕
   *   episodes  —— 上次睡眠以来自己说出的消息条数（worker 顺手数）
   *   decisions —— 轮数 + 工具调用数（同上）
   *   pending   —— 游标里还没处理的条数（直接读，不用统计）
   */
  /**
   * 跑一步（供测试直接驱动，不必启动常驻循环）。
   *
   * 〔为什么不直接调 runtime.step〕因为 runOne 里还做了统计、痕迹、广播、
   * 销账这些事——测试要验的正是**这些接线**，不是 runtime 本身。
   */
  async step(): Promise<void> {
    const wake = this.queue.takeNext(this.agentId);
    if (wake === null) return;
    await this.runOne(wake);
  }

  /**
   * 手动触发一次心跳（供测试）。
   *
   * 〔为什么需要〕心跳靠 setInterval，测试里等十秒不现实。
   * 暴露一个"跑一次"的入口，测的是同一段逻辑。
   */
  async beatOnceForTest(): Promise<void> {
    await this.beatAllConversations();
  }

  private async maybeSleep(): Promise<void> {
    if (this.options.stateRoot === undefined) return;
    if (this.stats.busy) return; // 正在跑 turn 不睡

    const counters = this.stats.sinceLastSleep ?? { episodes: 0, decisions: 0 };

    // 待办数：从游标读（多会话求和）
    let pendingCount = 0;
    let pendingItems: PendingItem[] = [];
    try {
      const list = await this.options.conversations();
      for (const item of list) {
        const cursor = await loadCursor(this.options.stateRoot, item.conversationId, this.agentId);
        pendingCount += cursor.pendingSet.length;
        pendingItems = [
          ...pendingItems,
          ...cursor.pendingSet.map((e) => ({
            seq: e.seq,
            conversationId: item.conversationId,
            deferCount: e.deferCount,
            lastReason: e.lastReason,
            since: e.since,
          })),
        ];
      }
    } catch {
      return;
    }

    const lastSleep = await loadLastSleep(this.options.stateRoot, this.agentId).catch(() => null);
    const decision = shouldSleep({
      pressure: {
        newEpisodes: counters.episodes,
        newDecisions: counters.decisions,
        unresolvedPending: pendingCount,
      },
      lastSleepAt: lastSleep?.finishedAt ?? null,
      now: Date.now(),
      idle: !this.stats.busy,
    });

    if (!decision.shouldSleep) return;

    // ★ 收集"上次睡眠之后"的 episode（第 51 轮遗留的接线）。
    //
    // 〔为什么按 seq 而不按时间〕seq 是消息流的真实顺序；时间戳可能相同或被调整。
    // 〔为什么用 lastSleep 里的 replayed 上界〕它就是"上次看到哪了"。
    // 没用过的第一次睡眠从 0 开始——那会把整个会话都当经历，
    // 所以第一次睡眠用"最后 60 条"兜底（见 collectEpisodes 的 limit）。
    const episodes: Episode[] = [];
    let episodeSeqs: number[] = [];
    try {
      const list = await this.options.conversations();
      for (const item of list) {
        const { messages } = await readMessages(this.options.stateRoot, item.conversationId);
        // 上次睡眠看过的最大的 seq；没有记录就从 0 开始
        const afterSeq = lastSleep?.episodeWatermark[item.conversationId] ?? 0;
        const collected = collectEpisodes({
          messages,
          conversationId: item.conversationId,
          afterSeq,
          limit: 60,
        });
        episodes.push(...collected);
        episodeSeqs.push(...collected.map((e) => e.seq));
      }
    } catch {
      // 收集失败就只做维护（不抽取）——它比整次睡眠失败好
    }

    const slept = await runSleep({
      root: this.options.stateRoot,
      agentId: this.agentId,
      now: Date.now(),
      trigger: decision.trigger,
      pressure: decision.pressure,
      pending: pendingItems,
      episodeSeqs,
      ...(episodes.length === 0 ? {} : { episodes }),
      ...(this.options.modelConfig === undefined ? {} : { modelConfig: await this.options.modelConfig() }),
    });

    // 睡完清零计数：这一批已经被整理过了
    this.stats.sinceLastSleep = { episodes: 0, decisions: 0 };

    // ★ 把"转自我认知"与"丢弃"的待办从游标里清掉。
    //
    // 〔为什么"转认知"也要清〕它已经变成一条记忆了——继续留在待办列表里
    // 会让 agent 以为"我还有这条没回"，而实际上它已经处理过（判断为
    // "这类事我不接"）。**处理完就该销账，否则待办会永远不清。**
    //
    // 〔为什么"留下"的不清〕它们还需要在下次醒来时被看到。
    // ★ 把"反复搁置"转成自我认知（协作 §9.1）。
    //
    // 〔为什么必须由代码做〕模型抽取看不见 `deferCount`——它只读会话文本。
    // 而"搁置了三次"这个信号恰恰只在游标里。指望模型发现它是不可能的。
    //
    // 〔为什么放在维护之后〕因为 `promoteToSelf` 是维护阶段算出来的；
    // 顺序反过来就没有输入。
    const promoted = slept.applied?.promoteToSelf ?? [];
    for (const item of promoted) {
      const candidate = repeatedDeferToCandidate(item);
      await consolidate({
        root: this.options.stateRoot,
        agentId: this.agentId,
        candidates: [candidate],
        episodeSeqs: [item.seq],
        inputSetHash: `pending:${item.conversationId}#${item.seq}`,
        now: Date.now(),
        promptVersion: 'self-from-defer-v1',
      }).catch(() => {
        // 入账失败不阻塞销账——否则待办会一直堆着
      });
    }

    const dispose = slept.applied?.pendingTriaged ?? [];
    const toRemove = dispose.filter((x) => x.disposition !== 'KEEP');
    for (const item of toRemove) {
      const pending = pendingItems.find((p) => p.seq === item.seq);
      if (pending === undefined) continue;
      await settle(
        this.options.stateRoot,
        pending.conversationId,
        this.agentId,
        item.seq,
      ).catch(() => {
        // 销账失败不影响别的：下次睡眠会再试
      });
    }
  }

  private async runOne(wake: WakeRequest): Promise<void> {
    this.currentConversationId = wake.conversationId;

    // ★ 登记"我正在处理这条"，让**同时被唤醒的其他人**能看到。
    //
    // 〔为什么这能改变行为〕第 40 轮那版只说了"还有谁被叫醒"——那是静态事实，
    // 不随时间变化，无法告诉 agent "该不该现在说"。而"有人正在处理"是动态的，
    // 正好对应人类群聊里的"看到对方正在输入"。
    if (this.inFlight !== null && wake.seq !== null) {
      this.inFlight.begin(wake.conversationId, wake.seq, this.agentId);
    }
    this.stats.busy = true;
    // 每轮独立的取消信号与工具轨迹
    this.turnSignal = new AbortController().signal;
    // 记下这一轮开始时间——"干活时被人插话"要用它判断时间窗
    const turnStartedAt = Date.now();
    this.toolSteps = [];
    this.taskOpResults = [];
    try {
      // 直接把唤醒交给 step：它负责 beginTurn → … → endTurn。
      // 不再塞回队列再取——那会多一次往返，且容易漏标记。
      const step = await this.runtime.step(wake);

      // ★ 这一轮结束了——但必须**等落盘完成之后**才通知前端。
      //
      // runtime.step() 内部走完 decide → runTurn（提交消息）才返回，
      // 所以此刻消息一定已在磁盘上。前端收到 turn_end 后拉取就能拿到。
      this.options.broadcaster?.publish({
        kind: 'turn_end',
        conversationId: wake.conversationId,
        agentId: this.agentId,
        turnId: this.currentTurnId,
      });

      // ★ 已读回执
      //
      // 它**真的看过**这条消息——不管最后说没说。所以 lastReadSeq 要前进。
      //
      // 〔为什么"沉默也算已读"〕运行时 §5.2："已读 ≠ 已处理"。
      // 看了、觉得不该插话（WATCH），这也是"读过了"。人应该在界面里看到
      // "它读到了"，而不是"已读 0/2"——后者会让人以为它根本没理会。
      //
      // 〔为什么装配失败不算已读〕CONTEXT_TOO_SMALL 时它压根没看到内容，
      // 标记已读就成了假回执。
      if (
        this.options.stateRoot !== undefined &&
        wake.seq !== null &&
        step.skipped !== 'CONTEXT_TOO_SMALL' &&
        step.skipped !== 'IDLE'
      ) {
        await markRead(this.options.stateRoot, wake.conversationId, this.agentId, wake.seq).catch(
          () => {
            // 游标写失败不该阻断工作——它是回执，不是真相
          },
        );
      }

      // 痕迹落盘（含沉默）。内存日志重启就丢，这条不会。
      //
      // 〔为什么不再在这里算 skippedReason〕这里原本自己重算了一遍，
      // 但只算了 SKIPPED 分支——于是 WAIT（稍后回）的留痕永远是空的。
      // 同一件事有两份实现，修了 runtime 那份，这份还在。
      // 现在直接取 runtime 算好的结果，算一次、用一次。
      if (this.options.stateRoot !== undefined) {
        await appendWakeTrace(this.options.stateRoot, this.agentId, {
          at: new Date().toISOString(),
          agentId: this.agentId,
          conversationId: wake.conversationId,
          source: wake.source,
          seq: wake.seq,
          reason: wake.reason,
          decision: step.trace?.label ?? step.skipped ?? 'UNKNOWN',
          ...(step.skippedReason === undefined ? {} : { skippedReason: step.skippedReason }),
          // ★ 决策失败时必须留下原因。
          //
          // 〔为什么这条重要〕第 65 轮实测：a-writer 8 次唤醒里 4 次
          // DECISION_FAILED，而痕迹里只有这四个字——**原因全被吞了**。
          // 一个"失败但不说为什么"的系统无法诊断，只能靠猜。
          ...(step.skipped === 'DECISION_FAILED' && step.error !== null
            ? { error: step.error }
            : {}),
          // ★ 失败时也要留下工具轨迹摘要。
          //
          // 〔为什么〕轨迹原本只随**消息**落盘，而失败不产生消息——
          // 于是"为什么用尽步数"只能靠相邻成功轮推断，没有直接证据。
          // 摘要很小（几个工具名），但它让失败**可诊断**。
          ...(step.skipped === 'DECISION_FAILED' && this.toolSteps.length > 0
            ? { toolTrail: summarizeToolSteps(this.toolSteps) }
            : {}),
        }).catch(() => {
          // 痕迹写失败不该影响 agent 工作——它不是真相源
        });
      }

      // ★ agent 之间互相对话（阶段 D）。
      //
      // 〔为什么在这里、而不是 drivers.appendMessages 里〕
      // 因为一轮可能连发 5 条 burst（§5.4）。逐条通知会让别人收到 5 次唤醒、
      // 跑 5 次模型——这正是「无限对喊」的开端。按 turn 合并成一 次。
      //
      // 〔为什么用"最后一条 seq"代表这次发言〕唤醒只需要"有新消息了"这个事实，
      // 具体内容由装配去读。传一串 seq 反而让接收方要处理多个锚点。
      //
      // 〔为什么 depth 要 +1〕这条消息是"第几跳"的载体。接收方按它判断
      // 是否还要继续传播，从而阻断无限往复。
      const spoken = step.trace?.outbox.filter((e) => e.kind === 'message') ?? [];
      const lastSpoken = spoken.length > 0 ? spoken[spoken.length - 1] : undefined;
      if (this.peerBus !== null && lastSpoken !== undefined && wake.seq !== null) {
        const lastSeq = Number(lastSpoken.ref);
        if (Number.isInteger(lastSeq) && lastSeq > 0) {
          await this.peerBus
            .publish({
              conversationId: wake.conversationId,
              seq: lastSeq,
              actorId: this.agentId,
              text: step.trace?.label ?? '',
              depth: (wake.depth ?? 0) + 1,
            })
            .catch(() => {
              // 通知失败不该影响它自己的发言——已经落盘了
            });
        }
      }

      // ★ 记录"我在这个 seq 上发了言"——供事后判定同题抢答。
      //
      // 〔为什么在统计处记录〕这里 outbox 已经完整（这一轮说了什么已定），
      // 而且是唯一同时拿到 wake.seq 与发言结果的地方。
      if (this.inFlight !== null && wake.seq !== null) {
        const spoke =
          (step.trace?.outbox.filter((e) => e.kind === 'message').length ?? 0) > 0;
        if (spoke) {
          this.inFlight.markSpoke(wake.conversationId, wake.seq, this.agentId);
        }
      }

      // ★ 工具失败模式 → 自我认知（self 的第二个来源）。
      //
      // 〔为什么必须由代码做〕模型抽取只读会话文本，看不到 ExecuteResult.code。
      // "同一轮里 read_file 连续两次 not_found" 这个信号只在 toolSteps 里。
      //
      // 〔为什么放在这里而不是 decide 里〕因为失败要到这一轮跑完才完整；
      // 中途入账会把"两次失败"记成"一次失败"。
      if (
        this.options.stateRoot !== undefined &&
        this.toolSteps.length > 0
      ) {
        const failures = collectToolFailures(this.toolSteps);
        const patterns = findFailurePatterns(failures);
        for (const pattern of patterns) {
          await consolidate({
            root: this.options.stateRoot,
            agentId: this.agentId,
            candidates: [toolFailureToCandidate(pattern)],
            episodeSeqs: [],
            inputSetHash: `toolfail:${pattern.name}:${pattern.code}:${wake.seq ?? 0}`,
            now: Date.now(),
            promptVersion: 'self-from-toolfail-v1',
          }).catch(() => {
            // 入账失败不该影响这一轮的结论——它已经落盘了
          });
        }
      }

      // ★ 同题抢答 → 自我认知（C 的第三种机制）。
      //
      // 〔为什么必须在这里做〕"我和别人都发了言"这个事实要到本轮结束才成立，
      // 而且需要别人的发言记录。所以放在最后。
      //
      // ★ 一个必须说清楚的**不对称**：
      //   agent 是并发跑的。先跑完的那个，检测时别人还没发言，
      //   othersSpokeOn 返回空 → 它产出不了这条记忆。
      //   后跑完的那个能看到先跑者的记录 → **只有它会产出**。
      //
      // 〔这不是 bug，但它限制了效果〕一个人学到"我抢答了"，
      // 另一个人没学到。若两个人都该学，就得靠**下一轮**——那时
      // 双方都能互相看到（同一条 seq 的发言人集合已完整）。
      // 但要触发下一轮得有新消息，所以这条链有延迟。
      //
      // 〔为什么不在"双方都跑完"后再统计〕那需要一个"批次结束"的信号，
      // 而当前架构里没有（谁也不知道最后一个是谁）。强行加会引入中央协调——
      // 那是 §17 #1 否决的方向。
      if (
        this.options.stateRoot !== undefined &&
        this.inFlight !== null &&
        wake.seq !== null
      ) {
        const spoke =
          (step.trace?.outbox.filter((e) => e.kind === 'message').length ?? 0) > 0;
        const others = this.inFlight.othersSpokeOn(
          wake.conversationId,
          wake.seq,
          this.agentId,
        );
        // ★ 话题必须来自**消息内容**，不能用 wake.reason。
        //
        // 〔为什么〕实测发现 wake.reason 是唤醒路由生成的固定短语
        // （"会话里有人说了一句，我看看要不要接"），它跟这条消息在说什么
        // 毫无关系。第一版用了它，产出的记忆是：
        //   "在群里被问到「会话里有人说了一句…」时，我和 a-code 都说了"
        // 这句话既不能指导行为也无法证伪——**正是文档 §17 #34 否决的空话形状**。
        const topic = await this.readMessageText(wake.conversationId, wake.seq);
        const observation = detectOverlap({
          selfSpoke: spoke,
          selfId: this.agentId,
          seq: wake.seq,
          conversationId: wake.conversationId,
          topic,
          othersOnSameSeq: others,
        });
        if (observation !== null) {
          await consolidate({
            root: this.options.stateRoot,
            agentId: this.agentId,
            candidates: [overlapToCandidate(observation)],
            episodeSeqs: [wake.seq],
            inputSetHash: `overlap:${wake.conversationId}#${wake.seq}:${this.agentId}`,
            now: Date.now(),
            promptVersion: 'self-from-overlap-v1',
          }).catch(() => {
            // 入账失败不影响这一轮——它已经落盘了
          });
        }
      }

      // ★ 干活时被人插话 → 自我认知（第三个 self 来源）。
      //
      // 〔为什么用"时序事实"而不是"识别叫停意图"〕协作 §8.3 写明
      // 「系统不需要识别'这是打断'」——一旦系统去判断"这是插话/这是指令"，
      // 它就开始替人猜意图了。所以我只记录**可观察的时序事实**：
      // 这一轮从开始到结束之间，有人的消息进来了。
      //
      // 〔为什么这值得记〕记忆 §1.6.4：「被人类纠正 → 高 → 最先」，
      // 截断保留优先级里「被人类纠正过的消息」排第二。
      // 人的干预是**最高优先级的经验来源**，不是控制信号。
      if (this.options.stateRoot !== undefined && wake.seq !== null) {
        try {
          const { messages } = await readMessages(
            this.options.stateRoot,
            wake.conversationId,
          );
          const humans = await this.humanIdsOf(wake.conversationId);
          const obs = detectInterruption({
            conversationId: wake.conversationId,
            wakeSeq: wake.seq,
            startedAt: turnStartedAt,
            endedAt: Date.now(),
            messages,
            isHuman: (actorId) => humans.has(actorId),
          });
          if (obs !== null) {
            await consolidate({
              root: this.options.stateRoot,
              agentId: this.agentId,
              candidates: [interruptionToCandidate(obs)],
              episodeSeqs: [wake.seq, ...obs.interruptions.map((x) => x.seq)],
              inputSetHash: `interrupt:${wake.conversationId}#${wake.seq}`,
              now: Date.now(),
              promptVersion: 'self-from-interrupt-v1',
            }).catch(() => {
              // 入账失败不影响这一轮
            });
          }
        } catch {
          // 读消息失败就跳过（不产记忆，但也不影响这一轮）
        }
      }

      // 撤销"正在处理"登记——这一轮已经出结论了
      if (this.inFlight !== null && wake.seq !== null) {
        this.inFlight.end(wake.conversationId, wake.seq, this.agentId);
      }

      // 工具轨迹进统计（可观测，范式 §2.4）
      this.stats.lastToolCallCount = this.toolSteps.filter((s) => s.kind === 'tool_calls').length;

      // 累计"上次睡眠以来"的量——供睡眠压力公式使用
      {
        const counters = this.stats.sinceLastSleep ?? { episodes: 0, decisions: 0 };
        const spoken = step.trace?.outbox.filter((e) => e.kind === 'message').length ?? 0;
        counters.episodes += spoken;
        counters.decisions += 1; // 这一轮本身就是一个判断
        counters.decisions += this.stats.lastToolCallCount;
        this.stats.sinceLastSleep = counters;
      }

      if (step.skipped === null && step.trace?.state === 'DONE') {
        this.stats.wakesHandled += 1;
        this.stats.messagesSpoken += step.trace.outbox.filter((e) => e.kind === 'message').length;
      } else if (step.skipped === 'CONTEXT_TOO_SMALL') {
        this.stats.contextFailures += 1;
      } else if (step.skipped === 'DECISION_FAILED') {
        this.stats.decisionFailures += 1;
        this.stats.lastError = step.error;
      }
    } catch (e) {
      this.stats.lastError = e instanceof Error ? e.message : String(e);
    } finally {
      this.stats.busy = false;
      this.currentConversationId = '';
    }
  }

  /** 停止：让收件箱等待立刻返回，循环退出。 */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.notify();
    if (this.loopPromise) await this.loopPromise;
    this.loopPromise = null;

    /*
     * ★ 第 26 步：会话结束清理。
     *
     * 〔为什么放在最后〕循环已经停了，此时清理不会和工具调用แข่ง资源。
     *
     * 〔为什么 catch〕清理是收尾工作，失败不该让 stop 抛错。
     * 但要如实报到 stderr —— 静默吞掉会让泄漏无人知晓。
     */
    const hook = this.options.onStop;
    if (hook !== undefined) {
      try {
        await hook();
      } catch (e) {
        process.stderr.write('jlc: 会话清理失败: ' + (e instanceof Error ? e.message : String(e)) + '\n');
      }
    }
  }

  /** 只读统计，供 `/api/v1/agents` 之类展示。 */
  snapshot(): WorkerStats & {
    agentId: string;
    pending: number;
    wakeLogSize: number;
    /** 心跳统计：派发了几次、因无变化跳过了几次。 */
    beatStats: { dispatched: number; skipped: number };
  } {
    return {
      agentId: this.agentId,
      ...this.stats,
      pending: this.queue.diagnostics(this.agentId).pendingDepth,
      wakeLogSize: this.log.list({ agentId: this.agentId }).length,
      beatStats: { ...this.beatStats },
    };
  }

  /** 最近一轮的任务板动作结果（供界面/诊断读取）。 */
  recentTaskOps(): TaskOpResult[] {
    return [...this.taskOpResults];
  }

  /** 最近一轮的工具调用轨迹（供界面/诊断读取）。 */
  recentToolSteps(): ToolLoopStep[] {
    return [...this.toolSteps];
  }

  /** 最近几条唤醒记录，含"选择沉默"。 */
  recentWakes(limit = 10): ReturnType<WakeLog['list']> {
    const all = this.log.list({ agentId: this.agentId });
    return all.slice(-limit);
  }
}

/** 一轮的唯一 id。同一轮里 decide 闭包与 turn_end 必须一致。 */
function turnIdOf(agentId: string, seq: number): string {
  return `${agentId}-${seq}-${Date.now()}`;
}

/**
 * 把工具步骤压成摘要（供失败痕迹使用）。
 *
 * 〔为什么截断参数〕痕迹是 ndjson，一行一条；完整参数可能上千字符。
 * 诊断"在循环什么"只需要看前几十字符。
 */
export function summarizeToolSteps(
  steps: readonly import('./tool-loop.js').ToolLoopStep[],
): Array<{ name: string; ok: boolean; code?: string; args?: string }> {
  const out: Array<{ name: string; ok: boolean; code?: string; args?: string }> = [];
  for (const s of steps) {
    for (const { call, result } of s.results ?? []) {
      const raw = call.function.arguments;
      out.push({
        name: call.function.name,
        ok: result.ok,
        ...(result.code === null || result.code === undefined ? {} : { code: result.code }),
        args: raw.length > 80 ? `${raw.slice(0, 79)}…` : raw,
      });
    }
  }
  // 只留最后 20 条：前面几步的细节用处不大，尾部才是"卡在哪"
  return out.length > 20 ? out.slice(out.length - 20) : out;
}
