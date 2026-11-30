/**
 * 把 agent 的工具与工作区授权接起来。
 *
 * **文档依据：**
 *
 *   体系 §6.1「别名不是路径」：workspace 是别名（`jl`），解析成本地真实路径。
 *     "真实路径往往又深又乱，而协作需要一个语义化的、可管理的名字。"
 *
 *   体系 §7.1「权限不是 Agent 的属性」：权限是 `(Agent, 工作区, 授予者)` 三元组。
 *     → 所以授权放在 **agent 自己的 config**（`config.workspaces`），
 *       而不是全局配置——同一个 agent 在不同工作区可以有不同的权限。
 *
 *   体系 §6.2「配置分层」：路径是本地事实，不进 git。
 *     → `config.workspaces` 存**别名**，不存绝对路径。
 *
 *   范式 §2.2「权限范围：工具是权限的执行点，不是提示词」
 *     → 解析出的路径直接作为 `workspaceRoot` 交给工具层，
 *       由 `resolveInWorkspace` 做进程内校验。
 *
 * **跨进程/OS 级边界还没做**（沙箱 S1）。当前只能防"工具被误用"，
 * 挡不住 agent 通过 `run_command` 绕过——而 `run_command` 还没有实现。
 */

import { resolveWorkspace } from './workspace.js';
import type { AgentConfig } from './agent-state.js';

export interface ResolvedWorkspace {
  /** 授权时写的别名。 */
  alias: string;
  /** canonical 后的绝对路径。 */
  path: string;
  /**
   * ★ 第 30 步：注册表里的完整记录。
   *
   * 〔为什么带整个 entry 而不是只带命令规则〕
   * 将来还会有别的策略字段（网络、denyWrite）。
   * 只挑一个字段会让"加字段"必须改这里 —— 而漏改是静默的。
   */
  entry: import('./workspace.js').WorkspaceEntry;
}

export interface WorkspaceResolution {
  /** 成功解析的工作区。 */
  resolved: ResolvedWorkspace[];
  /** 配置里写了但解析不了的别名，以及原因。 */
  failed: Array<{ alias: string; reason: string }>;
}

/**
 * 把 agent 配置里的工作区别名解析成真实路径。
 *
 * **不抛错**：一个别名失效不该让 agent 整个启动失败——
 * 它应该能继续干活（只是不能读那个目录），并且这个失效要能被看到。
 */
export async function resolveAgentWorkspaces(
  root: string,
  config: AgentConfig,
): Promise<WorkspaceResolution> {
  const resolved: ResolvedWorkspace[] = [];
  const failed: Array<{ alias: string; reason: string }> = [];

  for (const alias of config.workspaces) {
    try {
      const entry = await resolveWorkspace(root, alias);
      resolved.push({ alias, path: entry.path, entry });
    } catch (e) {
      failed.push({ alias, reason: e instanceof Error ? e.message : String(e) });
    }
  }

  return { resolved, failed };
}

/**
 * 选一个工具该用哪个工作区。
 *
 * **当前策略：取第一个可解析的工作区。**
 *
 * 为什么不做"按路径自动选"：那会让工具的行为依赖路径内容，
 * 变成一个隐式的路由表——而路由表必然过时（运行时 §1 第 2 条的同一个道理）。
 *
 * **多工作区支持留给后续**：那时应该让模型显式指定 `workspace` 参数，
 * 而不是运行时猜。
 */
export function pickWorkspaceRoot(resolution: WorkspaceResolution): string | null {
  return resolution.resolved[0]?.path ?? null;
}

/** 诊断用：把解析结果渲染成一行，进 trace。 */
export function describeWorkspaces(resolution: WorkspaceResolution): string {
  if (resolution.resolved.length === 0 && resolution.failed.length === 0) {
    return '未授权任何工作区（只能读会话消息）';
  }
  const ok = resolution.resolved.map((w) => `${w.alias} → ${w.path}`);
  const bad = resolution.failed.map((f) => `${f.alias}（${f.reason}）`);
  return [ok.length > 0 ? `可用：${ok.join(', ')}` : '', bad.length > 0 ? `失效：${bad.join(', ')}` : '']
    .filter((s) => s !== '')
    .join('；');
}
