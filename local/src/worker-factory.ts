/**
 * 给 CLI 用的 worker 工厂。
 *
 * **每个 agent 一份配置**：模型、窗口、persona、工作区授权都从
 * `agents/<agentId>/config.json` 读，不是全局常量。
 *
 * 依据：
 *   · codex 的 `ThreadPersistenceMetadata` 里 `cwd` / `model_provider` /
 *     `memory_mode` 都是 per-thread
 *   · 我的设计文档 §13.1 写了 `agents/<agentId>/` 是私有区
 */

import { resolveHome } from './paths.js';
import { AgentWorker, type WorkerPersona } from './worker.js';
import { ToolRegistry } from './tools.js';
import { readonlyTools } from './tools-fs.js';
import { taskboardTools } from './tools-taskboard.js';
import { workspaceWriteTools } from './tools-write.js';
import { resolveAgentWorkspaces, pickWorkspaceRoot, describeWorkspaces, type WorkspaceResolution } from './agent-workspace.js';
import { loadModelConfig } from './model.js';
import { loadAgentConfig, modelConfigOf, agentPaths } from './agent-state.js';
import { appendToMirror, collectSegments, lastSeqOf } from './agent-chat.js';
import { defer, settle, listConversationsFor, loadCursor } from './conversation.js';
import { boardPathOf } from './agent-taskboard.js';
import type { TurnDrivers } from './turn.js';

export interface BuildWorkerOptions {
  /** 工具步数上限；不给则用 16（实测 8 对并行读取偏小）。 */
  maxToolSteps?: number;
  agentId: string;
  /** 覆盖 root（测试用）；默认 resolveHome()。 */
  root?: string;
  /** 覆盖 persona（不读 config 时用）。 */
  persona?: WorkerPersona;
  /** 心跳间隔；不传则用 config 里的值。 */
  heartbeatMs?: number;
  /** 实时广播器：给了就走流式。 */
  broadcaster?: import('./broadcast.js').Broadcaster;
}

/**
 * 造一个真调模型的常驻 worker。
 *
 * 配置来源优先级：显式参数 > agent 自己的 config.json > 全局默认。
 * **模型与窗口是 per-agent 的**——不同 agent 可以用不同模型。
 */
