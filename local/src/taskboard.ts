/**
 * 任务板。
 *
 * 设计取舍（运行时 §4.2、§4.6）：
 *   · 真相是一个 JSON 快照，不是增量日志——任务数量小、查询频繁，快照更简单
 *   · **两级 revision**：boardRevision 管整表，task.revision 管单任务。
 *     只比任务级会互相覆盖：两个写者基于同一快照写回，后写的把先写的整条记录抹掉。
 *   · 写入走**单写者队列**，天然串行；boardRevision 校验是跨进程的兜底检测。
 *   · 文件原子性 ≠ 事务原子性：writeFileAtomic 保证读者看到完整文件，
 *     但不保证两个写者不互相覆盖。所以必须串行化 + 版本校验。
 *
 * 已知边界：单写者队列只在**单进程内**有效。开两个 jlc serve 会绕过它，
 * 此时只能靠 boardRevision 检测冲突并报错，不能静默覆盖（见 runtime §6.1）。
 */

import { readTextFile, writeFileAtomic, ensureDir } from './fsx.js';
import { dirname } from 'node:path';

export type TaskMode = 'solo' | 'coop' | 'compete';
export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'stalled' | 'deleted';
export type BoardParticipantState = 'active' | 'done' | 'abandoned';

export interface BoardParticipant {
  agentId: string;
  joinedAt: string;
  state: BoardParticipantState;
  /** coop 时：分到哪一片。solo/compete 为 null。 */
  share: string | null;
  /** compete 时：我这版的产出引用。 */
  resultRef: string | null;
  /** 认领即获得租约；过期可被他人接管。续期不改 revision。 */
  leaseUntil: string | null;
}

export interface Decline {
  agentId: string;
  /** 必填且要具体：为什么这活不该我接。 */
  reason: string;
  at: string;
}

export interface Acceptance {
  kind: 'auto' | 'human' | 'agent';
  criteria: string;
  /** compete 时谁判赢；auto 时为 null。 */
  judgeId: string | null;
}

export interface Task {
  id: string;
  revision: number;
  subject: string;
  description: string;
  status: TaskStatus;
  mode: TaskMode;
  capacity: number;
  participants: BoardParticipant[];
  declines: Decline[];
  acceptance: Acceptance;
  blockedBy: string[];
  /** 提示性路径前缀，不是锁（§4.2）。 */
  writeScopes: string[];
  /**
   * 谁被期望考虑这个任务。用于判定"所有人都 declined 了 → stalled"。
   * 为空表示不追踪——此时永远不会自动变 stalled。
   */
  candidates: string[];
}

export interface Board {
  boardRevision: number;
  tasks: Task[];
}

export interface CreateTaskInput {
  id: string;
  subject: string;
  description?: string;
  mode?: TaskMode;
  /** solo 默认 1；coop/compete 必须显式给。 */
  capacity?: number;
  acceptance?: Partial<Acceptance>;
  blockedBy?: string[];
  writeScopes?: string[];
  candidates?: string[];
}

export interface ClaimOptions {
  /** 租约时长，默认 5 分钟。 */
  leaseMs?: number;
  /**
   * 期望的任务 revision。给了就做 CAS：板上 revision 不等于它就拒绝（CONFLICT）。
   *
   * 〔为什么必须有〕agent 是"先看到任务、再决定认领"的。它看到的是 revision=3；
   * 若期间别人改成了 4，它基于旧信息做的决定就该作废，而不是覆盖别人的改动（体系 §4.2）。
   */
  expectedRevision?: number;
  /** coop 时声明自己要哪一片。 */
  share?: string;
  /** 注入"当前时间"，便于测试租约过期。 */
  now?: number;
}

/** 认领失败的原因，调用方据此区分"已满"和"冲突"。 */
export type ClaimFailure = 'FULL' | 'CONFLICT' | 'NOT_FOUND' | 'DELETED' | 'BLOCKED';

export class TaskBoardError extends Error {
  readonly reason: ClaimFailure;
  constructor(reason: ClaimFailure, message: string) {
    super(message);
    this.name = 'TaskBoardError';
    this.reason = reason;
  }
}

// ── 单写者队列 ──────────────────────────────────────

