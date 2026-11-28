<script setup lang="ts">
/**
 * 行内节点渲染（递归）。
 *
 * ══════════════════════════════════════════════════
 * ★ 这个文件里没有一处 `v-html`
 * ══════════════════════════════════════════════════
 *
 * 文本一律走 `{{ }}` 插值，**Vue 默认转义**。
 * 这不是"我小心地转义了"，而是"**根本没有拼接 HTML 这个环节**" ——
 * 结构上不存在"忘了转义"这种错误（`docs/render-design.md` §7.3）。
 *
 * ══════════════════════════════════════════════════
 * 安全判断集中在这里
 * ══════════════════════════════════════════════════
 *
 * §7.2：链接能不能点，由 `checkUrl` 决定。解析层**不判断安全性**，
 * 只产出结构；安全判定只有一个出口，便于审计。
 */
import { checkUrl, type MdNode } from '../../local/src/markdown-parse.js';

defineProps<{ nodes: MdNode[] }>();

/**
 * 链接的可用地址；不可用时返回 null（渲染成纯文本）。
 *
 * 〔为什么不可用时不出 `<a href="#">`〕假的可点链接比纯文本更糟 ——
 * 人会以为点了会有反应。
 */
function safeHref(raw: string): string | null {
  const v = checkUrl(raw);
  return v.ok ? v.href : null;
}

/**
 * 图片在 R1 阶段只显示 alt 文本。
 *
 * 〔为什么现在不渲染 `<img>`〕§6.3 要求按来源分三类（本会话附件 / 站内 / 外部），
 * 而 R1 拿不到"是不是本会话附件"的上下文。**先只显示 alt 文本**，
 * R6 引入附件上下文后再做占位卡与一键加载。
 *
 * 〔为什么不直接丢掉图片〕丢内容比显示文字更糟（§10 的原则）。
 */
function imageAlt(node: MdNode): string {
  if (node.t !== 'image') return '';
  return node.alt !== '' ? node.alt : node.href;
}
</script>

<template>
  <template v-for="(node, i) in nodes" :key="i">
    <span v-if="node.t === 'text'">{{ node.v }}</span>
    <strong v-else-if="node.t === 'strong'"><MarkdownInline :nodes="node.children" /></strong>
    <em v-else-if="node.t === 'emphasis'"><MarkdownInline :nodes="node.children" /></em>
    <del v-else-if="node.t === 'strike'"><MarkdownInline :nodes="node.children" /></del>
    <code v-else-if="node.t === 'inlineCode'" class="md-inline-code">{{ node.v }}</code>
    <br v-else-if="node.t === 'break'" />
    <a
      v-else-if="node.t === 'link' && safeHref(node.href)"
      class="md-link"
      :href="safeHref(node.href) ?? undefined"
      target="_blank"
      rel="noopener noreferrer"
    >
      <MarkdownInline :nodes="node.children" />
    </a>
    <!--
      §7.2 / §10：链接不可用时**内容仍然可见**，只是不可点。
      显示原始文字而不是"（不安全链接）"这类标签 —— 让人能看到它本来是什么。
    -->
    <span v-else-if="node.t === 'link'" class="md-link-blocked">
      <MarkdownInline :nodes="node.children" />
    </span>
    <span v-else-if="node.t === 'image'" class="md-image-alt">{{ imageAlt(node) }}</span>
    <!--
      §11.3 未知节点兜底：丢掉样式，但把里面的文字显示出来。
      〔为什么必须有〕将来解析器加了新节点而这里还没跟上时，
      内容仍然可见，不会白屏。
    -->
    <span v-else-if="'children' in node"><MarkdownInline :nodes="node.children" /></span>
  </template>
</template>

<style scoped>
.md-inline-code {
  padding: 0.1em 0.32em;
  border-radius: 4px;
  background: rgba(38, 46, 54, 0.07);
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.92em;
}
.md-link {
  color: #2f6f9f;
  text-decoration: none;
  border-bottom: 1px solid rgba(47, 111, 159, 0.28);
}
.md-link:hover {
  border-bottom-color: rgba(47, 111, 159, 0.6);
}
.md-link-blocked {
  color: inherit;
  border-bottom: 1px dashed rgba(60, 68, 80, 0.25);
}
.md-image-alt {
  color: #6b7684;
  font-style: italic;
}
</style>
