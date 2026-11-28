/**
 * 记忆 API。
 *
 * 〔为什么放在 api/ 而不是直接在组件里 fetch〕因为错误处理与 token 读取
 * 的规则要和 chat/activity 保持一致——散在各组件里迟早不一致。
 */

import type { MemoryOverview } from '../types/memory';

/** 与 chat.ts 相同的凭据获取方式（会话令牌优先）。 */
function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/**
 * 取一个 agent 的记忆总览。
 *
 * 〔为什么失败时返回 null 而不是抛〕记忆是**附加信息**：
 * 它展示不出来不该让整个界面报错。调用方显示"暂无记忆"即可。
 */
export async function getMemoryOverview(
  agentId: string,
  accessToken: string,
): Promise<MemoryOverview | null> {
  try {
    const res = await fetch(`/api/v1/agents/${encodeURIComponent(agentId)}/memory`, {
      headers: authHeaders(accessToken),
    });
    if (!res.ok) return null;
    return (await res.json()) as MemoryOverview;
  } catch {
    return null;
  }
}