/**
 * 进程内串行化所有写操作。
 *
 * 为什么需要它：`read → 改 → write` 三步之间若允许交错，
 * 两个基于同一快照的写者会互相覆盖（实验里实测过：认领记录被抹掉）。
 * 队列让这三步成为一个不可分割的单元——不需要文件锁。
 */
let queueTail: Promise<unknown> = Promise.resolve();

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ── 读写 ────────────────────────────────────────────

export async function readBoard(boardPath: string): Promise<Board> {
  const text = await readTextFile(boardPath);
  if (text === null) return { boardRevision: 0, tasks: [] };
  const parsed = JSON.parse(text) as Board;
  if (typeof parsed.boardRevision !== 'number') {
    throw new Error(`任务板损坏：缺少 boardRevision（${boardPath}）`);
  }
  return parsed;
}

async function writeBoard(boardPath: string, board: Board): Promise<void> {
  await ensureDir(dirname(boardPath));
  await writeFileAtomic(boardPath, `${JSON.stringify(board, null, 2)}\n`);
}

/**
 * 串行化的读-改-写。
 *
 * `mutate` 返回新 board；返回 null 表示"不改"。抛错则原样传出，不写盘。
 */
async function transact<T>(
  boardPath: string,
  mutate: (board: Board) => { board: Board; result: T } | null,
): Promise<T> {
  return serialized(async () => {
    const board = await readBoard(boardPath);
    const next = mutate(board);
    if (next === null) {
      throw new Error('内部错误：mutate 不应返回 null，用 throw 表达失败');
    }
    const stamped: Board = {
      boardRevision: board.boardRevision + 1,
      tasks: next.board.tasks,
    };
    await writeBoard(boardPath, stamped);
    return next.result;
  });
}

// ── 校验 ────────────────────────────────────────────

/**
 * 跨进程兜底：写前确认磁盘上的 boardRevision 仍是调用方读到的那个。
 *
 * 单进程下队列已保证串行，这一步恒等通过；它的价值是**检测另一个进程的并发写**，
 * 让冲突显式失败而不是静默覆盖。
 */
export async function assertBoardRevision(boardPath: string, expected: number): Promise<void> {
  const current = await readBoard(boardPath);
  if (current.boardRevision !== expected) {
    throw new TaskBoardError(
      'CONFLICT',
      `任务板已被其他进程修改（期望 boardRevision ${expected}，实际 ${current.boardRevision}）`,
    );
  }
}

function requireTask(board: Board, taskId: string): Task {
  const task = board.tasks.find((t) => t.id === taskId);
  if (!task) throw new TaskBoardError('NOT_FOUND', `任务不存在: ${taskId}`);
  if (task.status === 'deleted') throw new TaskBoardError('DELETED', `任务已删除: ${taskId}`);
  return task;
}

/** blockedBy 里任何未完成的任务都会挡住认领。 */
function assertNotBlocked(board: Board, task: Task): void {
  for (const dep of task.blockedBy) {
    const depTask = board.tasks.find((t) => t.id === dep);
    if (!depTask || depTask.status !== 'completed') {
      throw new TaskBoardError('BLOCKED', `任务 ${task.id} 被 ${dep} 挡住（未完成）`);
    }
  }
}

/** 活跃 + 租约未过期的参与者。 */
function activeHolders(task: Task, now: number): BoardParticipant[] {
  return task.participants.filter(
    (p) =>
      p.state === 'active' &&
      (p.leaseUntil === null || Date.parse(p.leaseUntil) > now),
  );
}

function isStalled(task: Task): boolean {
  if (task.candidates.length === 0) return false;
  if (task.participants.some((p) => p.state === 'active' || p.state === 'done')) return false;
  const declined = new Set(task.declines.map((d) => d.agentId));
  return task.candidates.every((c) => declined.has(c));
}

// ── 操作 ────────────────────────────────────────────

/**
 * 默认验收标准。
 *
 * **空 criteria 是错的**（体系 §4.5："委派必须带验收标准，且委派者负责验收"）。
 * 没有验收标准的任务，接的人不知道做到什么算完，判的人也判不出来——
 * 这正是协作实验里"交了就不管"的成因。
 */
export function defaultAcceptance(): Acceptance {
  return {
    kind: 'auto',
    criteria: '产出可被复核：改动有提交或补丁，验收者能按描述复现',
    judgeId: null,
  };
}

