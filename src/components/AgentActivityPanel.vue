<script setup lang="ts">
/**
 * Agent 活动条。
 *
 * **位置**：直接放在聊天区里（标题下方、消息上方），不是侧边栏。
 * 侧边栏是"群聊/私聊列表"的地盘，活动轨迹属于当前这段对话。
 *
 * **默认收起**。理由：它每 3 秒刷新，展开时占几十行——
 * 默认展开会把消息挤下去，反而妨碍聊天。收起时只占一行，
 * 顺便把最关键的三个数字（状态 / 工具次数 / 缓存命中率）露出来。
 *
 * **展示什么由文档定**（范式 §2.1 / §7 反模式 #10）：
 *   L1 任务摘要 / L2 步骤时间线 / L3 单步证据（指针，不是内容）
 * 不展示原始 CoT——服务端根本不给这些字段。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { listAgentActivity, listAgentWakes } from '../api/activity';
import type { AgentActivity, WakeView } from '../types/activity';

const agents = ref<AgentActivity[]>([]);
const wakes = ref<WakeView[]>([]);
const error = ref('');
const open = ref(false);
const showWakes = ref<string | null>(null);

let timer = 0;
let disposed = false;

/** L1 汇总：只显示这一行。 */
const summary = computed(() => {
  if (agents.value.length === 0) return null;
  const busy = agents.value.filter((a) => a.busy).length;
  const tools = agents.value.reduce((n, a) => n + a.toolCallCount, 0);
  const hit = agents.value.reduce((n, a) => n + a.cacheHitTokens, 0);
  const miss = agents.value.reduce((n, a) => n + a.cacheMissTokens, 0);
  const total = hit + miss;
  return {
    count: agents.value.length,
    busy,
    tools,
    cacheRatio: total === 0 ? null : hit / total,
  };
});

async function load() {
  if (disposed) return;
  try {
    const { agents: list } = await listAgentActivity();
    agents.value = list;
    error.value = '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取 agent 活动。';
  }
}

async function toggleWakes(agentId: string) {
  if (showWakes.value === agentId) {
    showWakes.value = null;
    wakes.value = [];
    return;
  }
  showWakes.value = agentId;
  try {
    const res = await listAgentWakes(agentId);
    wakes.value = res.wakes;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取唤醒记录。';
  }
}

function kindLabel(kind: string): string {
  if (kind === 'tool') return '调工具';
  if (kind === 'decided') return '给出决定';
  return '出错';
}

