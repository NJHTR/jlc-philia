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
import { validateLimits, type ResourceLimits } from './quota.js';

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
  /**
   * 写范围（`docs/agent-collaboration-design.md §7.2`）。
   *
   * `none`      —— 不能写（**默认**）
   * `workspace` —— 只能写工作区内（**上限，没有 `fs`**）
   *
   * 〔为什么默认 none〕文档 §7.2 的预设表里 `WRITE_ASK` 才是"默认"，
   * 但那是对**信任 agent** 的默认。对已有部署，把权限收紧比放宽安全 ——
   * 改成 workspace 要显式写进 config。
   */
  writeScope: 'none' | 'workspace';

  /*
   * ★ 第 35 步：资源配额。
   *
   * 〔为什么在 agent 配置而不是工作区配置〕
   * 命令白名单是**工作区**的（拥有者定"这个仓库允许跑什么"）；
   * 资源配额是**agent** 的（使用者定"我这个 agent 能用多少"）。
   * 两者方向相反：白名单是别人给我的边界，配额是我给自己的预算。
   *
   * 〔不给时〕不限制 —— 见 quota.ts 的 DEFAULT_LIMITS 理由。
   *
   * 〔为什么类型是"宽松的原始形状"而不是 ResourceLimits〕
   * config.json 是用户手写的，可能有拼写错/类型错。
   * 宽松类型 + 显式校验（validateLimits）比强类型更能在加载时发现错误 ——
   * 强类型只在编译期管用，而用户改的是 JSON 文件。
   */
  limits?: {
    maxProcesses?: number;
    maxProcessMemoryBytes?: number;
    maxJobMemoryBytes?: number;
    maxCpuTimeMs?: number;
    maxWallClockMs?: number;
  };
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
  writeScope: 'none',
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
    /*
     * 〔为什么用 `?? 'none'` 而不是 `?? DEFAULT_AGENT_CONFIG.writeScope`〕
     * 老配置文件里没有这个字段。默认必须收到最紧的 'none' ——
     * 否则升级后已有 agent 会**凭空获得写权限**。
     * 这是"新增安全字段默认取最严值"的原则。
     */
    writeScope: parsed.writeScope === 'workspace' ? 'workspace' : 'none',
    /*
     * ★ 第 35 步：配额。
     *
     * 〔为什么在这里校验而不是等到用的时候〕
     * 配置错误应该在**加载时**暴露。
     * 等到跑命令才发现"配额非法"，那时已经晚了 ——
     * 而且错误信息会出现在一个奇怪的上下文里。
     *
     * 〔为什么解析失败时丢弃而不是抛错〕
     * 抛错会让 agent 完全起不来。配额是**附加保护**，
     * 配置写错不该让整个 agent 不可用。
     * 但要**如实报到 stderr** —— 静默丢弃等于让人以为有保护。
     */
    ...parseLimits(parsed.limits),
  };
}

/**
 * 解析并校验 `limits` 字段。
 *
 * 〔为什么返回 `{}` 而不是抛错〕
 * 配额是附加保护。配置写错不该让 agent 起不来 ——
 * 但要**如实报到 stderr**，否则用户以为配额生效了。
 *
 * 〔为什么逐个字段判类型而不是整体 cast〕
 * JSON 是用户手写的。`"maxProcesses": "4"`（字符串）若被 cast，
 * 后面会一路传到 policy.json 变成非法值。
 * 逐个判类型能在源头拦下。
 */
