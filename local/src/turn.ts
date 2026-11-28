/**
 * turn 的生命周期。
 *
 * 设计取舍（运行时 §2）：
 *   · 一次 turn 只做一件事：取活 → 装配 → 决策 → 校验 → 执行 → 留痕 → 收尾。
 *   · **结构约束形状，不约束结论**：这里只校验动作类型、必填字段、权限。
 *     绝不根据内容改判（比如"说了 WATCH 但语气很急就改成 SPEAK"）——
 *     一旦运行时开始改判，它就变成第二个决策者，而它比模型笨得多。
 *   · **一条失败则整体拒绝**：预检阶段零副作用；只有全部通过才进入提交。
 *   · **提交顺序：先消息后任务板**。反过来的失败更糟：
 *     先改任务板再写消息，崩溃后会出现"任务显示完成了，但群里没有汇报"。
 *     反序只留下"汇报了但状态没改"，可以自动补。
 *
 * 已知边界：提交不是跨消息与任务板的分布式事务。消息批次内部原子（一次落盘），
 * 任务板单独一次写。第二段失败时第一段已生效——这是**有意的取舍**，靠顺序把
 * 损坏控制在可自动修复的方向。
 */

import type { Board } from './taskboard.js';

export type TurnState = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED' | 'SKIPPED' | 'CANCELLED';

/** 终态不可重入（§2.1）。 */
const TERMINAL: readonly TurnState[] = ['DONE', 'FAILED', 'SKIPPED', 'CANCELLED'];

export function isTerminal(state: TurnState): boolean {
  return TERMINAL.includes(state);
}

/** 允许的状态迁移。任何未列出的迁移都是 bug。 */
const TRANSITIONS: Readonly<Record<TurnState, readonly TurnState[]>> = {
  QUEUED: ['RUNNING', 'CANCELLED'],
  RUNNING: ['DONE', 'FAILED', 'SKIPPED', 'CANCELLED'],
  DONE: [],
  FAILED: [],
  SKIPPED: [],
  CANCELLED: [],
};

export function canTransition(from: TurnState, to: TurnState): boolean {
  return TRANSITIONS[from].includes(to);
}

export class TurnStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TurnStateError';
  }
}

// ── 动作（闭集，代码定义，不是字典） ────────────────

export type TurnAction =
  /**
   * 说话。
   *
   * `replyToSeq` 可选——指向它回复的那条消息（协作 §5.4）。
   * **可选是刻意的**：文档说"引用不引用是个人习惯"，
   * 强制引用会让 agent 为了填字段而编造因果。
   */
  | { type: 'speak'; segments: string[]; replyToSeq?: number }
  /**
   * 稍后回。
   *
   * `reason` 由 runTurn 填入（来自 decision.reason），不是模型输出的一部分。
   * 它随待办落盘，供"反复搁置"的判断使用。
   */
  | { type: 'defer'; seq: number; reason?: string }
  | { type: 'settle'; seq: number }
  | { type: 'claim'; taskId: string; expectedRevision: number }
  | { type: 'release'; taskId: string }
  | { type: 'complete'; taskId: string; summary: string }
  | { type: 'decline'; taskId: string; reason: string }
  | { type: 'delegate'; to: string; instruction: string };

export const ACTION_TYPES = [
  'speak',
  'defer',
  'settle',
  'claim',
  'release',
  'complete',
  'decline',
  'delegate',
] as const;

export interface TurnDecision {
  scene?: string;
  addressedToMe?: boolean;
  /** 决策理由，进 trace，供人下钻时看"它为什么这么做"。 */
  reason: string;
  form?: { burstSize?: number; avgChars?: number; tone?: string };
  actions: TurnAction[];
}

// ── 派生标签（确定性投影，不是判断） ─────────────────

export type TurnLabel =
  | 'WATCH'
  | 'WAIT'
  | 'SPEAK'
  | 'BURST'
  | 'CLAIM'
  | 'DELEGATE'
  | 'DECLINE';

/**
 * 从动作集**确定性地**派生一个标签，只用于记录与统计。
 *
 * 这是投影，不是判断：输入是模型已经声明的动作集合，这里不做任何内容理解。
 * 与"运行时按内容改判"是两件事。
 *
 * 优先级：干活类 > 委派 > 说话 > 待办 > 拒绝 > 沉默。
 */
