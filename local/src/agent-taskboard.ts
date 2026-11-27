/**
 * 把任务板接进 worker。
 *
 * **文档依据：**
 *
 *   体系 §4.4：四种参与方式——单接 `solo` / 协作 `coop` / 竞争 `compete` / 不接 `decline`。
 *     "真实需求是四种方式并存。"
 *     默认 `solo`："它最便宜、最容易验收。协作和竞争都要额外成本，应该'值得才用'。"
 *
 *   运行时 §4.6 给了完整数据结构与机制（mode / capacity / participants / declines / acceptance）。
 *
 *   运行时 §2.3：`claim`/`release`/`complete`/`decline` 是**动作闭集**的一部分。
 *
 *   运行时 §6.1：**单写者 + 显式写队列**。
 *     "单写者把'多写者要事务'这个问题消掉了"，但"多个 agent 同时要写时怎么排队"仍需显式处理。
 *     任务板的 `boardRevision` CAS 是这里的一致性机制。
 *
 * **本文件只做三件事：**
 *   ① 把 turn 的动作（TurnAction）翻译成 taskboard 调用
 *   ② 提供 `TurnPermissions`（taskRevisions / participatedTasks）
 *   ③ 把"没人接"的聚合状态算出来（stalled），供通知人
 */

import { readBoard, claim, decline, complete, release, type Board, type Task } from './taskboard.js';
import type { TurnAction, TurnPermissions } from './turn.js';

/** 任务板的路径。放在顶层 `tasks/`，不是 agent 私有目录（体系 §13.1）。 */
export function boardPathOf(root: string): string {
  return `${root}/tasks/board.json`;
}

export interface TaskboardContext {
  boardPath: string;
  agentId: string;
}

/**
 * 从任务板算出这个 agent 的权限视图。
 *
 * **为什么每次动作前都要重算**：任务板是多 agent 共享的，
 * 别人可能刚刚改过 `revision`。用旧值做 CAS 会失败——
 * 而那正是 CAS 存在的意义（体系 §4.2）。
 */
export async function permissionsFromBoard(
  boardPath: string,
  agentId: string,
  base: TurnPermissions,
): Promise<TurnPermissions> {
  const board = await readBoard(boardPath).catch(() => null);
  if (board === null) {
    return { ...base, canWriteTasks: false };
  }

  const taskRevisions: Record<string, number> = {};
  const participatedTasks: string[] = [];

  for (const task of board.tasks) {
    if (task.status === 'deleted') continue;
    taskRevisions[task.id] = task.revision;

    const mine = task.participants.find((p) => p.agentId === agentId);
    if (mine !== undefined && mine.state === 'active') {
      participatedTasks.push(task.id);
    }
  }

  return {
    ...base,
    canWriteTasks: true,
    taskRevisions,
    participatedTasks,
  };
}

// ── 动作翻译 ────────────────────────────────────────

export interface TaskOpResult {
  action: string;
  taskId: string;
  ok: boolean;
  /** 失败原因（结构化，不是让人猜文案）。 */
  code?: 'FULL' | 'CONFLICT' | 'NOT_FOUND' | 'DELETED' | 'BLOCKED' | 'NOT_PARTICIPANT' | 'OTHER';
  message?: string;
}

/**
 * 执行任务板动作。
 *
 * **每条动作独立成败**：一个 claim 失败不该让同一轮里的 decline 也不执行。
 * 这与 `turn.ts` 的"一条失败则整体拒绝"不同——那里拒绝的是**发言**，
 * 这里是**任务板写入**，后者可以部分成功。
 */