function parseLimits(raw: unknown): { limits?: ResourceLimits } {
  if (raw === undefined) return {};
  /*
   * 〔为什么单独判数组〕
   * `typeof [] === "object"` —— 不特判的话数组会被当成对象。
   * 目前它碰巧返回空（数组没有 maxProcesses 属性），
   * 但那是**巧合不是设计**。显式拦住并报警更诚实。
   */
  if (Array.isArray(raw)) {
    process.stderr.write('jlc: agent 配置的 limits 是数组（应为对象），已忽略\n');
    return {};
  }
  if (typeof raw !== 'object' || raw === null) {
    process.stderr.write('jlc: agent 配置的 limits 不是对象，已忽略\n');
    return {};
  }

  const r = raw as Record<string, unknown>;
  const out: ResourceLimits = {};

  type NumKey =
    | 'maxProcesses'
    | 'maxProcessMemoryBytes'
    | 'maxJobMemoryBytes'
    | 'maxCpuTimeMs'
    | 'maxWallClockMs';
  const num = (key: NumKey): void => {
    const v = r[key];
    if (v === undefined) return;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      process.stderr.write(
        `jlc: agent 配置的 limits.${key} 不是有限数字（实际 ${JSON.stringify(v)}），已忽略\n`,
      );
      return;
    }
    out[key] = v;
  };

  num('maxProcesses');
  num('maxProcessMemoryBytes');
  num('maxJobMemoryBytes');
  num('maxCpuTimeMs');
  num('maxWallClockMs');

  /*
   * 〔为什么在这里调 validateLimits〕
   * 与 toRustPolicy 的校验重复 —— **故意的**。
   * 这里拦"配置写错"，那里拦"程序拼错"。
   * 两层都过才说明值是真的合理。
   */
  const bad = validateLimits(out);
  if (bad !== null) {
    process.stderr.write(`jlc: agent 配置的 limits 非法（${bad}），整组已忽略\n`);
    return {};
  }

  return Object.keys(out).length > 0 ? { limits: out } : {};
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
  /**
   * 决策失败时的原始错误。
   *
   * 〔为什么必须有〕第 65 轮实测发现 50% 的唤醒是 DECISION_FAILED，
   * 但痕迹里只有这个字符串、没有任何原因——**失败被静默吞掉了**。
   * 一个"失败但不说为什么"的系统无法诊断。
   *
   * 〔为什么可选〕旧记录没有这个字段；加上可选就不必迁移历史数据。
   */
  error?: string;
  /**
   * 这一轮的工具调用摘要（失败时也要有）。
   *
   * 〔为什么需要〕第 67 轮发现：失败轮的 `trace` 是空的——因为轨迹只随
   * **消息**落盘，而失败时不产生消息。于是"为什么用尽 8 步"只能靠
   * 相邻成功轮去推断，**没有直接证据**。
   *
   * 〔为什么是摘要不是完整轨迹〕痕迹按行存 ndjson，每条都要小。
   * 摘要只保留"工具名 + 是否成功 + 参数前若干字符"，足够回答
   * "它在循环什么"。
   *
   * 〔为什么可选〕成功轮不需要它（轨迹已在消息里）；旧记录也没有。
   */
  toolTrail?: Array<{ name: string; ok: boolean; code?: string; args?: string }>;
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

/**
 * 首次活动时间：唤醒记录里最早的一条。
 *
 * 〔为什么从唤醒记录推而不是单独存一个字段〕
 * 唤醒记录本来就是"我什么时候干过事"的完整日志，再存一个 firstSeen
 * 就多了一份可能不一致的真相。而记录本身 append-only，最早那条不会变。
 *
 * 〔为什么读第一行而不是全量扫〕记录是 append-only 且按时间追加，
 * 第一行就是最早的。全量扫描在记录变长后是浪费。
 */
export async function firstActivityAt(
  root: string,
  agentId: string,
): Promise<string | null> {
  const p = agentPaths(root, agentId);
  const text = await readTextFile(p.wakes);
  if (text === null) return null;
  // 只取第一行——append-only 保证它是最早的记录
  const firstLine = text.split('\n').find((l) => l.trim() !== '');
  if (firstLine === undefined) return null;
  try {
    const parsed = JSON.parse(firstLine) as { at?: unknown };
    return typeof parsed.at === 'string' ? parsed.at : null;
  } catch {
    return null;
  }
}

/**
 * 资历公式要的 `activeDays`：首次活动到今天的天数（自然日）。
 *
 * 〔为什么用自然日而不是 24 小时倍数〕记忆 §1.5 写的是"自然日数"。
 * 人类说"来了三天"指的是跨了三个日期，不是满 72 小时。
 *
 * 〔为什么没有记录时返回 0〕没有活动就等于没有资历——
 * 不能因为"文件不存在"就给一个新员工一点资历。
 */
export async function activeDaysOf(
  root: string,
  agentId: string,
  now: number = Date.now(),
): Promise<number> {
  const first = await firstActivityAt(root, agentId);
  if (first === null) return 0;
  const started = Date.parse(first);
  if (Number.isNaN(started)) return 0;

  /**
   * 按"日历天"差算，而不是 (now - started) / 86400000。
   * 后者会把"昨天 23:00 到今天 01:00"算成 0 天——但人会说那跨了两天。
   *
   * 〔为什么用 UTC 日期而不是本地日期〕两个理由：
   *   ① 时间戳本身是 UTC 的，用本地日期会让同一份数据在不同时区算出不同结果
   *   ② 测试与审计都希望"同样的输入得到同样的输出"
   * 代价是"本地跨天"那一刻不算——但那本来就是个模糊边界，
   * 用 UTC 至少是**确定**的。
   */
  const a = new Date(started);
  const b = new Date(now);
  const dayA = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
  const dayB = Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate());
  return Math.max(0, Math.round((dayB - dayA) / 86_400_000));
}
