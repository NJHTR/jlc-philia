/**
 * 每个 Agent 的私有状态。
 *
 * **为什么必须每个 agent 一份**（体系 §13.1）：
 *   Agent 的"个体性"来自身份、连续性、自主性、可观察。
 *   其中「连续性」= 它自己的记忆与轨迹，**不能和别人共享**——
 *   共享的记忆等于没有身份，所有人都"记得"同样的事。
 *
 * 参考项目的做法：
 *   · codex 的 `ThreadPersistenceMetadata` 里 `cwd` / `model_provider` / `memory_mode`
 *     都是 **per-thread**，不是全局配置
 *   · easyCode 的 `worktree` 给每个会话一份独立 checkout
 *   · 我的设计文档 §13.1 也写了 `agents/<agentId>/` 是私有区
 *     —— **但实现里一直没建这个目录**
 *
 * 目录结构：
 *
 *   ~/.jlc/agents/<agentId>/
 *   ├─ config.json          这个 agent 的模型、窗口、persona
 *   ├─ wakes.ndjson         唤醒痕迹（含沉默），append-only
 *   ├─ workspace/           工位：草稿、TODO、笔记
 *   └─ memory/              记忆（索引 + 详情），留给记忆那轮
 */

import { join } from 'node:path';
import { assertSafeId } from './paths.js';
import { ensureDir, readTextFile, writeFileAtomic } from './fsx.js';
import type { ModelConfig } from './model.js';

/** 一个 agent 的人格与能力边界。Per-agent，不是全局。 */
export interface AgentPersona {
  name: string;
  description: string;
  abilities: string[];
  boundaries: string[];
}

/** 每个 agent 一份配置。 */
export interface AgentConfig {
  agentId: string;
  /** 这个 agent 用哪个模型、哪个窗口——codex 也是 per-thread 的。 */
  model: {
    baseUrl: string;
    model: string;
    thinking: boolean;
    reasoningEffort: 'low' | 'medium' | 'high';
  };
  windowTokens: number;
  persona: AgentPersona;
  /** 心跳间隔；0 关闭。 */
  heartbeatMs: number;
  /** 这个 agent 能用的工具名。空表示只能说话。 */
  tools: string[];
  /** 它被授权的工作区别名（不是路径）。空表示不能读文件。 */
  workspaces: string[];
}

export const DEFAULT_AGENT_CONFIG: Omit<AgentConfig, 'agentId'> = {
  model: {
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    thinking: true,
    reasoningEffort: 'high',
  },
  windowTokens: 32_000,
  persona: {
    name: 'agent',
    description: '一个本地 agent，和其他参与者一起在一个协作会话里工作。',
    abilities: ['读会话里的消息', '说话'],
    boundaries: ['上下文里没有的信息不要编造', '不确定时可以先问一句再动手'],
  },
  heartbeatMs: 0,
  tools: [],
  workspaces: [],
};

/** agent 私有区的路径。 */
export function agentPaths(root: string, agentId: string): {
  dir: string;
  config: string;
  wakes: string;
  workspace: string;
  memory: string;
} {
  assertSafeId(agentId, 'agentId');
  const dir = join(root, 'agents', agentId);
  return {
    dir,
    config: join(dir, 'config.json'),
    wakes: join(dir, 'wakes.ndjson'),
    workspace: join(dir, 'workspace'),
    memory: join(dir, 'memory'),
  };
}

/**
 * 读一个 agent 的配置；不存在则返回默认值（不落盘）。
 *
 * 为什么不自动写盘：**读不该有副作用**。
 * 要创建用 `ensureAgentConfig`，那是显式的。
 */
export async function loadAgentConfig(root: string, agentId: string): Promise<AgentConfig> {
  const p = agentPaths(root, agentId);
  const text = await readTextFile(p.config);
  if (text === null) {
    return { agentId, ...structuredClone(DEFAULT_AGENT_CONFIG) };
  }
  const parsed = JSON.parse(text) as Partial<AgentConfig>;
  // 浅合并到默认值：新增字段时老配置不会因为缺字段而崩
  return {
    agentId,
    model: { ...DEFAULT_AGENT_CONFIG.model, ...parsed.model },
    windowTokens: parsed.windowTokens ?? DEFAULT_AGENT_CONFIG.windowTokens,
    persona: { ...DEFAULT_AGENT_CONFIG.persona, ...parsed.persona },
    heartbeatMs: parsed.heartbeatMs ?? DEFAULT_AGENT_CONFIG.heartbeatMs,
    tools: parsed.tools ?? [],
    workspaces: parsed.workspaces ?? [],
  };
}

/** 显式创建（或覆盖）配置与目录骨架。 */
export async function ensureAgentConfig(
  root: string,
  agentId: string,
  overrides: Partial<Omit<AgentConfig, 'agentId'>> = {},
): Promise<AgentConfig> {
  const p = agentPaths(root, agentId);
  await ensureDir(p.dir);
  await ensureDir(p.workspace);
  await ensureDir(p.memory);

  const config: AgentConfig = {
    agentId,
    ...structuredClone(DEFAULT_AGENT_CONFIG),
    ...overrides,
    model: { ...DEFAULT_AGENT_CONFIG.model, ...overrides.model },
    persona: { ...DEFAULT_AGENT_CONFIG.persona, ...overrides.persona },
  };
  await writeFileAtomic(p.config, `${JSON.stringify(config, null, 2)}\n`);
  return config;
}

/** 把 agent 配置里的模型部分转成 `ModelConfig`（apiKey 由调用方补）。 */
export function modelConfigOf(agent: AgentConfig, apiKey: string): ModelConfig {
  return {
    baseUrl: agent.model.baseUrl,
    apiKey,
    model: agent.model.model,
    thinking: agent.model.thinking,
    reasoningEffort: agent.model.reasoningEffort,
    timeoutMs: 60_000,
    maxRetries: 2,
  };
}

// ── 唤醒痕迹落盘 ────────────────────────────────────

export interface WakeTraceLine {
  at: string;
  agentId: string;
  conversationId: string;
  source: string;
  seq: number | null;
  reason: string;
  decision: string;
  skippedReason?: string;
}

/**
 * 追加一条唤醒痕迹到 `agents/<id>/wakes.ndjson`。
 *
 * **为什么必须落盘**：运行时的 WakeLog 是纯内存的，重启就丢。
 * 而"它为什么没回我"这个问题，往往是在重启之后才被问的。
 */
export async function appendWakeTrace(
  root: string,
  agentId: string,
  line: WakeTraceLine,
): Promise<void> {
  const p = agentPaths(root, agentId);
  await ensureDir(p.dir);
  const existing = (await readTextFile(p.wakes)) ?? '';
  await writeFileAtomic(p.wakes, `${existing}${JSON.stringify(line)}\n`);
}

/** 读最近 N 条唤醒痕迹（从尾部）。 */
export async function readWakeTraces(
  root: string,
  agentId: string,
  limit = 50,
): Promise<WakeTraceLine[]> {
  const p = agentPaths(root, agentId);
  const text = await readTextFile(p.wakes);
  if (text === null) return [];
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const recent = lines.slice(-limit);
  const out: WakeTraceLine[] = [];
  for (const line of recent) {
    try {
      out.push(JSON.parse(line) as WakeTraceLine);
    } catch {
      // 坏行跳过——痕迹不是真相源，不值得为它整体失败
    }
  }
  return out;
}
