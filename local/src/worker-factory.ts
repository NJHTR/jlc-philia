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
import { loadModelConfig } from './model.js';
import { loadAgentConfig, modelConfigOf, agentPaths } from './agent-state.js';
import { appendToMirror, collectSegments, lastSeqOf } from './agent-chat.js';
import type { TurnDrivers } from './turn.js';

export interface BuildWorkerOptions {
  agentId: string;
  /** 覆盖 root（测试用）；默认 resolveHome()。 */
  root?: string;
  /** 覆盖 persona（不读 config 时用）。 */
  persona?: WorkerPersona;
  /** 心跳间隔；不传则用 config 里的值。 */
  heartbeatMs?: number;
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

  const persona: WorkerPersona = options.persona ?? {
    name: agentConfig.persona.name === 'agent' ? options.agentId : agentConfig.persona.name,
    description: agentConfig.persona.description,
    abilities: agentConfig.persona.abilities,
    boundaries: agentConfig.persona.boundaries,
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

  const heartbeatMs = options.heartbeatMs ?? agentConfig.heartbeatMs;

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
    ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
  });
}

/** 暴露 agent 私有区路径，供 CLI 建目录/查看。 */
export function agentDirs(root: string, agentId: string) {
  return agentPaths(root, agentId);
}