export async function createTask(boardPath: string, input: CreateTaskInput): Promise<Task> {
  return transact(boardPath, (board) => {
    if (board.tasks.some((t) => t.id === input.id)) {
      throw new TaskBoardError('CONFLICT', `任务已存在: ${input.id}`);
    }
    const mode: TaskMode = input.mode ?? 'solo';
    const capacity = input.capacity ?? (mode === 'solo' ? 1 : 2);
    if (capacity < 1) throw new Error('capacity 必须 >= 1');
    if (mode === 'solo' && capacity !== 1) {
      throw new Error('solo 模式的 capacity 必须是 1');
    }

    const acceptance: Acceptance = {
      kind: input.acceptance?.kind ?? 'auto',
      criteria: input.acceptance?.criteria ?? defaultAcceptance().criteria,
      judgeId: input.acceptance?.judgeId ?? null,
    };
    // 验收标准必须有实质内容（体系 §4.5："委派必须带验收标准"）。
    // 空串不是"无所谓"，是"没写清楚"——那样接的人不知道做到什么算完。
    if (acceptance.criteria.trim() === '') {
      throw new Error('任务必须有验收标准（acceptance.criteria）——空标准等于没有标准');
    }

    const task: Task = {
      id: input.id,
      revision: 1,
      subject: input.subject,
      description: input.description ?? '',
      status: 'pending',
      mode,
      capacity,
      participants: [],
      declines: [],
      acceptance,
      blockedBy: input.blockedBy ?? [],
      writeScopes: input.writeScopes ?? [],
      candidates: input.candidates ?? [],
    };

    return { board: { ...board, tasks: [...board.tasks, task] }, result: task };
  });
}

export async function claim(
  boardPath: string,
  taskId: string,
  agentId: string,
  options: ClaimOptions = {},
): Promise<Task> {
  const now = options.now ?? Date.now();
  const leaseMs = options.leaseMs ?? 5 * 60_000;

  return transact(boardPath, (board) => {
    const task = requireTask(board, taskId);
    assertNotBlocked(board, task);

    // CAS：agent 基于 revision=3 做的决定，不能在板上已经变成 4 时生效。
    // **必须在容量检查之前**——否则"已满"会掩盖"你已经过时了"，
    // 而这两件事对 agent 的下一步动作含义完全不同：
    // 过时 → 重读任务再决定；已满 → 换别的任务。
    if (options.expectedRevision !== undefined && task.revision !== options.expectedRevision) {
      throw new TaskBoardError(
        'CONFLICT',
        `任务已变更：期望 revision=${options.expectedRevision}，实际 ${task.revision}`,
      );
    }

    if (task.status === 'completed') {
      throw new TaskBoardError('CONFLICT', `任务已完成: ${taskId}`);
    }

    // 已在里面：幂等成功，续一次租约
    const existing = task.participants.find((p) => p.agentId === agentId);
    if (existing && existing.state === 'active') {
      const participants = task.participants.map((p) =>
        p.agentId === agentId
          ? { ...p, leaseUntil: new Date(now + leaseMs).toISOString() }
          : p,
      );
      const next: Task = { ...task, participants, revision: task.revision + 1 };
      return {
        board: { ...board, tasks: board.tasks.map((t) => (t.id === taskId ? next : t)) },
        result: next,
      };
    }

    // 容量按"活跃且租约有效"算；过期者腾出名额
    const holders = activeHolders(task, now);
    if (holders.length >= task.capacity) {
      throw new TaskBoardError(
        'FULL',
        `任务已满（${task.mode} 容量 ${task.capacity}，当前 ${holders.length} 个活跃认领者）`,
      );
    }

    const participants = task.participants
      // 过期未完成者标记 abandoned，保留痕迹
      .map((p) =>
        p.state === 'active' && p.leaseUntil !== null && Date.parse(p.leaseUntil) <= now
          ? { ...p, state: 'abandoned' as BoardParticipantState }
          : p,
      )
      .filter((p) => p.agentId !== agentId)
      .concat([
        {
          agentId,
          joinedAt: new Date(now).toISOString(),
          state: 'active' as BoardParticipantState,
          share: options.share ?? null,
          resultRef: null,
          leaseUntil: new Date(now + leaseMs).toISOString(),
        },
      ]);

    const next: Task = {
      ...task,
      participants,
      status: 'in_progress',
      revision: task.revision + 1,
    };
    return {
      board: { ...board, tasks: board.tasks.map((t) => (t.id === taskId ? next : t)) },
      result: next,
    };
  });
}

