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
import { ref } from 'vue';

import { checkUrl, type MdNode } from '../../local/src/markdown-parse.js';
import MarkdownImage from './MarkdownImage.vue';

defineProps<{
  nodes: MdNode[];
  /**
   * 会话 id。
   *
   * 〔为什么行内渲染也需要它〕图片若是本会话附件（裸 sha256），
   * 要拼 `?conversationId=` 才能取内容 —— 服务端靠它做归属校验（§6.4）。
   * 从 Body → Blocks → Inline 逐层透传，没有别的来源。
   */
  conversationId: string;
}>();

/** 最近被复制的引用（用于短暂反馈）。 */
const copiedRef = ref('');
let copyTimer: ReturnType<typeof setTimeout> | null = null;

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
/**
 * 点击内部引用：**复制引用文本**并提示。
 *
 * 〔为什么不是打开文件〕见 docs/render-design.md §6.6 的修正说明：
 * 读文件端点必须有「会话归属校验 + 内容寻址 + 大小上限」这一套约束，
 * 那是 R5（附件通道）的范围。单独为 R3 开一个随手可读的端点，
 * 会绕过 §7.1 与 §2.1 两条通信边界的硬规则。
 *
 * 〔为什么复制而不是什么都不做〕让「复制这个引用去搜索」变顺，
 * 而且**不假装能做到做不到的事**（假成功比失败糟）。
 */
async function copyRef(raw: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(raw);
    copiedRef.value = raw;
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copiedRef.value = '';
    }, 1400);
  } catch {
    window.alert('这个环境不允许访问剪贴板，请手动选中复制。');
  }
}
function imageAlt(node: MdNode): string {
  if (node.t !== 'image') return '';
  return node.alt !== '' ? node.alt : node.href;
}
</script>

<template>
  <template v-for="(node, i) in nodes" :key="i">
    <span v-if="node.t === 'text'">{{ node.v }}</span>
    <strong v-else-if="node.t === 'strong'"><MarkdownInline :nodes="node.children" :conversation-id="conversationId" /></strong>
    <em v-else-if="node.t === 'emphasis'"><MarkdownInline :nodes="node.children" :conversation-id="conversationId" /></em>
    <del v-else-if="node.t === 'strike'"><MarkdownInline :nodes="node.children" :conversation-id="conversationId" /></del>
    <code v-else-if="node.t === 'inlineCode'" class="md-inline-code">{{ node.v }}</code>
    <br v-else-if="node.t === 'break'" />
    <a
      v-else-if="node.t === 'link' && safeHref(node.href)"
      class="md-link"
      :href="safeHref(node.href) ?? undefined"
      target="_blank"
      rel="noopener noreferrer"
    >
      <MarkdownInline :nodes="node.children" :conversation-id="conversationId" />
    </a>
    <!--
      §7.2 / §10：链接不可用时**内容仍然可见**，只是不可点。
      显示原始文字而不是"（不安全链接）"这类标签 —— 让人能看到它本来是什么。
    -->
    <span v-else-if="node.t === 'link'" class="md-link-blocked">
      <MarkdownInline :nodes="node.children" :conversation-id="conversationId" />
    </span>
    <!--
      ★ 图片（R6）：按来源分三套策略。
      〔为什么不再显示 alt 文本〕R1 时那样做是因为拿不到"是不是本会话附件"
      的上下文；R5 打通附件端点后就够了（§6.3）。
    -->
    <MarkdownImage
      v-else-if="node.t === 'image'"
      :src="node.href"
      :alt="node.alt"
      :conversation-id="conversationId"
    />
    <!--
      内部引用（R3）：`docs/README.md:36` 变成代码样式标签。
      〔为什么可点〕让「复制这个引用去搜索」变顺。
      〔为什么不打开文件〕见 §6.6 的修正说明 —— 读文件端点要等 R5 的约束齐了再开。
    -->
    <button
      v-else-if="node.t === 'internalRef'"
      type="button"
      class="md-ref"
      :title="`复制引用 ${node.raw}`"
      @click="copyRef(node.raw)"
    >
      {{ copiedRef === node.raw ? '已复制 ' + node.raw : node.raw }}
    </button>
    <!--
      §11.3 未知节点兜底：丢掉样式，但把里面的文字显示出来。
      〔为什么必须有〕将来解析器加了新节点而这里还没跟上时，
      内容仍然可见，不会白屏。
    -->
    <span v-else-if="'children' in node"><MarkdownInline :nodes="node.children" :conversation-id="conversationId" /></span>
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
.md-ref {
  display: inline;
  padding: 0 3px;
  border: 1px solid rgba(47, 111, 159, 0.22);
  border-radius: 4px;
  background: rgba(47, 111, 159, 0.06);
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.9em;
  color: #2f6f9f;
  cursor: pointer;
}
.md-ref:hover {
  background: rgba(47, 111, 159, 0.13);
}

.md-image-alt {
  color: #6b7684;
  font-style: italic;
}
</style>
