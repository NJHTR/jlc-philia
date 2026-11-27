/**
 * Agent 活动的 API 调用。
 *
 * 两个端点：
 *   GET /api/v1/agents/activity      所有常驻 agent 的当前活动（L1 + L2）
 *   GET /api/v1/agents/:id/wakes     唤醒痕迹（含沉默原因）
 */

import type { AgentActivity, WakeView } from '../types/activity';
import { apiRequest } from './client';

export function listAgentActivity(): Promise<{ agents: AgentActivity[] }> {
  return apiRequest('/agents/activity', { auth: true });
}

export function listAgentWakes(agentId: string): Promise<{ agentId: string; wakes: WakeView[] }> {
  return apiRequest(`/agents/${agentId}/wakes`, { auth: true });
}
