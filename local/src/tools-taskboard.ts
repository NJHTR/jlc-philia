/**
 * 任务板工具：把 `claim` / `decline` / `complete` / `list_tasks` 做成**工具**。
 *
 * **为什么从动作改成工具？**
 *
 * 实测发现：agent 会主动调 `list` / `grep`（工具），却不肯输出 `claim` 动作。
 * 同一轮里它把活干完了，任务板上却仍是 `pending`。
 *
 * 范式 §7 反模式 #4 / #5 明确反对用提示词拧行为（"模型可以无视，且会忘记"、
 * "后端正则改判就是第二个决策者"）。所以我改了两轮装配文本后停手，换形态。
 *
 * **假说**：模型被训练成"要去调工具"，而动作只是输出格式的一部分。
 * 工具自带 `description` 说明什么时候该用，模型更容易主动选择。
 *
 * **保留动作的理由**：`turn.ts` 的动作闭集仍然保留 `claim`/`decline`，
 * 它们没有害处，且给"某些实现只走动作"留了路。**两条路都能到同一个板上状态。**
 *
 * 工具与动作的区别（这是这次改动唯一实质差异）：
 *   · 工具 → 模型主动调，结果立刻回到模型眼里（它能看见成功/失败）
 *   · 动作 → 模型输出后，校验 + 落盘在 turn 结束才发生，模型看不到结果
 *
 * 后者其实是缺点的：agent 认领失败（FULL/CONFLICT）时不知道自己失败了。
 * 改成工具后它能立刻纠正。**这是比"更容易触发"更重要的收益。**
 */

import { readBoard, claim, decline, complete, release, TaskBoardError } from './taskboard.js';
import { aggregateTask, type TaskAggregate } from './agent-taskboard.js';
import { ToolError, type ToolDefinition } from './tools.js';

// ── list_tasks：读 ──────────────────────────────────

export interface ListTasksArgs {
  /** 只看这些状态；省略则给所有未完成的。 */
  onlyMine?: boolean;
}

export interface ListTasksOutput {
  tasks: Array<{
    taskId: string;
    subject: string;
    mode: 'solo' | 'coop' | 'compete';
    revision: number;
    remaining: number;
    accepted: string[];
    declined: Array<{ agentId: string; reason: string }>;
    state: string;
  }>;
}

export function listTasksTool(): ToolDefinition<ListTasksArgs, ListTasksOutput> {
  return {
    name: 'list_tasks',
    description:
      '看任务板上有哪些活。返回任务 id、标题、模式（单接/协作/竞争）、剩几个空位、已经谁接了、谁拒绝了以及原因。接活前先看这个。',
    parameters: {
      type: 'object',
      properties: {
        onlyMine: { type: 'boolean', description: '只看我已在做的任务' },
      },
      required: [],
    },
    output: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              taskId: { type: 'string' },
              subject: { type: 'string' },
              mode: { type: 'string', enum: ['solo', 'coop', 'compete'] },
              revision: { type: 'integer' },
              remaining: { type: 'integer' },
              accepted: { type: 'array', items: { type: 'string' } },
              declined: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    agentId: { type: 'string' },
                    reason: { type: 'string' },
                  },
                  required: ['agentId', 'reason'],
                },
              },
              state: { type: 'string' },
            },
            required: ['taskId', 'subject', 'mode', 'revision', 'remaining', 'accepted', 'declined', 'state'],
          },
        },
      },
      required: ['tasks'],
    },
    permission: { workspace: 'none', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 5_000,
    failureCodes: ['forbidden', 'not_found', 'transient'],
    kind: 'read',
    isConcurrencySafe: () => true,
    async execute(args, ctx) {
      const boardPath = requireBoard(ctx);
      let tasks: TaskAggregate[];
      try {
        const board = await readBoard(boardPath);
        tasks = board.tasks.filter((t) => t.status !== 'deleted').map(aggregateTask);
      } catch (error) {
        throw new ToolError('not_found', `读不到任务板：${messageOf(error)}`);
      }

      const filtered =
        args.onlyMine === true
          ? tasks.filter((t) => t.accepted.includes(ctx.agentId))
          : tasks.filter((t) => t.state !== 'completed');

      return {
        tasks: filtered.map((t) => ({
          taskId: t.taskId,
          subject: t.subject,
          mode: t.mode,
          revision: t.revision,
          remaining: t.remaining,
          accepted: t.accepted,
          declined: t.declined,
          state: t.state,
        })),
      };
    },
  };
}

// ── claim_task：写（副作用 reversible） ──────────────