export function deriveLabel(actions: readonly TurnAction[]): TurnLabel {
  if (actions.length === 0) return 'WATCH';

  const has = (t: TurnAction['type']) => actions.some((a) => a.type === t);

  if (has('claim') || has('release') || has('complete')) return 'CLAIM';
  if (has('delegate')) return 'DELEGATE';

  const speaks = actions.filter((a): a is Extract<TurnAction, { type: 'speak' }> => a.type === 'speak');
  if (speaks.length > 0) {
    const total = speaks.reduce((n, s) => n + s.segments.length, 0);
    return total > 1 ? 'BURST' : 'SPEAK';
  }

  if (has('defer')) return 'WAIT';
  if (has('decline')) return 'DECLINE';
  return 'WATCH';
}

// ── 校验上下文 ──────────────────────────────────────

export interface TurnPermissions {
  /** 说话/稍后回/标记已处理需要会话成员身份。 */
  isConversationMember: boolean;
  /** 认领/放手/完成/拒绝需要任务板写权限。 */
  canWriteTasks: boolean;
  /** 委派目标可达（对方存在且未被策略挡住）。 */
  reachableAgents: readonly string[];
  /** 当前任务 revision，用于 claim 的一致性校验。 */
  taskRevisions?: Readonly<Record<string, number>>;
  /** 当前 agent 正在参与的任务，用于 release/complete 的资格校验。 */
  participatedTasks?: readonly string[];
}

export type ValidationCode =
  | 'UNKNOWN_ACTION'
  | 'MISSING_FIELD'
  | 'EMPTY_SEGMENT'
  | 'NOT_MEMBER'
  | 'NO_TASK_WRITE'
  | 'UNREACHABLE_TARGET'
  | 'REVISION_MISMATCH'
  | 'NOT_PARTICIPANT';

export interface ValidationIssue {
  code: ValidationCode;
  /** 第几个动作（0-based）；-1 表示整体问题。 */
  index: number;
  message: string;
}

// ── 形状校验 ────────────────────────────────────────

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '';
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v > 0;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

/** 只校验形状，不校验权限。 */
export function validateShape(decision: TurnDecision): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  if (typeof decision.reason !== 'string' || decision.reason.trim() === '') {
    issues.push({ code: 'MISSING_FIELD', index: -1, message: 'reason 必须是非空字符串' });
  }

  if (!Array.isArray(decision.actions)) {
    issues.push({ code: 'MISSING_FIELD', index: -1, message: 'actions 必须是数组（可为空）' });
    return issues;
  }

  decision.actions.forEach((action, i) => {
    const known = ACTION_TYPES.includes(action?.type as (typeof ACTION_TYPES)[number]);
    if (!known) {
      issues.push({
        code: 'UNKNOWN_ACTION',
        index: i,
        message: `未知动作类型: ${JSON.stringify(action?.type)}`,
      });
      return;
    }

    switch (action.type) {
      case 'speak': {
        if (!Array.isArray(action.segments) || action.segments.length === 0) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'speak 必须至少一段' });
          break;
        }
        action.segments.forEach((seg, k) => {
          if (!isNonEmptyString(seg)) {
            issues.push({
              code: 'EMPTY_SEGMENT',
              index: i,
              message: `第 ${k} 段为空或不是字符串`,
            });
          }
        });
        // replyToSeq 可选；给了就必须是正整数。
        // 指向未来 / 指向不存在由消息层在落盘时判（那里才知道自己的 seq）。
        if (action.replyToSeq !== undefined && !isPositiveInt(action.replyToSeq)) {
          issues.push({
            code: 'MISSING_FIELD',
            index: i,
            message: 'speak 的 replyToSeq 给了就必须是正整数',
          });
        }
        break;
      }
      case 'defer':
      case 'settle': {
        if (!isPositiveInt(action.seq)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: `${action.type} 的 seq 必须是正整数` });
        }
        break;
      }
      case 'claim': {
        if (!isNonEmptyString(action.taskId)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'claim 需要 taskId' });
        }
        if (!isNonNegativeInt(action.expectedRevision)) {
          issues.push({
            code: 'MISSING_FIELD',
            index: i,
            message: 'claim 需要 expectedRevision（非负整数）',
          });
        }
        break;
      }
      case 'release': {
        if (!isNonEmptyString(action.taskId)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'release 需要 taskId' });
        }
        break;
      }
      case 'complete': {
        if (!isNonEmptyString(action.taskId)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'complete 需要 taskId' });
        }
        if (typeof action.summary !== 'string') {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'complete 需要 summary（可为空串）' });
        }
        break;
      }
      case 'decline': {
        if (!isNonEmptyString(action.taskId)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'decline 需要 taskId' });
        }
        if (!isNonEmptyString(action.reason)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'decline 需要具体 reason' });
        }
        break;
      }
      case 'delegate': {
        if (!isNonEmptyString(action.to)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'delegate 需要 to' });
        }
        if (!isNonEmptyString(action.instruction)) {
          issues.push({ code: 'MISSING_FIELD', index: i, message: 'delegate 需要 instruction' });
        }
        break;
      }
    }
  });

  return issues;
}