/**
 * 明确不接。与沉默的区别：这个留痕、有原因，且能触发 stalled。
 */
export async function decline(
  boardPath: string,
  taskId: string,
  agentId: string,
  reason: string,
  now: number = Date.now(),
): Promise<Task> {
  if (reason.trim() === '') {
    throw new Error('decline 必须给出具体原因');
  }

  return transact(boardPath, (board) => {
    const task = requireTask(board, taskId);

    const declines = task.declines.some((d) => d.agentId === agentId)
      ? task.declines
      : [...task.declines, { agentId, reason, at: new Date(now).toISOString() }];

    const withDeclines: Task = { ...task, declines, revision: task.revision + 1 };
    const stalled = isStalled(withDeclines);
    const next: Task = stalled ? { ...withDeclines, status: 'stalled' } : withDeclines;

    return {
      board: { ...board, tasks: board.tasks.map((t) => (t.id === taskId ? next : t)) },
      result: next,
    };
  });
}

export async function complete(
  boardPath: string,
  taskId: string,
  agentId: string,
  resultRef: string | null = null,
): Promise<Task> {
  return transact(boardPath, (board) => {
    const task = requireTask(board, taskId);
    const participant = task.participants.find((p) => p.agentId === agentId);
    if (!participant || participant.state !== 'active') {
      throw new TaskBoardError('CONFLICT', `agent ${agentId} 不是 ${taskId} 的活跃参与者`);
    }

    const participants = task.participants.map((p) =>
      p.agentId === agentId
        ? { ...p, state: 'done' as BoardParticipantState, resultRef, leaseUntil: null }
        : p,
    );

    // solo 有人 done 就算完成；coop/compete 要等满员或显式收口，这里交给调用方
    const doneCount = participants.filter((p) => p.state === 'done').length;
    const status: TaskStatus =
      task.mode === 'solo' || doneCount >= task.capacity ? 'completed' : task.status;

    const next: Task = { ...task, participants, status, revision: task.revision + 1 };
    return {
      board: { ...board, tasks: board.tasks.map((t) => (t.id === taskId ? next : t)) },
      result: next,
    };
  });
}

/**
 * 续期。**不改 revision**——否则每次心跳都会让别人读到的 revision 失效，
 * 把"改任务内容"和"我还活着"混成一件事（§4.4）。
 */
export async function renewLease(
  boardPath: string,
  taskId: string,
  agentId: string,
  leaseMs: number = 5 * 60_000,
  now: number = Date.now(),
): Promise<Task> {
  return transact(boardPath, (board) => {
    const task = requireTask(board, taskId);
    const participant = task.participants.find((p) => p.agentId === agentId);
    if (!participant || participant.state !== 'active') {
      throw new TaskBoardError('CONFLICT', `agent ${agentId} 不是 ${taskId} 的活跃参与者`);
    }
    const participants = task.participants.map((p) =>
      p.agentId === agentId ? { ...p, leaseUntil: new Date(now + leaseMs).toISOString() } : p,
    );
    // revision 不变
    const next: Task = { ...task, participants };
    return {
      board: { ...board, tasks: board.tasks.map((t) => (t.id === taskId ? next : t)) },
      result: next,
    };
  });
}

/** 主动放手。腾出名额，保留痕迹（为什么放手由调用方记日志）。 */
export async function release(
  boardPath: string,
  taskId: string,
  agentId: string,
): Promise<Task> {
  return transact(boardPath, (board) => {
    const task = requireTask(board, taskId);
    const participants = task.participants.map((p) =>
      p.agentId === agentId && p.state === 'active'
        ? { ...p, state: 'abandoned' as BoardParticipantState, leaseUntil: null }
        : p,
    );
    const stillActive = participants.some((p) => p.state === 'active');
    const next: Task = {
      ...task,
      participants,
      status: stillActive ? task.status : 'pending',
      revision: task.revision + 1,
    };
    return {
      board: { ...board, tasks: board.tasks.map((t) => (t.id === taskId ? next : t)) },
      result: next,
    };
  });
}
