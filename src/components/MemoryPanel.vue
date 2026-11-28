<script setup lang="ts">
/**
 * 记忆面板：让人看到 agent「学到了什么」。
 *
 * ── 设计决定 ────────────────────────────────────────
 *
 * 1. **先分"生效"与"待确认"两栏，不按三分法分组。**
 *    人打开这里第一个问题是"它现在会怎么做事"——只有 ACTIVE 影响行为。
 *    三分法（偏好/知识/自我认知）放在每条上的标签里。
 *
 * 2. **CANDIDATE 明确标注「不影响行为」。**
 *    否则人会以为它已经记住了。文档硬规则①：未经确认的记忆不进提示。
 *
 * 3. **证据一栏永远显示。**
 *    记忆的可信度来自"能核对"，不是来自"看起来对"。
 *    `BROKEN` 证据要显眼——文档说它应该是零，出现就说明删除闸门有 bug。
 *
 * 4. **不展示 reasoning / 不给"编辑记忆"入口。**
 *    编辑记忆等于绕过确认流程；要改就得走 supersede 或重新确认。
 */
import { computed } from 'vue';
import type { MemoryOverview, MemoryView } from '../types/memory';

const props = defineProps<{
  overview: MemoryOverview;
  /** 正在读取。 */
  loading?: boolean;
}>();

const emit = defineEmits<{ refresh: [] }>();

/** 生效中的（影响行为）。 */
const active = computed(() =>
  props.overview.groups.flatMap((g) => g.items.filter((x) => x.inPrompt)),
);

/** 待确认的（不影响行为）。 */
const candidates = computed(() =>
  props.overview.groups.flatMap((g) =>
    g.items.filter((x) => !x.inPrompt && x.status === 'CANDIDATE'),
  ),
);

/** 已归档/过期的（历史，折叠展示）。 */
const historical = computed(() =>
  props.overview.groups.flatMap((g) =>
    g.items.filter((x) => !x.inPrompt && x.status !== 'CANDIDATE'),
  ),
);

const CATEGORY_LABEL: Record<MemoryView['category'], string> = {
  preference: '偏好',
  rule: '知识',
  self: '自我认知',
};

function catLabel(v: MemoryView): string {
  return CATEGORY_LABEL[v.category];
}

function fmtConfidence(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function fmtTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '时间未知';
  return new Date(t).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
</script>

<template>
  <div class="memory-panel">
    <header class="memory-head">
      <div class="memory-title">
        <span class="memory-band">{{ overview.level.band }}</span>
        <span class="memory-counts">
          {{ overview.counts.active }} 条生效 · {{ overview.counts.candidate }} 条待确认
        </span>
      </div>
      <button type="button" class="memory-refresh" :disabled="loading" @click="emit('refresh')">
        {{ loading ? '读取中…' : '刷新' }}
      </button>
    </header>

    <!-- BROKEN 证据是异常：文档说它应该恒为零 -->
    <p v-if="overview.brokenEvidence > 0" class="memory-alert">
      有 {{ overview.brokenEvidence }} 条记忆的证据已无法核对（BROKEN）。
      这通常意味着删除闸门有 bug——需要检查。
    </p>

    <p v-if="overview.counts.total === 0" class="memory-empty">
      还没有学到任何东西。它需要先干活、睡一觉，才会积累经验。
    </p>

    <!-- 生效中 -->
    <section v-if="active.length > 0" class="memory-section">
      <h4 class="memory-section-title">
        正在影响行为
        <span class="memory-section-count">{{ active.length }}</span>
      </h4>
      <ul class="memory-list">
        <li v-for="item in active" :key="item.key" class="memory-item is-active">
          <div class="memory-line">
            <span class="memory-tag" :class="item.category">{{ catLabel(item) }}</span>
            <span class="memory-text">{{ item.text }}</span>
          </div>
          <div class="memory-meta">
            <span class="memory-conf">置信 {{ fmtConfidence(item.confidence) }}</span>
            <span class="memory-imp">重要度 {{ item.importance }}</span>
            <span class="memory-time">{{ fmtTime(item.createdAt) }}</span>
          </div>
          <p v-if="item.evidence" class="memory-evidence">依据：{{ item.evidence }}</p>
        </li>
      </ul>
    </section>

    <!-- 待确认 -->
    <section v-if="candidates.length > 0" class="memory-section">
      <h4 class="memory-section-title">
        待确认
        <span class="memory-section-count">{{ candidates.length }}</span>
        <span class="memory-note">这些还不影响行为</span>
      </h4>
      <ul class="memory-list">
        <li v-for="item in candidates" :key="item.key" class="memory-item is-candidate">
          <div class="memory-line">
            <span class="memory-tag" :class="item.category">{{ catLabel(item) }}</span>
            <span class="memory-text">{{ item.text }}</span>
          </div>
          <div class="memory-meta">
            <span class="memory-conf">置信 {{ fmtConfidence(item.confidence) }}</span>
            <span class="memory-time">{{ fmtTime(item.createdAt) }}</span>
            <span v-if="item.expiresAt" class="memory-expiry">
              {{ fmtTime(item.expiresAt) }} 过期
            </span>
          </div>
          <p v-if="item.evidence" class="memory-evidence">依据：{{ item.evidence }}</p>
        </li>
      </ul>
    </section>

    <!-- 历史 -->
    <details v-if="historical.length > 0" class="memory-history">
      <summary>已归档 / 过期（{{ historical.length }}）</summary>
      <ul class="memory-list">
        <li v-for="item in historical" :key="item.key" class="memory-item is-historical">
          <div class="memory-line">
            <span class="memory-tag muted">{{ item.statusLabel }}</span>
            <span class="memory-text">{{ item.text }}</span>
          </div>
        </li>
      </ul>
    </details>
  </div>
</template>

<style scoped>
.memory-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  font-size: 12px;
  color: #2b3138;
}