// ── 权限与一致性校验 ────────────────────────────────

export function validatePermissions(
  decision: TurnDecision,
  perms: TurnPermissions,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  /**
   * 同一轮里已经 claim 成功的任务。
   *
   * **为什么需要**：动作是**按顺序执行**的，但校验只看轮次开始时的快照。
   * 于是 `claim` + `complete` 放一轮里会失败——claim 把它变成参与者，
   * 可校验时它还"不是参与者"。
   *
   * 这不是理论问题：实测中 agent 一次输出（claim_task 工具之外）claim+complete
   * 就撞上了 `NOT_PARTICIPANT`，而它其实是合法的操作序列。
   *
   * 修法是让校验**按同一份动作列表推演**，而不是各自对着旧快照判断。
   */
  const claimedThisTurn = new Set<string>();

  decision.actions.forEach((action, i) => {
    switch (action.type) {
      case 'speak':
      case 'defer':
      case 'settle': {
        if (!perms.isConversationMember) {
          issues.push({ code: 'NOT_MEMBER', index: i, message: `${action.type} 需要会话成员身份` });
        }
        break;
      }
      case 'claim': {
        if (!perms.canWriteTasks) {
          issues.push({ code: 'NO_TASK_WRITE', index: i, message: 'claim 需要任务板写权限' });
          break;
        }
        if (isNonEmptyString(action.taskId)) claimedThisTurn.add(action.taskId);
        const current = perms.taskRevisions?.[action.taskId];
        if (current !== undefined && current !== action.expectedRevision) {
          issues.push({
            code: 'REVISION_MISMATCH',
            index: i,
            message: `claim 的 expectedRevision ${action.expectedRevision} 与当前 ${current} 不符（别人先改了）`,
          });
        }
        break;
      }
      case 'release':
      case 'complete': {
        if (!perms.canWriteTasks) {
          issues.push({ code: 'NO_TASK_WRITE', index: i, message: `${action.type} 需要任务板写权限` });
          break;
        }
        // 本轮刚 claim 的也算参与者——否则 claim+complete 同轮会误判
        if (
          perms.participatedTasks &&
          !perms.participatedTasks.includes(action.taskId) &&
          !claimedThisTurn.has(action.taskId)
        ) {
          issues.push({
            code: 'NOT_PARTICIPANT',
            index: i,
            message: `${action.type} 要求是 ${action.taskId} 的参与者`,
          });
        }
        break;
      }
      case 'decline': {
        if (!perms.canWriteTasks) {
          issues.push({ code: 'NO_TASK_WRITE', index: i, message: 'decline 需要任务板写权限' });
        }
        break;
      }
      case 'delegate': {
        if (!perms.reachableAgents.includes(action.to)) {
          issues.push({
            code: 'UNREACHABLE_TARGET',
            index: i,
            message: `委派目标不可达: ${action.to}`,
          });
        }
        break;
      }
    }
  });

  return issues;
}

// ── outbox 与提交 ───────────────────────────────────

export type OutboxKind = 'message' | 'task' | 'cursor';
export type OutboxStatus = 'PENDING' | 'COMMITTED' | 'FAILED';

export interface OutboxEntry {
  kind: OutboxKind;
  /** message 时为分配到的 seq；task 时为 taskId；cursor 时为 seq。 */
  ref: string;
  status: OutboxStatus;
  error?: string;
}