export interface ClaimTaskArgs {
  taskId: string;
  /** 板上当前的 revision。必须给——用于 CAS。 */
  expectedRevision: number;
  /** coop 时声明自己要哪一片。 */
  share?: string;
}

export interface ClaimTaskOutput {
  ok: boolean;
  taskId: string;
  /** 成功后的新 revision。 */
  revision: number;
  state: string;
}

export function claimTaskTool(): ToolDefinition<ClaimTaskArgs, ClaimTaskOutput> {
  return {
    name: 'claim_task',
    description:
      '认领一个任务，让所有人知道这个活你在做。必须带 expectedRevision（list_tasks 返回的那个）。' +
      '如果被别人先认领或任务变了，会被拒绝，这时应该重新 list_tasks 再决定。' +
      '不打算做就别认领——硬接比不接更糟。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        expectedRevision: { type: 'integer', description: 'list_tasks 给出的 revision' },
        share: { type: 'string', description: '协作模式下你要做哪一片' },
      },
      required: ['taskId', 'expectedRevision'],
    },
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        taskId: { type: 'string' },
        revision: { type: 'integer' },
        state: { type: 'string' },
      },
      required: ['ok', 'taskId', 'revision', 'state'],
    },
    permission: { workspace: 'none', requireApproval: false },
    idempotent: false,
    // 认领可撤销（release 就能退），所以是 reversible 而不是 irreversible
    sideEffect: 'reversible',
    timeoutMs: 5_000,
    failureCodes: ['not_found', 'forbidden', 'invalid', 'transient'],
    kind: 'edit',
    isConcurrencySafe: () => false,
    async execute(args, ctx) {
      const boardPath = requireBoard(ctx);
      try {
        const task = await claim(boardPath, args.taskId, ctx.agentId, {
          expectedRevision: args.expectedRevision,
          ...(args.share === undefined ? {} : { share: args.share }),
        });
        const agg = aggregateTask(task);
        return { ok: true, taskId: args.taskId, revision: task.revision, state: agg.state };
      } catch (error) {
        // 失败也要结构化成**模型能读懂并纠正**的错误。
        // 这正是工具形态比动作形态好的地方：结果立刻回到模型眼里。
        throw mapBoardError(error);
      }
    },
  };
}

// ── decline_task：写（副作用 none，只是留痕） ────────

export interface DeclineTaskArgs {
  taskId: string;
  reason: string;
}

export interface DeclineTaskOutput {
  ok: boolean;
  taskId: string;
  /** 全部候选人都拒绝了吗——是的话这个活已经没人接了。 */
  stalled: boolean;
}

export function declineTaskTool(): ToolDefinition<DeclineTaskArgs, DeclineTaskOutput> {
  return {
    name: 'decline_task',
    description:
      '明确表示这个任务你不接，并给出具体原因（比如"缺关键信息"、"这不是我的领域"、"需要人签字"）。' +
      '不接是正常判断，不是失败——硬接做坏之后要返工，而且人以为你接了。' +
      '原因会被聚合：如果所有人都因为同一个理由拒绝，说明派活的人没写清楚。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        reason: {
          type: 'string',
          description: '具体原因。必须说明为什么你不适合接，而不是"不想做"',
        },
      },
      required: ['taskId', 'reason'],
    },
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        taskId: { type: 'string' },
        stalled: { type: 'boolean' },
      },
      required: ['ok', 'taskId', 'stalled'],
    },
    permission: { workspace: 'none', requireApproval: false },
    idempotent: true,
    sideEffect: 'none',
    timeoutMs: 5_000,
    failureCodes: ['not_found', 'forbidden', 'invalid', 'transient'],
    kind: 'other',
    isConcurrencySafe: () => false,
    async execute(args, ctx) {
      if (args.reason.trim() === '') {
        throw new ToolError('invalid', 'decline 必须给出具体原因，不能留空');
      }
      const boardPath = requireBoard(ctx);
      try {
        const task = await decline(boardPath, args.taskId, ctx.agentId, args.reason);
        const agg = aggregateTask(task);
        return { ok: true, taskId: args.taskId, stalled: agg.state === 'stalled' };
      } catch (error) {
        throw mapBoardError(error);
      }
    },
  };
}

// ── complete_task：写 ───────────────────────────────

export interface CompleteTaskArgs {
  taskId: string;
  /** 产出在哪——提交号、文件路径、或者一句话说明。 */
  resultRef: string;
}

export interface CompleteTaskOutput {
  ok: boolean;
  taskId: string;
  state: string;
}

