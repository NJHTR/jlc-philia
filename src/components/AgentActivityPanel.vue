<script setup lang="ts">
/**
 * Agent 活动面板。
 *
 * **展示什么由文档定**（范式 §2.1 表现层 / §7 反模式 #10）：
 *   L1 任务摘要     做完没有、用了多久
 *   L2 步骤时间线   做了什么、成功失败
 *   L3 单步证据     输入输出摘要、来源
 *
 * **不展示**：原始 CoT、系统提示词。服务端根本不给这些字段——
 * 所以这里也拿不到，不是前端漏了。
 *
 * 〔为什么只给"第 1-20 行 / 共 246 行"而不是文件内容〕
 * 人要看的是"它读了哪一段"，不是再读一遍代码。
 * 证据指针（文件 + 行范围）才是可复核的。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { listAgentActivity, listAgentWakes } from '../api/activity';
import type { AgentActivity, WakeView } from '../types/activity';

const agents = ref<AgentActivity[]>([]);
const wakes = ref<WakeView[]>([]);
const loading = ref(false);
const error = ref('');
const expanded = ref<string | null>(null);

let timer = 0;
let disposed = false;

const hasAgents = computed(() => agents.value.length > 0);

async function load() {
  if (disposed) return;
  try {
    const { agents: list } = await listAgentActivity();
    agents.value = list;
    const open = expanded.value;
    if (open !== null) {
      const res = await listAgentWakes(open);
      wakes.value = res.wakes;
    }
    error.value = '';
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取 agent 活动。';
  }
}

async function toggle(agentId: string) {
  if (expanded.value === agentId) {
    expanded.value = null;
    wakes.value = [];
    return;
  }
  expanded.value = agentId;
  wakes.value = [];
  loading.value = true;
  try {
    const res = await listAgentWakes(agentId);
    wakes.value = res.wakes;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法读取唤醒记录。';
  } finally {
    loading.value = false;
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
  // 每 3 秒刷一次：让人能看到"它正在干什么"，而不是等它说完才知道
  timer = window.setInterval(() => void load(), 3000);
});

onBeforeUnmount(() => {
  disposed = true;
  window.clearInterval(timer);
});
</script>

<template>
  <section class="agent-activity" aria-label="Agent 活动">
    <header class="activity-head">
      <strong>Agent 活动</strong>
      <span v-if="!hasAgents" class="activity-empty">没有常驻 agent</span>
    </header>

    <p v-if="error" class="activity-error">{{ error }}</p>

    <article v-for="agent in agents" :key="agent.agentId" class="agent-card">
      <!-- L1 任务摘要 -->
      <div class="agent-l1">
        <span class="agent-id">{{ agent.agentId }}</span>
        <span class="agent-state" :class="{ busy: agent.busy }">
          {{ agent.busy ? '正在干活' : '空闲' }}
        </span>
        <span class="agent-meta">
          {{ agent.toolCallCount }} 次工具调用 · {{ agent.outputTokens }} token · {{ ms(agent.totalLatencyMs) }}
        </span>
        <button type="button" class="agent-toggle" @click="toggle(agent.agentId)">
          {{ expanded === agent.agentId ? '收起' : '看唤醒记录' }}
        </button>
      </div>

      <p v-if="agent.lastError" class="agent-error">{{ agent.lastError }}</p>

      <!-- L2 步骤时间线 -->
      <ol v-if="agent.steps.length" class="agent-steps">
        <li v-for="step in agent.steps" :key="step.step" class="step-row">
          <span class="step-index">{{ step.step }}</span>
          <span class="step-kind" :class="step.kind">{{ kindLabel(step.kind) }}</span>
          <span class="step-meta">{{ step.outputTokens }} token · {{ ms(step.latencyMs) }}</span>

          <!-- L3 单步证据：工具名 + 参数 + 结果指针 -->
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

      <!-- wake 层：为什么醒 / 为什么不说 -->
      <ul v-if="expanded === agent.agentId" class="wake-list">
        <li v-if="loading" class="wake-loading">读取中…</li>
        <li v-for="(wake, index) in wakes" :key="index" class="wake-row">
          <span class="wake-decision" :class="wake.decision">{{ wake.decision }}</span>
          <span class="wake-source">{{ wake.source }}</span>
          <span class="wake-reason">{{ wake.skippedReason || wake.reason }}</span>
        </li>
        <li v-if="!loading && !wakes.length" class="wake-empty">还没有记录。</li>
      </ul>
    </article>
  </section>
</template>

<style scoped>
.agent-activity {
  background: rgba(255, 255, 255, 0.72);
  border-radius: 14px;
  padding: 14px 16px;
  margin-bottom: 14px;
  backdrop-filter: blur(10px);
}
.activity-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 10px;
}
.activity-empty {
  color: #8a8f98;
  font-size: 12px;
}
.activity-error {
  color: #b3261e;
  font-size: 12px;
  margin: 6px 0;
}
.agent-card + .agent-card {
  margin-top: 12px;
  border-top: 1px solid rgba(0, 0, 0, 0.06);
  padding-top: 12px;
}
.agent-l1 {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.agent-id {
  font-weight: 600;
}
.agent-state {
  font-size: 12px;
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(0, 0, 0, 0.06);
}
.agent-state.busy {
  background: rgba(16, 122, 87, 0.14);
  color: #107a57;
}
.agent-meta {
  font-size: 12px;
  color: #5d7285;
}
.agent-toggle {
  margin-left: auto;
  font-size: 12px;
  background: none;
  border: none;
  color: #2f6f9f;
  cursor: pointer;
  padding: 0;
}
.agent-error {
  margin: 8px 0 0;
  font-size: 12px;
  color: #b3261e;
}
.agent-steps {
  list-style: none;
  margin: 10px 0 0;
  padding: 0;
}
.step-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  padding: 6px 0;
}
.step-index {
  font-size: 11px;
  color: #8a8f98;
  min-width: 16px;
}
.step-kind {
  font-size: 12px;
  padding: 1px 8px;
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
  font-size: 11px;
  color: #8a8f98;
}
.step-tools {
  list-style: none;
  margin: 4px 0 0;
  padding: 0 0 0 24px;
  width: 100%;
}
.tool-row {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
  font-size: 12px;
  padding: 2px 0;
}
.tool-name {
  font-family: ui-monospace, SFMono-Regular, monospace;
  color: #2f6f9f;
}
.tool-args {
  color: #5d7285;
  font-family: ui-monospace, SFMono-Regular, monospace;
}
.tool-status {
  font-size: 11px;
  padding: 0 6px;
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
  font-size: 11px;
  color: #8a5a00;
}
.step-error {
  width: 100%;
  margin: 4px 0 0 24px;
  font-size: 12px;
  color: #b3261e;
}
.agent-idle {
  margin: 8px 0 0;
  font-size: 12px;
  color: #8a8f98;
}
.wake-list {
  list-style: none;
  margin: 10px 0 0;
  padding: 8px 0 0;
  border-top: 1px dashed rgba(0, 0, 0, 0.1);
}
.wake-row {
  display: flex;
  gap: 8px;
  font-size: 12px;
  padding: 3px 0;
}
.wake-decision {
  padding: 0 8px;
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
.wake-loading,
.wake-empty {
  color: #8a8f98;
}
.wake-reason {
  color: #3c4450;
}
</style>
