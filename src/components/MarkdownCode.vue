<script setup lang="ts">
/**
 * 代码块渲染（R2）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md`
 * ══════════════════════════════════════════════════
 *
 *   §6.2 代码块 —— 白名单 16 语言、行号 >30 行才显示、超长截断 + 展开、
 *                  横向滚动不换行、复制按钮复制**未高亮的原文**
 *   §7.3 渲染方式 —— **token 走 `{{ }}` 插值，没有 v-html**
 *   §8.4 已知限制 —— 正则高亮无法处理嵌套（文件头已写明）
 *
 * ══════════════════════════════════════════════════
 * ★ 为什么复制的是"原文"而不是"高亮后的内容"
 * ══════════════════════════════════════════════════
 *
 * 高亮只是视觉。人复制代码是要粘到编辑器里跑，带着行号或多余空格会直接坏掉。
 * 所以：
 *   · 复制的内容 = `props.code`（原始文本），**不含行号**
 *   · 行号是独立的 DOM 元素，不参与选中
 * 这与 EasyCode 的 `original Markdown remains the plain-text clipboard
 * representation` 是同一条原则（见设计 §1.4）。
 */
import { computed, ref } from 'vue';

import { highlight, LINE_NUMBER_THRESHOLD } from '../../local/src/code-highlight.js';
import { withinHighlightBudget } from '../../local/src/parse-cache.js';

const props = defineProps<{
  /** 原始代码文本（复制用这个）。 */
  code: string;
  /** 语言标记。 */
  lang: string;
}>();

/** 是否已展开全部（超过上限时才有意义）。 */
const expanded = ref(false);

/**
 * 高亮结果。
 *
 * 〔为什么用 computed〕`highlight` 是纯函数，同一输入必然同一输出 →
 * 天然缓存，文本不变不会重新分词（§9.3）。
 */
/**
 * 高亮结果（带 4ms 预算，§9.4）。
 *
 * 〔为什么要测量〕高亮是自写正则，最坏情况不可预知。
 * 超过 4ms 就**不着色** —— 内容照样显示（等宽代码块），只是没有颜色。
 * 这比"为了着色卡住界面"好得多。
 */
const result = computed(() => {
  const start = Date.now();
  const highlighted = highlight(props.code, props.lang, { noTruncate: expanded.value });
  const cost = Date.now() - start;
  if (!withinHighlightBudget(cost)) {
    /*
     * 超预算：把每个 token 降级为 plain（等价于不着色）。
     * 〔注意〕**保留文本本身**，只是丢掉颜色 —— 内容永不丢（§10）。
     */
    return {
      ...highlighted,
      lines: highlighted.lines.map((line) => [
        { kind: 'plain' as const, text: line.map((tk) => tk.text).join('') },
      ]),
    };
  }
  return highlighted;
});

/** 是否显示行号：只在够长时显示（§6.2）。 */
const showLineNumbers = computed(
  () => (result.value.lines.length > LINE_NUMBER_THRESHOLD),
);

/** 实际渲染的行：未展开时用截断结果，展开后重新算（不带截断）。 */
const lines = computed(() => result.value.lines);

/** 复制状态（用于给按钮一个短暂反馈）。 */
const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * 复制未高亮的原文。
 *
 * 〔失败怎么办〕§6.8：剪贴板不可用时**降级为提示**，不能静默失败。
 * 假成功比失败更糟。
 */
async function copyCode(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.code);
    copied.value = true;
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.value = false;
    }, 1400);
  } catch {
    // 剪贴板被拒（权限/非安全上下文）→ 提示，不假装成功
    copied.value = false;
    window.alert('这个环境不允许访问剪贴板，请手动选中复制。');
  }
}

/** token 类型 → 类名（避免在模板里写判断）。 */
function kindClass(kind: string): string {
  return 'tok-' + kind;
}
</script>

