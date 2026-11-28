<script setup lang="ts">
/**
 * JSON 视图渲染（R4）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §6.1`
 * ══════════════════════════════════════════════════
 *
 *   · 深度 > 3 默认折叠，显示 `{…}` / `[…]` 与子项数
 *   · 五类着色：键 / 字符串 / 数字 / 布尔 / null
 *   · 超 500 节点截断并提示
 *   · 循环引用 → 降级为纯文本 + "无法序列化"
 *   · 非有限数字 → `null (Infinity)` 标注
 *   · 长字符串 > 200 字折叠
 *
 * ══════════════════════════════════════════════════
 * ★ 折叠状态怎么记
 * ══════════════════════════════════════════════════
 *
 * 每个可折叠容器有自己的 `path`（从根开始的 key/index 序列）。
 * 用 `Set<string>` 记录"被用户展开的路径"，key 是 `path.join('/')`。
 *
 * 〔为什么记录"展开"而不是"折叠"〕默认是折叠的（深度 > 3），
 * 所以只需要记住**用户主动展开了哪些**。这样默认状态不需要初始化，
 * 而且数据变化时不会残留一堆无关键。
 */
import { computed, ref } from 'vue';

import {
  buildJsonView,
  jsonViewToText,
  JSON_COLLAPSE_DEPTH,
  type JsonLine,
} from '../../local/src/json-view.js';

const props = defineProps<{
  /** 任意值（来自工具输出的 value）。 */
  value: unknown;
}>();

const result = computed(() => buildJsonView(props.value));

/** 被用户展开的容器路径。 */
const openPaths = ref<Set<string>>(new Set());

function pathKey(line: JsonLine): string {
  return line.path.map((p) => String(p)).join('/');
}

function isOpen(line: JsonLine): boolean {
  const key = pathKey(line);
  if (openPaths.value.has(key)) return true;
  // 未手动展开时：深度不超过阈值就展开
  return line.depth < JSON_COLLAPSE_DEPTH;
}

function toggle(line: JsonLine): void {
  const key = pathKey(line);
  const next = new Set(openPaths.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  openPaths.value = next;
}

/**
 * 实际要显示的行。
 *
 * 〔为什么要过滤而不是 CSS 隐藏〕因为深层折叠要**隐藏整段子行**，
 * 用 CSS 做不到（行之间不是父子 DOM 结构，是平铺的列表）。
 * 所以在这里按"最近一个未展开的祖先"过滤。
 */
const visibleLines = computed(() => {
  const out: JsonLine[] = [];
  /** 当前处于"被折叠祖先"之下的路径前缀栈。 */
  let hiddenUnder: string | null = null;
  for (const line of result.value.lines) {
    const key = pathKey(line);
    if (hiddenUnder !== null) {
      // 还在隐藏范围内？
      if (hiddenUnder === '' || key === hiddenUnder || key.startsWith(hiddenUnder + '/')) {
        continue;
      }
      hiddenUnder = null;
    }
    out.push(line);
    // 这一行是可折叠容器且未展开 → 后面的子行都藏起来
    if (line.collapsible && !isOpen(line)) {
      hiddenUnder = key;
    }
  }
  return out;
});

/** 复制原始 JSON（§6.8：复制原文，不是渲染结果）。 */
async function copyJson(): Promise<void> {
  try {
    await navigator.clipboard.writeText(jsonViewToText(props.value));
    copied.value = true;
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.value = false;
    }, 1400);
  } catch {
    window.alert('这个环境不允许访问剪贴板，请手动选中复制。');
  }
}
const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | null = null;

/** token 类型 → 类名。 */
function kindClass(kind: string): string {
  return 'j-' + kind;
}

/** 缩进样式。 */
function indentStyle(depth: number): Record<string, string> {
  return { paddingLeft: `${depth * 1.4}em` };
}
</script>