export interface TurnTrace {
  turnId: string;
  agentId: string;
  conversationId: string;
  startedAt: string;
  finishedAt: string;
  state: TurnState;
  label: TurnLabel;
  reason: string;
  actions: TurnAction[];
  issues: ValidationIssue[];
  outbox: OutboxEntry[];
  /** 装配时的可见截止（§5.1）；未装配则为 null。 */
  contextWatermark: number | null;
}

export interface TurnDrivers {
  /**
   * 追加消息。
   *
   * `extra` 携带**这一轮是怎么产生这些消息的**（工具轨迹）。
   * 通过参数而不是全局状态传：驱动层不该知道 worker 的内部字段。
   */
  appendMessages(
    segments: string[],
    extra?: {
      trace?: unknown;
      reasoning?: string;
      /**
       * 这批消息在回复哪一条（协作 §5.4）。
       *
       * 注意：一轮里可能有多个 speak 动作，各自 replyToSeq 不同。
       * 但 **burst 是同一次发言的碎片**，逻辑上共用同一个 replyToSeq，
       * 所以这里只传一个值。若一轮里有多个 speak 且指向不同消息，
       * 由 runTurn 按动作顺序分批调用。
       */
      replyToSeq?: number;
    },
  ): Promise<number[]>;
  applyTaskOps(ops: TurnAction[]): Promise<void>;
  /**
   * 落地的"稍后回 / 已处理"（协作 §5.2）。
   *
   * **为什么必须单独一个驱动而不是塞进 applyTaskOps**：
   * 任务板与会话游标是两种介质（板是团队共享的 JSON，游标是每人私有的文件）。
   * 混在一个方法里，驱动实现就得既懂板又懂游标，而且其中一个失败会让
   * 另一个回滚——但这两件事本来互不相干。
   */
  applyCursorOps(ops: TurnAction[]): Promise<void>;
}

export interface TurnInput {
  turnId: string;
  agentId: string;
  conversationId: string;
  decision: TurnDecision;
  permissions: TurnPermissions;
  drivers: TurnDrivers;
  /** 装配时拍的可见截止。 */
  contextWatermark?: number;
  /** 附到这批消息上的额外信息（工具轨迹）。 */
  messageExtra?: { trace?: unknown; reasoning?: string };
  now?: () => number;
}

/**
 * 跑完一次 turn。
 *
 * 三段：
 *   ① 预检：形状 + 权限，零副作用。任一失败 → SKIPPED
 *   ② 提交消息：一次批量落盘。失败 → FAILED（此时什么都没生效）
 *   ③ 提交任务板：失败 → FAILED（消息已生效，留痕标明可自动补）
 */
