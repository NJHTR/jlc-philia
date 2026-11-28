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

import { parseMarkdown } from '../../local/src/markdown-parse.js';
// 〔必须显式 import〕跨文件引用组件不会自动解析，漏了会导致运行时渲染成空。
import MarkdownBlocks from './MarkdownBlocks.vue';

const props = defineProps<{
  /** 原始 markdown 文本。 */
  text: string;
  /** 紧凑模式（消息气泡）：标题层级更少。 */
  compact?: boolean;
  /** 会话 id —— 图片若是本会话附件要用它取内容（§6.4）。 */
  conversationId?: string;
}>();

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