<template>
  <!-- 循环引用 / 解析失败 → 降级纯文本（§6.1 / §10） -->
  <div v-if="result.degraded !== null" class="md-json-degraded">
    <span class="md-json-note">
      {{ result.degraded === 'circular' ? '无法结构化（含循环引用），按原文显示' : '无法解析，按原文显示' }}
    </span>
    <pre class="md-json-raw">{{ jsonViewToText(props.value) }}</pre>
  </div>

  <figure v-else class="md-json">
    <div class="md-json-head">
      <span class="md-json-meta">
        {{ result.totalNodes }} 个值{{ result.truncated ? '（已截断）' : '' }}
      </span>
      <button type="button" class="md-json-copy" @click="copyJson">
        {{ copied ? '已复制' : '复制' }}
      </button>
    </div>

    <ol class="md-json-lines">
      <li
        v-for="(line, li) in visibleLines"
        :key="li"
        class="md-json-line"
        :style="indentStyle(line.depth)"
      >
        <button
          v-if="line.collapsible"
          type="button"
          class="md-json-toggle"
          :aria-expanded="isOpen(line)"
          @click="toggle(line)"
        >
          {{ isOpen(line) ? '▾' : '▸' }}
        </button>
        <span v-else class="md-json-gap" aria-hidden="true" />

        <!-- ★ token 走插值，Vue 默认转义 -->
        <span v-for="(tok, ti) in line.tokens" :key="ti" :class="kindClass(tok.kind)">{{ tok.text }}</span>

        <!-- 折叠时显示子项数（§6.1：`{…}` / `[…]` 与子项数） -->
        <span v-if="line.collapsible && !isOpen(line)" class="md-json-count">
          … {{ line.childCount }} 项
        </span>
      </li>
    </ol>

    <div v-if="result.truncated" class="md-json-more">
      超过 500 个值，后面的未显示（点击上方「复制」可取完整内容）
    </div>
  </figure>
</template>

<style scoped>
.md-json {
  margin: 0.4em 0 0.6em;
  border: 1px solid rgba(60, 68, 80, 0.1);
  border-radius: 7px;
  background: rgba(38, 46, 54, 0.035);
  overflow: hidden;
}
.md-json-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 9px;
  border-bottom: 1px solid rgba(60, 68, 80, 0.08);
}
.md-json-meta {
  font-size: 0.74em;
  color: #6b7684;
}
.md-json-copy {
  border: 0;
  background: transparent;
  padding: 2px 6px;
  border-radius: 5px;
  font-size: 0.74em;
  color: #2f6f9f;
  cursor: pointer;
}
.md-json-copy:hover {
  background: rgba(47, 111, 159, 0.1);
}
.md-json-lines {
  list-style: none;
  margin: 0;
  padding: 6px 9px;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.88em;
  line-height: 1.6;
}
.md-json-line {
  display: flex;
  align-items: baseline;
  gap: 3px;
  white-space: pre;
}
.md-json-toggle {
  flex: 0 0 auto;
  width: 1em;
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: #8a94a0;
  cursor: pointer;
  line-height: 1;
}
.md-json-toggle:hover {
  color: #2f6f9f;
}
.md-json-gap {
  flex: 0 0 auto;
  width: 1em;
}
.md-json-count {
  color: #93a0ac;
  font-style: italic;
}
.md-json-more {
  padding: 4px 9px;
  font-size: 0.74em;
  color: #8a5a00;
  border-top: 1px solid rgba(60, 68, 80, 0.08);
}
.md-json-degraded {
  margin: 0.4em 0 0.6em;
}
.md-json-note {
  display: block;
  margin-bottom: 4px;
  font-size: 0.76em;
  color: #8a5a00;
}
.md-json-raw {
  margin: 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: rgba(38, 46, 54, 0.055);
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.86em;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* 五类着色（§6.1） */
.j-key {
  color: #2f6f9f;
}
.j-string {
  color: #147a4a;
}
.j-number {
  color: #b4560f;
}
.j-boolean {
  color: #8a3fbf;
}
.j-null {
  color: #93a0ac;
}
.j-punct {
  color: #6b7684;
}
.j-note {
  color: #93a0ac;
  font-style: italic;
}
</style>
