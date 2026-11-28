<script setup lang="ts">
/**
 * 消息正文渲染入口（R1）。
 *
 * ══════════════════════════════════════════════════
 * 三层分工
 * ══════════════════════════════════════════════════
 *
 *   MarkdownBody    ← 解析 + 降级判定（本文件）
 *   MarkdownBlocks  ← 块级渲染（可递归）
 *   MarkdownInline  ← 行内渲染（可递归）
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么没有 `v-html`
 * ══════════════════════════════════════════════════
 *
 * `docs/render-design.md` §7.3：产出 VNode 而不是 HTML 字符串。
 * 文本全部走 `{{ }}`，Vue 默认转义 —— **结构上不可能注入**。
 *
 * ══════════════════════════════════════════════════
 * 解析结果天然被缓存
 * ══════════════════════════════════════════════════
 *
 * `parseMarkdown` 是纯函数，用 `computed` 包住 → 同一文本只解析一次。
 * 这实现了设计 §9.3 的"解析结果缓存"，且**不需要额外写缓存代码**。
 */
import { computed } from 'vue';

import { parseMarkdown, type MdNode } from '../../local/src/markdown-parse.js';
import { StreamSplitter } from '../../local/src/stream-split.js';
// 〔必须显式 import〕跨文件引用组件不会自动解析，漏了会导致运行时渲染成空。
import MarkdownBlocks from './MarkdownBlocks.vue';

const props = defineProps<{
  /** 原始 markdown 文本。 */
  text: string;
  /** 紧凑模式（消息气泡）：标题层级更少。 */
  compact?: boolean;
  /** 会话 id —— 图片若是本会话附件要用它取内容（§6.4）。 */
  conversationId?: string;
  /**
   * 是否处于流式生成中（R7）。
   *
   * 流式时按 §9.2 分块：已完成块缓存解析结果，只重解析尾块。
   */
  streaming?: boolean;
}>();

const splitter = new StreamSplitter();

/**
 * 流式分块结果（§9.2）。
 *
 * 〔为什么只在流式时用〕非流式文本是完整的，分块只会多一层计算；
 * 而流式时**每个增量都会触发重渲染**，不分块就是 O(n²)。
 */
const split = computed(() => {
  if (props.streaming !== true) return null;
  return splitter.update(props.text ?? '').split;
});

/**
 * 已完成块的解析结果。
 *
 * 〔为什么单独缓存〕它一旦冻结就不再变化 —— 只要 `completed` 的长度没变，
 * 就复用上一次的解析结果，**不再调用 parseMarkdown**。
 * 这是把 O(n²) 降到 O(n × 尾块) 的关键。
 */
let completedCache: { text: string; nodes: MdNode[] } | null = null;

const completedNodes = computed(() => {
  const s = split.value;
  if (s === null || s.completed === '') return [];
  if (completedCache !== null && completedCache.text === s.completed) {
    return completedCache.nodes;
  }
  const r = parseMarkdown(s.completed);
  completedCache = { text: s.completed, nodes: r.nodes };
  return r.nodes;
});

/** 尾块每次都重解析（这是设计接受的代价）。 */
const tailNodes = computed(() => {
  const s = split.value;
  if (s === null || s.tail === '') return [];
  return parseMarkdown(s.tail).nodes;
});

/** 非流式：整段解析。 */
const parsed = computed(() => parseMarkdown(props.text ?? ''));
</script>

<template>
  <!--
    §10 三级降级：解析器降级时给出**原因提示** + 原文。
    〔为什么一定要提示〕否则人会以为"这条消息是空的"——
    看不见内容比看见丑内容更糟。
  -->
  <div v-if="parsed.degraded !== null" class="md-degraded">
    <span class="md-degraded-note">
      {{ parsed.degraded === 'too-large' ? '内容过大，已按纯文本显示' : '这段无法解析，已按纯文本显示' }}
    </span>
    <pre class="md-degraded-body">{{ text }}</pre>
  </div>
  <!--
    ★ 流式：已完成块（结果已缓存）+ 尾块（每次重解析）。
    〔为什么要分成两段渲染〕因为冻结块的结果不再变化，
    可以整段跳过解析；只有尾块需要重算（§9.2）。
  -->
  <template v-else-if="split !== null">
    <MarkdownBlocks :nodes="completedNodes" :compact="compact" :conversation-id="conversationId ?? ''" />
    <MarkdownBlocks :nodes="tailNodes" :compact="compact" :conversation-id="conversationId ?? ''" />
  </template>
  <MarkdownBlocks v-else :nodes="parsed.nodes" :compact="compact" :conversation-id="conversationId ?? ''" />
</template>

<style scoped>
.md-degraded-note {
  display: block;
  margin-bottom: 4px;
  font-size: 0.78em;
  color: #8a5a00;
}
.md-degraded-body {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.9em;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
