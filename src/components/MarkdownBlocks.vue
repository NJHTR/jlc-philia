<script setup lang="ts">
/**
 * 块级节点渲染（自递归）。
 *
 * 〔为什么单独一个组件〕引用块（`blockquote`）里面装的是**块节点**，
 * 需要递归渲染。Vue 的 SFC 可以用文件名自引用，所以这里直接写
 * `<MarkdownBlocks :nodes="…" />` 即可递归。
 *
 * 所有文本最终由 `MarkdownInline` 用 `{{ }}` 插值输出，
 * 本文件同样**没有一处 `v-html`**。
 */
import { computed } from 'vue';

import type { MdNode } from '../../local/src/markdown-parse.js';
/*
 * 〔为什么必须显式 import〕Vue 的自引用（组件用同名标签引用自己）
 * **只在同一个文件内有效**。跨文件的组件必须在源码里 import。
 *
 * 我第一次漏了这一行，结果构建还能成功（Vite 不报未解析组件），
 * 但 `MarkdownInline` 没有打进产物 —— 运行时渲染成空。
 * **这是一类"构建成功但界面空白"的隐形错误**，靠检查产物才发现。
 */
import MarkdownInline from './MarkdownInline.vue';
import MarkdownCode from './MarkdownCode.vue';
import MarkdownTable from './MarkdownTable.vue';

const props = defineProps<{
  nodes: MdNode[];
  /** 紧凑模式：标题层级压缩（消息气泡里不需要 4 级字号）。 */
  compact?: boolean;
  /** 会话 id —— 图片若是本会话附件要用它取内容（逐层透传到行内渲染）。 */
  conversationId?: string;
}>();

/** 标题的视觉层级：消息里最多 3–4 级（`§5.1`）。 */
const maxLevel = computed(() => (props.compact === true ? 3 : 4));

function level(raw: number): number {
  return Math.min(Math.max(raw, 1), maxLevel.value);
}
</script>

<template>
  <template v-for="(node, i) in nodes" :key="i">
    <div v-if="node.t === 'hr'" class="md-hr" />

    <h1 v-else-if="node.t === 'heading' && level(node.level) === 1" class="md-h1">
      <MarkdownInline :nodes="node.children" :conversation-id="conversationId ?? ''" />
    </h1>
    <h2 v-else-if="node.t === 'heading' && level(node.level) === 2" class="md-h2">
      <MarkdownInline :nodes="node.children" :conversation-id="conversationId ?? ''" />
    </h2>
    <h3 v-else-if="node.t === 'heading'" class="md-h3">
      <MarkdownInline :nodes="node.children" :conversation-id="conversationId ?? ''" />
    </h3>

    <!--
      ★ 代码块走专门组件（R2）：语言高亮 + 行号 + 复制。
      〔为什么不直接 <pre>〕高亮要按 token 输出，行号要独立元素，
      复制要拿原始文本 —— 三件事都不适合内联在块级渲染里。
    -->
    <MarkdownCode v-else-if="node.t === 'codeBlock'" :code="node.v" :lang="node.lang" />

    <ul v-else-if="node.t === 'list' && !node.ordered" class="md-list">
      <li v-for="(item, li) in node.items" :key="li"><MarkdownInline :nodes="item" :conversation-id="conversationId ?? ''" /></li>
    </ul>
    <ol
      v-else-if="node.t === 'list' && node.ordered"
      class="md-list"
      :start="node.start === 1 ? undefined : node.start"
    >
      <li v-for="(item, li) in node.items" :key="li"><MarkdownInline :nodes="item" :conversation-id="conversationId ?? ''" /></li>
    </ol>

    <blockquote v-else-if="node.t === 'blockquote'" class="md-quote">
      <MarkdownBlocks :nodes="node.children" :compact="compact" :conversation-id="conversationId ?? ''" />
    </blockquote>

    <!-- ★ 表格（R3）：对齐、横向滚动、单元格内行内节点 -->
    <MarkdownTable
      v-else-if="node.t === 'table'"
      :align="node.align"
      :head="node.head"
      :rows="node.rows"
      :conversation-id="conversationId ?? ''"
    />

    <p v-else-if="node.t === 'paragraph'" class="md-p">
      <MarkdownInline :nodes="node.children" :conversation-id="conversationId ?? ''" />
    </p>

    <!--
      §11.3 未知节点兜底：丢样式留文字。
      〔为什么不是直接丢弃〕看不见内容比看见丑内容更糟（第 86 轮的教训）。
    -->
    <p v-else class="md-p"><MarkdownInline :nodes="[node]" :conversation-id="conversationId ?? ''" /></p>
  </template>
</template>

<style scoped>
.md-p {
  margin: 0 0 0.55em;
  overflow-wrap: anywhere;
}
.md-p:last-child {
  margin-bottom: 0;
}
.md-h1,
.md-h2,
.md-h3 {
  margin: 0.7em 0 0.35em;
  font-weight: 650;
  line-height: 1.35;
}
.md-h1 {
  font-size: 1.26em;
}
.md-h2 {
  font-size: 1.14em;
}
.md-h3 {
  font-size: 1.04em;
}
.md-list {
  margin: 0.15em 0 0.55em;
  padding-left: 1.35em;
}
.md-list li {
  margin: 0.1em 0;
  overflow-wrap: anywhere;
}
.md-quote {
  margin: 0.35em 0;
  padding-left: 0.7em;
  border-left: 2px solid rgba(60, 68, 80, 0.18);
  color: #566070;
}
.md-hr {
  margin: 0.7em 0;
  height: 1px;
  background: rgba(60, 68, 80, 0.14);
}
/* 代码块样式已移到 MarkdownCode.vue（R2），这里不再需要 */
</style>