function ms(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

onMounted(() => {
  void load();
  timer = window.setInterval(() => void load(), 3000);
});

onBeforeUnmount(() => {
  disposed = true;
  window.clearInterval(timer);
});
</script>

<template>
  <div v-if="summary" class="activity-bar" :class="{ open }">
    <!-- 收起时只有这一行 -->
    <button type="button" class="activity-summary" @click="open = !open">
      <span class="activity-dot" :class="{ busy: summary.busy > 0 }" />
      <span class="activity-label">
        {{ summary.count }} 个 agent
        <template v-if="summary.busy > 0">· {{ summary.busy }} 个正在干活</template>
        <template v-else>· 空闲</template>
      </span>
      <span v-if="summary.tools > 0" class="activity-metric">{{ summary.tools }} 次工具</span>
      <span v-if="summary.cacheRatio !== null" class="activity-metric">
        缓存 {{ (summary.cacheRatio * 100).toFixed(0) }}%
      </span>
      <span class="activity-toggle">{{ open ? '收起' : '展开' }}</span>
    </button>

    <p v-if="error" class="activity-error">{{ error }}</p>

    <!-- 展开：L2 步骤 + L3 证据指针 -->
    <div v-if="open" class="activity-detail">
      <article v-for="agent in agents" :key="agent.agentId" class="agent-block">
        <div class="agent-head">
          <strong>{{ agent.agentId }}</strong>
          <span class="agent-state" :class="{ busy: agent.busy }">
            {{ agent.busy ? '正在干活' : '空闲' }}
          </span>
          <span class="agent-meta">
            {{ agent.toolCallCount }} 次工具 · {{ agent.outputTokens }} token · {{ ms(agent.totalLatencyMs) }}
            <template v-if="agent.cacheHitTokens + agent.cacheMissTokens > 0">
              · 缓存 {{ (agent.cacheHitRatio * 100).toFixed(0) }}%
            </template>
          </span>
          <button type="button" class="agent-wakes" @click="toggleWakes(agent.agentId)">
            {{ showWakes === agent.agentId ? '收起唤醒' : '看唤醒记录' }}
          </button>
        </div>

        <p v-if="agent.lastError" class="agent-error">{{ agent.lastError }}</p>

        <ol v-if="agent.steps.length" class="agent-steps">
          <li v-for="step in agent.steps" :key="step.step" class="step-row">
            <span class="step-index">{{ step.step }}</span>
            <span class="step-kind" :class="step.kind">{{ kindLabel(step.kind) }}</span>
            <span class="step-meta">{{ step.outputTokens }} token · {{ ms(step.latencyMs) }}</span>

            <ul v-if="step.tools?.length" class="step-tools">
              <li v-for="(tool, index) in step.tools" :key="index" class="tool-row">
                <code class="tool-name">{{ tool.name }}</code>
                <span class="tool-args">{{ tool.args }}</span>
                <span class="tool-status" :class="tool.ok ? 'ok' : (tool.code || 'fail')">
                  {{ tool.ok ? '成功' : (tool.code || '失败') }}
                </span>
                <span class="tool-digest">{{ tool.digest }}</span>
                <span v-if="tool.truncated" class="tool-truncated">已截断</span>
              </li>
            </ul>

            <p v-if="step.error" class="step-error">{{ step.error }}</p>
          </li>
        </ol>
        <p v-else class="agent-idle">这一轮还没开始干活。</p>

        <ul v-if="showWakes === agent.agentId" class="wake-list">
          <li v-for="(wake, index) in wakes" :key="index" class="wake-row">
            <span class="wake-decision" :class="wake.decision">{{ wake.decision }}</span>
            <span class="wake-source">{{ wake.source }}</span>
            <span class="wake-reason">{{ wake.skippedReason || wake.reason }}</span>
          </li>
          <li v-if="!wakes.length" class="wake-empty">还没有记录。</li>
        </ul>
      </article>
    </div>
  </div>
</template>

<style scoped>
.activity-bar {
  margin: 0 0 8px;
  border-radius: 10px;
  background: rgba(0, 0, 0, 0.03);
  overflow: hidden;
}
.activity-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  background: none;
  border: none;
  font-size: 12px;
  color: #5d7285;
  cursor: pointer;
  text-align: left;
}
.activity-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #b9bec6;
  flex: 0 0 auto;
}
.activity-dot.busy {
  background: #107a57;
}
.activity-label {
  color: #3c4450;
}
.activity-metric {
  margin-left: auto;
  color: #8a8f98;
  font-variant-numeric: tabular-nums;
}
.activity-metric + .activity-metric {
  margin-left: 10px;
}
.activity-toggle {
  margin-left: auto;
  color: #2f6f9f;
}
.activity-detail {
  padding: 0 10px 8px;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
}
.activity-error {
  margin: 4px 0;
  font-size: 12px;
  color: #b3261e;
}
.agent-block + .agent-block {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed rgba(0, 0, 0, 0.08);
}
.agent-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 6px;
}
.agent-state {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.06);
}
.agent-state.busy {
  background: rgba(16, 122, 87, 0.14);
  color: #107a57;
}
.agent-meta {
  font-size: 11px;
  color: #8a8f98;
}
.agent-wakes {
  margin-left: auto;
  font-size: 11px;
  background: none;
  border: none;
  color: #2f6f9f;
  cursor: pointer;
  padding: 0;
}
.agent-error {
  margin: 4px 0 0;
  font-size: 11px;
  color: #b3261e;
}
.agent-steps {
  list-style: none;
  margin: 4px 0 0;
  padding: 0;
}
.step-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  padding: 3px 0;
}
.step-index {
  font-size: 10px;
  color: #b9bec6;
  min-width: 12px;
}
.step-kind {
  font-size: 11px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.05);
}
.step-kind.decided {
  background: rgba(47, 111, 159, 0.12);
  color: #2f6f9f;
}
.step-kind.invalid {
  background: rgba(179, 38, 30, 0.12);
  color: #b3261e;
}
.step-meta {
  font-size: 10px;
  color: #b9bec6;
}
.step-tools {
  list-style: none;
  margin: 2px 0 0;
  padding: 0 0 0 20px;
  width: 100%;
}
.tool-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
  padding: 1px 0;
}
.tool-name {
  font-family: ui-monospace, SFMono-Regular, monospace;
  color: #2f6f9f;
}
.tool-args {
  color: #8a8f98;
  font-family: ui-monospace, SFMono-Regular, monospace;
}
.tool-status {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.05);
}
.tool-status.ok {
  background: rgba(16, 122, 87, 0.14);
  color: #107a57;
}
.tool-status.forbidden,
.tool-status.invalid,
.tool-status.output_invalid,
.tool-status.unknown {
  background: rgba(179, 38, 30, 0.14);
  color: #b3261e;
}
.tool-digest {
  color: #3c4450;
}
.tool-truncated {
  font-size: 10px;
  color: #8a5a00;
}
.step-error {
  width: 100%;
  margin: 2px 0 0 20px;
  font-size: 11px;
  color: #b3261e;
}
.agent-idle {
  margin: 4px 0 0;
  font-size: 11px;
  color: #b9bec6;
}
.wake-list {
  list-style: none;
  margin: 6px 0 0;
  padding: 6px 0 0;
  border-top: 1px dashed rgba(0, 0, 0, 0.08);
}
.wake-row {
  display: flex;
  gap: 6px;
  font-size: 11px;
  padding: 2px 0;
}
.wake-decision {
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.05);
}
.wake-decision.WATCH {
  background: rgba(138, 143, 152, 0.18);
}
.wake-decision.BURST,
.wake-decision.SPEAK {
  background: rgba(16, 122, 87, 0.14);
  color: #107a57;
}
.wake-source,
.wake-empty {
  color: #b9bec6;
}
.wake-reason {
  color: #3c4450;
}
</style>