export function completeTaskTool(): ToolDefinition<CompleteTaskArgs, CompleteTaskOutput> {
  return {
    name: 'complete_task',
    description:
      '把一个你已认领的任务标记为完成，并给出产出在哪（提交号、文件路径或一句话说明）。' +
      '验收者会按任务的验收标准检查，所以 resultRef 要能让人复查。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id' },
        resultRef: { type: 'string', description: '产出位置：提交号、路径或说明' },
      },
      required: ['taskId', 'resultRef'],
    },
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        taskId: { type: 'string' },
        state: { type: 'string' },
      },
      required: ['ok', 'taskId', 'state'],
    },
    permission: { workspace: 'none', requireApproval: false },
    idempotent: false,
    sideEffect: 'reversible',
    timeoutMs: 5_000,
    failureCodes: ['not_found', 'forbidden', 'invalid', 'transient'],
    kind: 'edit',
    isConcurrencySafe: () => false,
    async execute(args, ctx) {
      const boardPath = requireBoard(ctx);
      try {
        const task = await complete(boardPath, args.taskId, ctx.agentId, args.resultRef);
        return { ok: true, taskId: args.taskId, state: aggregateTask(task).state };
      } catch (error) {
        throw mapBoardError(error);
      }
    },
  };
}

// ── release_task：写（撤销认领） ────────────────────

export interface ReleaseTaskArgs {
  taskId: string;
}

export interface ReleaseTaskOutput {
  ok: boolean;
  taskId: string;
  state: string;
}

export function releaseTaskTool(): ToolDefinition<ReleaseTaskArgs, ReleaseTaskOutput> {
  return {
    name: 'release_task',
    description:
      '放弃一个你已经认领但做不完的任务，把空位让出来。' +
      '这比"接了就不管"好——别人能看到这个活又空出来了。',
    parameters: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '任务 id' },
      },
      required: ['taskId'],
    },
    output: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        taskId: { type: 'string' },
        state: { type: 'string' },
      },
      required: ['ok', 'taskId', 'state'],
    },
    permission: { workspace: 'none', requireApproval: false },
    idempotent: true,
    sideEffect: 'reversible',
    timeoutMs: 5_000,
    failureCodes: ['not_found', 'forbidden', 'invalid', 'transient'],
    kind: 'edit',
    isConcurrencySafe: () => false,
    async execute(args, ctx) {
      const boardPath = requireBoard(ctx);
      try {
        const task = await release(boardPath, args.taskId, ctx.agentId);
        return { ok: true, taskId: args.taskId, state: aggregateTask(task).state };
      } catch (error) {
        throw mapBoardError(error);
      }
    },
  };
}

/** 五个任务板工具一起注册。 */
export function taskboardTools(): ToolDefinition<any, any>[] {
  return [
    listTasksTool() as ToolDefinition<any, any>,
    claimTaskTool() as ToolDefinition<any, any>,
    declineTaskTool() as ToolDefinition<any, any>,
    completeTaskTool() as ToolDefinition<any, any>,
    releaseTaskTool() as ToolDefinition<any, any>,
  ];
}

// ── 辅助 ────────────────────────────────────────────

function requireBoard(ctx: { boardPath?: string | null }): string {
  const path = ctx.boardPath;
  if (path === undefined || path === null || path === '') {
    throw new ToolError('forbidden', '这个 agent 没有任务板权限');
  }
  return path;
}

/**
 * 把任务板错误变成**模型能读懂并纠正**的 ToolError。
 *
 * 这是工具形态的主要收益：错误立刻回到模型眼里，它下一步能自己改。
 * 动作形态下，认领失败只是 turn 结束后的一条记录，模型永远不知道自己失败了。
 */
function mapBoardError(error: unknown): ToolError {
  if (error instanceof TaskBoardError) {
    const detail =
      error.reason === 'CONFLICT'
        ? '任务在你看到之后被改过（revision 变了）。先 list_tasks 拿最新的 revision，再决定要不要接。'
        : error.reason === 'FULL'
          ? '这个任务的空位已经满了。看看别的任务，或者等有人 release。'
          : error.reason === 'NOT_FOUND'
            ? '没有这个任务。用 list_tasks 看正确的 id。'
            : error.reason === 'BLOCKED'
              ? '这个任务被其它未完成的任务挡住了。先做掉前置任务。'
              : error.reason === 'DELETED'
                ? '这个任务已被删除。'
                : error.message;
    return new ToolError('invalid', `${detail}（${error.message}）`);
  }
  const message = messageOf(error);
  if (/参与/.test(message)) {
    return new ToolError('forbidden', `你不是这个任务的参与者：${message}`);
  }
  return new ToolError('transient', message);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