<template>
  <figure class="md-code">
    <div class="md-code-head">
      <span class="md-code-lang">{{ lang === '' ? '纯文本' : lang }}</span>
      <button type="button" class="md-code-copy" @click="copyCode">
        {{ copied ? '已复制' : '复制' }}
      </button>
    </div>

    <div class="md-code-body">
      <ol v-if="showLineNumbers" class="md-code-lines with-numbers">
        <li v-for="(line, li) in lines" :key="li" class="md-code-line">
          <span class="md-code-no" aria-hidden="true">{{ li + 1 }}</span>
          <span class="md-code-text">
            <!-- ★ token 走插值，Vue 默认转义 —— 结构上不可能注入 -->
            <span v-for="(tok, ti) in line" :key="ti" :class="kindClass(tok.kind)">{{ tok.text }}</span>
          </span>
        </li>
      </ol>
      <ol v-else class="md-code-lines">
        <li v-for="(line, li) in lines" :key="li" class="md-code-line">
          <span class="md-code-text">
            <span v-for="(tok, ti) in line" :key="ti" :class="kindClass(tok.kind)">{{ tok.text }}</span>
          </span>
        </li>
      </ol>
    </div>

    <!--
      截断提示（§6.2）：告知而不是静默缩小，并且**给出展开的办法**。
      〔为什么必须有展开按钮〕只告诉"还有 N 行未显示"而不给看的方式，
      等于把内容藏起来了 —— 这与 §10「看不见内容比看见丑内容更糟」冲突。
      〔展开后会不会卡〕展开只是不截断；高亮仍是逐行线性扫描。
      一次性渲染几千行会影响流畅度，但这是**用户主动选择**的结果，
      比"永远看不到"好。
    -->
    <div v-if="result.truncatedLines > 0" class="md-code-more">
      <button type="button" class="md-code-expand" @click="expanded = true">
        还有 {{ result.truncatedLines }} 行未显示，展开全部
      </button>
    </div>
    <div v-else-if="expanded" class="md-code-more">
      <button type="button" class="md-code-expand" @click="expanded = false">收起</button>
    </div>
  </figure>
</template>

<style scoped>
.md-code {
  margin: 0.4em 0 0.6em;
  border: 1px solid rgba(60, 68, 80, 0.1);
  border-radius: 7px;
  background: rgba(38, 46, 54, 0.045);
  overflow: hidden;
}
.md-code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 8px;
  border-bottom: 1px solid rgba(60, 68, 80, 0.08);
  background: rgba(38, 46, 54, 0.035);
}
.md-code-lang {
  font-size: 0.72em;
  letter-spacing: 0.02em;
  color: #6b7684;
  text-transform: lowercase;
}
.md-code-copy {
  border: 0;
  background: transparent;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 0.72em;
  color: #2f6f9f;
  cursor: pointer;
}
.md-code-copy:hover {
  background: rgba(47, 111, 159, 0.1);
}
.md-code-body {
  /* 横向滚动而不是换行：代码的缩进语义比塞进宽度更重要（§6.2） */
  overflow-x: auto;
}
.md-code-lines {
  list-style: none;
  margin: 0;
  padding: 6px 8px;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.88em;
  line-height: 1.55;
}
.md-code-line {
  display: flex;
  gap: 8px;
  white-space: pre;
}
.md-code-no {
  flex: 0 0 auto;
  min-width: 2.1em;
  text-align: right;
  color: #a3adb8;
  /* 行号不参与选中，复制时不会带上 */
  user-select: none;
  font-variant-numeric: tabular-nums;
}
.md-code-text {
  flex: 1 1 auto;
  white-space: pre;
}
.md-code-more {
  padding: 4px 8px;
  font-size: 0.72em;
  color: #8a5a00;
  border-top: 1px solid rgba(60, 68, 80, 0.08);
}

/* 着色：四类 + plain */
.md-code-expand {
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: #8a5a00;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.md-code-expand:hover {
  color: #b4560f;
}

.tok-keyword {
  color: #8a3fbf;
  font-weight: 600;
}
.tok-string {
  color: #147a4a;
}
.tok-comment {
  color: #93a0ac;
  font-style: italic;
}
.tok-number {
  color: #b4560f;
}
.tok-plain {
  color: inherit;
}

@media (prefers-reduced-motion: reduce) {
  .md-code-copy {
    transition: none;
  }
}
</style>
