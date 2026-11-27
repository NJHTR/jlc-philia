/**
 * Agent 活动轨迹的前端类型与调用。
 *
 * **形状与 `local/src/agent-activity.ts` 一一对应。**
 * 这里刻意不含 `reasoning` / `reasoningTokens`——不是忘了，
 * 是服务端就不给（范式 §2.1「不展示原始 CoT」），前端类型跟着这个事实走。
 */

export interface ToolCallView {
  name: string;
  args: string;
  ok: boolean;
  code?: string;
  digest: string;
  truncated?: boolean;
  durationMs: number;
}

export interface TraceStepView {
  step: number;
  kind: 'tool' | 'decided' | 'invalid';
  outputTokens: number;
  /** 这一步输入里命中了多少缓存 token（成本信息）。 */
  cacheHitTokens: number;
  latencyMs: number;
  tools?: ToolCallView[];
  error?: string;
}

export interface AgentActivity {
  agentId: string;
  busy: boolean;
  totalLatencyMs: number;
  toolCallCount: number;
  outputTokens: number;
  /** 命中的输入 token。 */
  cacheHitTokens: number;
  /** 未命中的输入 token。 */
  cacheMissTokens: number;
  /** 命中率 0~1。掉到 0 通常说明前缀被破坏了。 */
  cacheHitRatio: number;
  lastError: string | null;
  steps: TraceStepView[];
  stats: {
    wakesHandled: number;
    messagesSpoken: number;
    decisionFailures: number;
    contextFailures: number;
  };
}

export interface WakeView {
  at: string;
  source: string;
  seq: number | null;
  reason: string;
  decision: string;
  skippedReason?: string;
}
