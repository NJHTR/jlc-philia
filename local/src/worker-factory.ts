/**
 * 给 CLI 用的 worker 工厂。
 *
 * 把"读消息 → 装配 → 调模型 → 写消息"这套依赖装配起来，
 * 让 `jlc serve --agent a-1` 能直接跑。
 *
 * 与 `agent-chat.ts` 的区别：那个跑一轮就退出（演示用），
 * 这里造一个常驻 worker（产品形态，对应运行时 §6.2）。
 */

import { resolveHome } from './paths.js';
import { AgentWorker, type WorkerPersona } from './worker.js';
import { loadModelConfig } from './model.js';
import { appendToMirror, collectSegments, lastSeqOf } from './agent-chat.js';
import type { TurnDrivers } from './turn.js';

export interface BuildWorkerOptions {
  agentId: string;
  /** 覆盖 root（测试用）；默认 resolveHome()。 */
  root?: string;
  /** 覆盖 persona。 */
  persona?: WorkerPersona;
  /** 心跳间隔；0 关闭。 */
  heartbeatMs?: number;
}

/**
 * 造一个真调模型的常驻 worker。
 *
 * 依赖都指向真实文件系统与真实模型——没有桩。
 */
export function buildWorkerForCli(options: BuildWorkerOptions): AgentWorker {
  const root = options.root ?? resolveHome();

  const persona: WorkerPersona = options.persona ?? {
    name: options.agentId,
    description: '一个本地 agent，和其他参与者一起在一个协作会话里工作。',
    abilities: ['读会话里的消息', '说话', '在需要时反问澄清'],
    boundaries: [
      '不能替别人做决定',
      '上下文里没有的信息不要编造',
      '不确定时可以先问一句再动手',
    ],
  };

  const drivers = (conversationId: string): TurnDrivers => ({
    async appendMessages(segments) {
      const seqs: number[] = [];
      let seq = await lastSeqOf(root, conversationId);
      const burst = segments.length > 1;
      for (const text of segments) {
        seq += 1;
        await appendToMirror(root, conversationId, {
          seq,
          ts: new Date().toISOString(),
          actorId: options.agentId,
          kind: burst ? 'burst' : 'text',
          text,
        });
        seqs.push(seq);
      }
      return seqs;
    },
    async applyTaskOps() {
      // 任务板操作：CLI 形态暂不接（需要同时维护 board 路径与权限）。
      // 留着这个空实现，是因为 turn 的驱动接口要求它存在。
    },
  });

  return new AgentWorker({
    agentId: options.agentId,
    conversations: async () => [],
    collectSegments: (conversationId, wake) =>
      collectSegments(root, conversationId, wake, options.agentId),
    drivers,
    permissions: () => ({
      isConversationMember: true,
      // 只说话，不动任务板——先让人看到"它会回应"，再谈它去抢任务
      canWriteTasks: false,
      reachableAgents: [],
    }),
    modelConfig: () => loadModelConfig(),
    persona,
    windowTokens: 32_000,
    ...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
  });
}