export async function buildWorkerForCli(options: BuildWorkerOptions): Promise<AgentWorker> {
  const root = options.root ?? resolveHome();

  // 读这个 agent 自己的配置（不存在则用默认值）
  const agentConfig = await loadAgentConfig(root, options.agentId);

  // 解析工作区授权（别名 → 真实路径）。失败不阻断启动，只是不能读那个目录。
  const workspaces: WorkspaceResolution = await resolveAgentWorkspaces(root, agentConfig);
  const workspaceRoot = pickWorkspaceRoot(workspaces);

  /*
   * 工具表：只读三个 + 任务板；**写工具按 writeScope 条件挂载**。
   *
   * 〔为什么要条件挂载而不是一直挂 + 运行时判断〕
   * 文档 §7.2 说「`write_scope: none` 时**没有可写的操作，审批就没有触发点**」。
   * 把工具藏起来比"挂上去再拒绝"更清楚：模型看不到 apply_patch，
   * 就不会试图用它，也不会浪费一轮去撞 forbidden。
   *
   * 〔默认 writeScope 是 'none'〕所以行为与第 98 轮完全一致，
   * 只有显式把 config 改成 'workspace' 才会多出这个工具。
   */
  const tools = new ToolRegistry();
  const builtins = [
    ...readonlyTools(),
    ...taskboardTools(),
    ...(agentConfig.writeScope === 'workspace' ? workspaceWriteTools() : []),
  ];
  for (const tool of builtins) {
    tools.register(tool as unknown as Parameters<ToolRegistry['register']>[0]);
  }
  if (agentConfig.tools.length > 0) {
    tools.restrict(options.agentId, { allow: agentConfig.tools });
  }

  const persona: WorkerPersona = options.persona ?? {
    name: agentConfig.persona.name === 'agent' ? options.agentId : agentConfig.persona.name,
    description: agentConfig.persona.description,
    abilities: agentConfig.persona.abilities,
    boundaries: agentConfig.persona.boundaries,
  };

  const drivers = (conversationId: string): TurnDrivers => ({
    async appendMessages(segments, extra) {
      const seqs: number[] = [];
      let seq = await lastSeqOf(root, conversationId);
      const burst = segments.length > 1;
      // 轨迹只在**第一条**上留一份：一条 burst 是同一次发言的碎片，
      // 每条都带会把同一份轨迹存好几遍。
      const trace = extra?.trace;
      const reasoning = extra?.reasoning;
      // meta 只在第一条上写：一条 burst 是同一次发言的碎片，
      // 每条都带会把同一份轨迹和思考存好几遍。
      const meta =
        index0Meta(trace, reasoning);
      // 引用（协作 §5.4）：`replyToSeq` 只在**第一条**上写。
      // burst 是同一次发言的碎片，逻辑上整体在回同一条——
      // 每条都带会让前端画出 N 个引用块。
      const replyToSeq = extra?.replyToSeq;
      for (const [index, text] of segments.entries()) {
        seq += 1;
        await appendToMirror(root, conversationId, {
          seq,
          ts: new Date().toISOString(),
          actorId: options.agentId,
          kind: burst ? 'burst' : 'text',
          text,
          ...(index === 0 && replyToSeq !== undefined ? { replyToSeq } : {}),
          ...(index === 0 && meta !== undefined ? { meta } : {}),
        });
        seqs.push(seq);
      }
      return seqs;
    },
    async applyTaskOps() {
      // 任务板操作：CLI 形态暂不接（需要同时维护 board 路径与权限）。
      // 留着这个空实现，是因为 turn 的驱动接口要求它存在。
    },
    async applyCursorOps(ops) {
      // 游标是**每人私有**的事实，不是团队共享的板——所以这里直接落地。
      // 一条失败不影响另一条：逐条 apply，各自兜住异常后统一抛。
      const failures: string[] = [];
      for (const op of ops) {
        if (op.type !== 'defer' && op.type !== 'settle') continue;
        try {
          if (op.type === 'defer') {
            // 把这一轮的理由一起落进去——阶段 E4 判断"反复搁置"要靠它。
            // 〔为什么用 decision.reason〕它是模型自己写的一句人话，
            // 正是"为什么先不回"的直接回答。没有它，待办只能记次数、记不出模式。
            await defer(root, conversationId, options.agentId, op.seq, {
              ...(op.reason === undefined || op.reason === '' ? {} : { reason: op.reason }),
            });
          } else {
            await settle(root, conversationId, options.agentId, op.seq);
          }
        } catch (e) {
          failures.push(`${op.type}(${op.seq}): ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (failures.length > 0) throw new Error(failures.join('; '));
    },
  });

  const heartbeatMs = options.heartbeatMs ?? agentConfig.heartbeatMs;

  return new AgentWorker({
    agentId: options.agentId,
    // ★ PROACTIVE 的前提：知道自己参与了哪些会话。
    //
    // 〔为什么之前是 `[]`〕早期只需要"被唤醒才动"，不需要主动巡视。
    // 但心跳唤醒的 conversationId 是空串 → 装配返回空 → 醒了等于没醒。
    // 被动应答时代这个缺口不显眼，主动巡视时它是致命的。
    conversations: async () => {
      const res = await listConversationsFor(root, options.agentId);
      return res.map(({ conversationId, meta }) => ({
        conversationId,
        conv: {
          conversationId,
          memberIds: meta.participants.map((x) => x.actorId),
          agentIds: meta.participants.filter((x) => x.kind === 'agent').map((x) => x.actorId),
          isDirect: meta.participants.length === 2,
        },
      }));
    },
    collectSegments: (conversationId, wake, others) =>
      collectSegments(root, conversationId, wake, options.agentId, others ?? []),
    drivers,
    permissions: () => ({
      isConversationMember: true,
      // 任务板写入由 agent-taskboard 按板上真实 revision 覆写（见 worker.ts）
      canWriteTasks: true,
      reachableAgents: [],
    }),
    // 模型配置来自这个 agent 自己的 config，而不是全局常量。
    // 注意：apiKey 仍然全局（一份 key 供所有 agent 用），
    // 但 baseUrl / model / thinking / effort 是 per-agent 的。
    modelConfig: async () => {
      const global = await loadModelConfig();
      return modelConfigOf(agentConfig, global.apiKey);
    },
    persona,
    windowTokens: agentConfig.windowTokens,
    stateRoot: root,
    tools,
    ...(options.broadcaster === undefined ? {} : { broadcaster: options.broadcaster }),
    workspaceRoot,
    // 任务板：让它能真的接活 / 拒活
    /**
     * 工具步数上限（范式 §2.4 的硬约束）。
     *
     * 〔为什么从 8 提到 16〕第 66 轮实测：三条带原因的失败**全部**是
     * "工具步数用尽（8 步）"。看真实轨迹后发现原因：
     * 一轮里**并行读多个文件会一次用掉好几步**。
     *
     *   seq 279（打满 8 步）：grep×2 → grep+read → read×2 → grep+read → read×2 → grep+read
     *   seq 282（只用 4 步）：grep×2 → read×2 → read → 决定
     *
     * 所以不是"任务太大"，而是**并行读取把步数花得很密集**——
     * 8 步只够四五轮工具往返。
     *
     * 〔为什么不是无限〕上限是硬约束（防跑飞）。16 是"够用但有边界"，
     * 不是最优值——见 .loop/log/067 的遗留。
     */
    maxToolSteps: options.maxToolSteps ?? 16,
    boardPath: boardPathOf(root),
    ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
  });
}

/** 暴露工作区解析结果，供 CLI 诊断。 */
export { describeWorkspaces };

/** 暴露 agent 私有区路径，供 CLI 建目录/查看。 */
export function agentDirs(root: string, agentId: string) {
  return agentPaths(root, agentId);
}

/** 只有真的有内容时才建 meta 对象——空的 meta 落盘是噪音。 */
function index0Meta(
  trace: unknown,
  reasoning: string | undefined,
): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  if (trace !== undefined) meta['trace'] = trace;
  if (reasoning !== undefined && reasoning !== '') meta['reasoning'] = reasoning;
  return Object.keys(meta).length === 0 ? undefined : meta;
}
