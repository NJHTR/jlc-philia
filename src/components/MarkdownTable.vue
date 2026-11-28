<script setup lang="ts">
/**
 * 表格渲染（R3）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md`
 * ══════════════════════════════════════════════════
 *
 *   §6.7 表格 —— 对齐 `:--` / `--:` / `:-:`、宽表格横向滚动**不折行**、
 *                单元格内支持行内代码与链接、超多行折叠
 *   §7.3 渲染方式 —— 单元格内容是**行内节点**，走 `{{ }}` 插值
 *
 * ══════════════════════════════════════════════════
 * 两个容易做错的地方
 * ══════════════════════════════════════════════════
 *
 * ① **折行会让列对不上** —— 所以单元格 `white-space: nowrap`，
 *    整个表格外层横向滚动（§6.7 明确要求）。
 *    如果允许折行，多行单元格会让同一行的其它列错位，表格就废了。
 *
 * ② **对齐要用 `text-align`** —— 数字列右对齐才好看。
 *    GFM 的 `--:` 就是这个意思，不能只画分隔线而忽略对齐。
 */
import { computed } from 'vue';

import type { MdNode } from '../../local/src/markdown-parse.js';
import MarkdownInline from './MarkdownInline.vue';

const props = defineProps<{
  align: Array<'left' | 'center' | 'right' | null>;
  head: MdNode[][];
  rows: MdNode[][][];
  /** 会话 id —— 单元格里的图片若是本会话附件要用它（逐层透传）。 */
  conversationId?: string;
}>();

/** 超过这个行数就折叠（§6.7）。 */
const COLLAPSE_AFTER = 20;
/** 折叠后才显示的行数。 */
const COLLAPSED_ROWS = 20;

/** 是否只显示前若干行。 */
const collapsed = computed(() => props.rows.length > COLLAPSE_AFTER);
/** 是否已展开。 */
const expanded = defineModel<boolean>('expanded', { default: false });

/** 实际渲染的行。 */
const visibleRows = computed(() => {
  if (!collapsed.value || expanded.value) return props.rows;
  return props.rows.slice(0, COLLAPSED_ROWS);
});

/** 隐藏的行数。 */
const hiddenRows = computed(() => props.rows.length - visibleRows.value.length);

/**
 * 列对齐 → CSS 值。
 *
 * 〔为什么返回具体字面量类型而不是 string〕Vue 的 `style` prop 类型是
 * `CSSProperties`，`textAlign` 只接受几个字面量；返回宽泛的 `string`
 * 会让 vue-tsc 报 TS2345。这里收窄到具体联合类型。
 */
function alignOf(index: number): 'left' | 'center' | 'right' {
  return props.align[index] ?? 'left';
}
</script>

<template>
  <div class="md-table-wrap">
    <table class="md-table">
      <thead>
        <tr>
          <th
            v-for="(cell, ci) in head"
            :key="ci"
            :style="{ textAlign: alignOf(ci) }"
          >
            <MarkdownInline :nodes="cell" :conversation-id="conversationId ?? ''" />
          </th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, ri) in visibleRows" :key="ri">
          <td
            v-for="(cell, ci) in row"
            :key="ci"
            :style="{ textAlign: alignOf(ci) }"
          >
            <MarkdownInline :nodes="cell" :conversation-id="conversationId ?? ''" />
          </td>
        </tr>
      </tbody>
    </table>

    <!--
      §6.7 / §10：折叠必须给出**展开的办法**。
      只显示"还有 N 行"而不给看的方式，等于把内容藏起来。
    -->
    <div v-if="collapsed" class="md-table-more">
      <button v-if="!expanded" type="button" class="md-table-toggle" @click="expanded = true">
        还有 {{ hiddenRows }} 行，展开
      </button>
      <button v-else type="button" class="md-table-toggle" @click="expanded = false">收起</button>
    </div>
  </div>
</template>

<style scoped>
.md-table-wrap {
  margin: 0.45em 0 0.6em;
  /* 宽表格横向滚动 —— 不能折行，否则列对不上（§6.7） */
  overflow-x: auto;
  border: 1px solid rgba(60, 68, 80, 0.1);
  border-radius: 7px;
}
.md-table {
  border-collapse: collapse;
  width: 100%;
  font-size: 0.92em;
  line-height: 1.5;
}
.md-table th,
.md-table td {
  padding: 5px 9px;
  /* 单元格不折行：折行会让同一行的其它列错位 */
  white-space: nowrap;
  border-bottom: 1px solid rgba(60, 68, 80, 0.07);
}
.md-table th {
  font-weight: 650;
  color: #3c4450;
  background: rgba(38, 46, 54, 0.04);
  border-bottom: 1px solid rgba(60, 68, 80, 0.12);
}
.md-table tr:last-child td {
  border-bottom: 0;
}
.md-table-more {
  padding: 4px 9px;
  border-top: 1px solid rgba(60, 68, 80, 0.08);
  font-size: 0.76em;
}
.md-table-toggle {
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: #2f6f9f;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
}
</style>