.memory-head {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.memory-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex: 1;
}
.memory-band {
  font-weight: 600;
  color: #2f6f9f;
}
.memory-counts {
  color: #6b7684;
  font-variant-numeric: tabular-nums;
}
.memory-refresh {
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  color: #2f6f9f;
  cursor: pointer;
}
.memory-refresh:disabled {
  color: #b9bec6;
  cursor: default;
}

.memory-alert {
  margin: 0;
  padding: 6px 10px;
  border-left: 2px solid #b3261e;
  background: rgba(179, 38, 30, 0.05);
  color: #b3261e;
}
.memory-empty {
  margin: 0;
  color: #8a94a0;
}

.memory-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.memory-section-title {
  margin: 0;
  font-size: 11px;
  font-weight: 600;
  color: #5d7285;
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.memory-section-count {
  color: #8a94a0;
  font-variant-numeric: tabular-nums;
}
.memory-note {
  color: #8a94a0;
  font-weight: 400;
}

.memory-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.memory-item {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 0 6px 8px;
  border-left: 2px solid transparent;
}
/* 生效中的用实线标记；待确认用虚线——一眼能分出"会不会影响它" */
.memory-item.is-active {
  border-left-color: rgba(47, 111, 159, 0.5);
}
.memory-item.is-candidate {
  border-left: 2px dashed rgba(60, 68, 80, 0.18);
}
.memory-item.is-historical {
  opacity: 0.62;
}

.memory-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
}
.memory-tag {
  flex: 0 0 auto;
  font-size: 10px;
  font-weight: 600;
}
.memory-tag.preference {
  color: #8a5a00;
}
.memory-tag.rule {
  color: #2f6f9f;
}
.memory-tag.self {
  color: #107a57;
}
.memory-tag.muted {
  color: #b9bec6;
}
.memory-text {
  overflow-wrap: anywhere;
}

.memory-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 10px;
  color: #b9bec6;
  font-variant-numeric: tabular-nums;
}
.memory-expiry {
  color: #8a5a00;
}
.memory-evidence {
  margin: 2px 0 0;
  font-size: 10px;
  color: #8a94a0;
  overflow-wrap: anywhere;
}

.memory-history summary {
  cursor: pointer;
  font-size: 11px;
  color: #8a94a0;
}
</style>