export async function runTurn(input: TurnInput): Promise<TurnTrace> {
  const now = input.now ?? Date.now;
  const started = new Date(now()).toISOString();

  const base: TurnTrace = {
    turnId: input.turnId,
    agentId: input.agentId,
    conversationId: input.conversationId,
    startedAt: started,
    finishedAt: started,
    state: 'RUNNING',
    label: deriveLabel(input.decision.actions),
    reason: input.decision.reason,
    actions: input.decision.actions,
    issues: [],
    outbox: [],
    contextWatermark: input.contextWatermark ?? null,
  };

  // ① 预检 —— 零副作用
  const issues = [
    ...validateShape(input.decision),
    ...validatePermissions(input.decision, input.permissions),
  ];
  if (issues.length > 0) {
    return { ...base, state: 'SKIPPED', issues, finishedAt: new Date(now()).toISOString() };
  }

  const messages = input.decision.actions.filter(
    (a): a is Extract<TurnAction, { type: 'speak' }> => a.type === 'speak',
  );
  const segments = messages.flatMap((m) => m.segments);
  const taskOps = input.decision.actions.filter((a) =>
    ['claim', 'release', 'complete', 'decline'].includes(a.type),
  );
  /**
   * 游标动作：defer（稍后回）/ settle（已处理）。
   *
   * 〔为什么这一轮的改动重要〕在这之前 `defer` 只是被记进 outbox 就算完事，
   * 游标**完全没变**——agent 说"稍后回"，那条消息就永远丢了。
   * 这正是"沉默是默认"退化成"必回"的原因之一：它没有留下"我可以晚点回"的凭据。
   */
  /**
   * 游标动作。
   *
   * ★ defer 会带上**本轮的理由**（`decision.reason`）。
   *
   * 〔为什么在 runTurn 里附而不是让驱动层去猜〕驱动层只有动作、没有理由。
   * 而"为什么先不回"正是判断"反复搁置"的唯一依据——没有它，
   * 待办只能记次数、记不出模式（阶段 E4 的 triagePending 就缺数据）。
   *
   * 〔为什么用 decision.reason 而不是每个 defer 自己的理由〕
   * 动作闭集里 defer 只有 seq（{`type:'defer', seq}`），加字段会改变
   * 模型的输出契约；而"这一轮为什么这么做"本来就是 decision 层面的信息。
   */
  const cursorOps: TurnAction[] = input.decision.actions
    .filter((a) => a.type === 'defer' || a.type === 'settle')
    .map((a) =>
      a.type === 'defer'
        ? { ...a, reason: input.decision.reason }
        : a,
    );

  const outbox: OutboxEntry[] = [];

  // ② 先提交消息（顺序有讲究，见文件头注释）
  if (segments.length > 0) {
    try {
      // 〔为什么按 speak 动作分批〕每个 speak 可以指向不同的消息。
      // 如果合并成一批，只能用一个 replyToSeq，另一个动作的引用就丢了。
      // burst 的语义是"同一次发言的碎片"，所以**同一动作内的多段**共用引用。
      for (const message of messages) {
        const extra = {
          ...(input.messageExtra ?? {}),
          ...(message.replyToSeq === undefined ? {} : { replyToSeq: message.replyToSeq }),
        };
        const seqs = await input.drivers.appendMessages(
          message.segments,
          Object.keys(extra).length === 0 ? undefined : extra,
        );
        seqs.forEach((seq) =>
          outbox.push({ kind: 'message', ref: String(seq), status: 'COMMITTED' }),
        );
      }
    } catch (e) {
      outbox.push({
        kind: 'message',
        ref: 'batch',
        status: 'FAILED',
        error: e instanceof Error ? e.message : String(e),
      });
      return { ...base, state: 'FAILED', outbox, finishedAt: new Date(now()).toISOString() };
    }
  }

  // ③ 再提交任务板
  if (taskOps.length > 0) {
    try {
      await input.drivers.applyTaskOps(taskOps);
      taskOps.forEach((op, i) =>
        outbox.push({
          kind: 'task',
          ref: 'taskId' in op ? op.taskId : `${i}`,
          status: 'COMMITTED',
        }),
      );
    } catch (e) {
      outbox.push({
        kind: 'task',
        ref: 'batch',
        status: 'FAILED',
        error: e instanceof Error ? e.message : String(e),
      });
      return { ...base, state: 'FAILED', outbox, finishedAt: new Date(now()).toISOString() };
    }
  }

  // ④ 最后提交游标（defer / settle）
  if (cursorOps.length > 0) {
    try {
      await input.drivers.applyCursorOps(cursorOps);
      cursorOps.forEach((op) =>
        outbox.push({
          kind: 'cursor',
          ref: String('seq' in op ? op.seq : ''),
          status: 'COMMITTED',
        }),
      );
    } catch (e) {
      outbox.push({
        kind: 'cursor',
        ref: 'batch',
        status: 'FAILED',
        error: e instanceof Error ? e.message : String(e),
      });
      return { ...base, state: 'FAILED', outbox, finishedAt: new Date(now()).toISOString() };
    }
  }

  return { ...base, state: 'DONE', outbox, finishedAt: new Date(now()).toISOString() };
}

/**
 * 状态迁移。终态不可重入——续做要开新 turn。
 */
export function transition(from: TurnState, to: TurnState): TurnState {
  if (isTerminal(from)) {
    throw new TurnStateError(`turn 已是终态 ${from}，不可重入（续做请开新 turn）`);
  }
  if (!canTransition(from, to)) {
    throw new TurnStateError(`非法迁移 ${from} → ${to}`);
  }
  return to;
}

/** 给调用方的只读视图：这个 turn 能不能再推进。 */
export function assertNotTerminal(state: TurnState): void {
  if (isTerminal(state)) {
    throw new TurnStateError(`turn 已是终态 ${state}`);
  }
}

/** 便于测试与诊断：把 board 转成 claim 校验需要的 revision 表。 */
export function revisionsOf(board: Board): Record<string, number> {
  const out: Record<string, number> = {};
  for (const task of board.tasks) out[task.id] = task.revision;
  return out;
}