export async function applyTaskActions(
  boardPath: string,
  agentId: string,
  actions: readonly TurnAction[],
): Promise<TaskOpResult[]> {
  const results: TaskOpResult[] = [];

  for (const action of actions) {
    if (
      action.type !== 'claim' &&
      action.type !== 'release' &&
      action.type !== 'complete' &&
      action.type !== 'decline'
    ) {
      continue;
    }

    const taskId = action.taskId;
    try {
      switch (action.type) {
        case 'claim':
          await claim(boardPath, taskId, agentId, {
            expectedRevision: action.expectedRevision,
          });
          results.push({ action: action.type, taskId, ok: true });
          break;

        case 'release':
          await release(boardPath, taskId, agentId);
          results.push({ action: action.type, taskId, ok: true });
          break;

        case 'complete':
          await complete(boardPath, taskId, agentId, action.summary);
          results.push({ action: action.type, taskId, ok: true });
          break;

        case 'decline':
          await decline(boardPath, taskId, agentId, action.reason);
          results.push({ action: action.type, taskId, ok: true });
          break;
      }
    } catch (error) {
      const code = codeOf(error);
      results.push({
        action: action.type,
        taskId,
        ok: false,
        code,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return results;
}

/**
 * 把错误映射成结构化失败码。
 *
 * **优先读 `TaskBoardError.reason`**，而不是在 message 里找关键词——
 * 靠文案匹配会把"改动一句错误消息"变成"改变行为"，这是最脆的耦合。
 * 只有非 TaskBoardError 才回落（那时没有结构化信息可用）。
 */
function codeOf(error: unknown): NonNullable<TaskOpResult['code']> {
  const reason = (error as { reason?: unknown }).reason;
  if (typeof reason === 'string') {
    for (const code of ['FULL', 'CONFLICT', 'NOT_FOUND', 'DELETED', 'BLOCKED'] as const) {
      if (reason === code) return code;
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('参与') || message.includes('参与者')) return 'NOT_PARTICIPANT';
  return 'OTHER';
}

// ── "没人接"的聚合（体系 §4.4 decline 的价值在聚合） ──

export type ContainerState = 'active' | 'stalled' | 'pending' | 'completed';

export interface TaskAggregate {
  taskId: string;
  subject: string;
  /**
   * 任务当前 revision。
   *
   * **必须给 agent**——它做 claim 时要带 `expectedRevision` 做 CAS。
   * 不给的话 agent 只能猜，而猜的 revision 一定失败。
   */
  revision: number;
  mode: Task['mode'];
  capacity: number;
  /** 当前状态。 */
  state: ContainerState;
  /** 还有几个空位。 */
  remaining: number;
  /** 已经接了的人。 */
  accepted: string[];
  /** 明确不接的人 + 原因。 */
  declined: Array<{ agentId: string; reason: string }>;
  /** 谁能接（solo/coop 的可选人，来自 candidates）。 */
  candidates: string[];
}

/**
 * 算出一个任务的聚合状态。
 *
 * **三种情形必须区分**（运行时 §4.6）：
 *
 * | 情形 | 板上状态 | 人看到什么 |
 * |---|---|---|
 * | 还有人在做 | `active` | 正常，不打扰 |
 * | **所有人都 decline 了** | `stalled` | **立刻通知人** |
 * | 没人看过（沉默） | `pending` | 不通知；可能是唤醒问题 |
 *
 * 〔为什么必须区分〕"沉默无法区分'没人愿意'和'没人看到'。
 * 这两种情况的处理方式完全不同。"
 */
export function aggregateTask(task: Task): TaskAggregate {
  const accepted = task.participants.filter((p) => p.state === 'active').map((p) => p.agentId);
  const declined = task.declines.map((d) => ({ agentId: d.agentId, reason: d.reason }));
  const candidates = [...task.candidates];
  const remaining = Math.max(0, task.capacity - accepted.length);

  let state: ContainerState;
  if (task.status === 'completed') {
    state = 'completed';
  } else if (task.status === 'stalled') {
    state = 'stalled';
  } else if (accepted.length > 0) {
    state = 'active';
  } else if (candidates.length > 0 && declined.length >= candidates.length) {
    // 所有候选人都明确拒绝了 → 这才是"没人愿意"
    state = 'stalled';
  } else {
    // 有人还没表态 → 是唤醒问题，不是意愿问题
    state = 'pending';
  }

  return {
    taskId: task.id,
    subject: task.subject,
    revision: task.revision,
    mode: task.mode,
    capacity: task.capacity,
    state,
    remaining,
    accepted,
    declined,
    candidates,
  };
}

/** 所有任务的聚合视图。 */
export async function aggregateBoard(boardPath: string): Promise<TaskAggregate[]> {
  const board: Board = await readBoard(boardPath);
  return board.tasks.filter((t) => t.status !== 'deleted').map(aggregateTask);
}

/** 需要立刻通知人的任务（stalled）。 */
export function stalledTasks(aggregates: readonly TaskAggregate[]): TaskAggregate[] {
  return aggregates.filter((a) => a.state === 'stalled');
}
