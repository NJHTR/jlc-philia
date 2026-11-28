<script setup lang="ts">
/**
 * 图片渲染（R6）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §6.3`
 * ══════════════════════════════════════════════════
 *
 *   · 本地附件 / 站内路径 / data:图片 → **自动加载**
 *   · 外部 URL → **占位卡 + 一键加载**（隐私：不泄露「何时看了什么」）
 *   · 加载后记住该域名（会话内），同域后续自动加载
 *   · 超过 400px 高折叠为「点击查看原图」
 *   · 失败 → 占位卡 + 错误原因
 *   · GIF 不自动播放
 *
 * ══════════════════════════════════════════════════
 * ★ 这个组件的核心职责是"不发请求"
 * ══════════════════════════════════════════════════
 *
 * 界面看起来和普通图片渲染没区别，但**外部图片在没有 `src` 之前不会发任何请求**。
 *
 * 这不是性能优化，是**隐私边界**：
 * `![](https://tracker/x.png)` 一旦自动加载，就把"谁在什么时候看了什么"
 * 告诉了第三方。所以占位卡阶段 `<img>` **根本不渲染**，
 * 只是等待用户点击后才设置 `src`。
 */
import { computed, ref } from 'vue';

import {
  classifyImage,
  shouldAutoLoad,
  imageLabel,
  shouldCollapse,
  isAnimated,
  describeLoadError,
  type ImageSource,
  type ImageLoadError,
} from '../../local/src/image-policy.js';

const props = defineProps<{
  /** 原始图片地址。 */
  src: string;
  /** alt 文本。 */
  alt: string;
  /** 会话 id（本地附件要用）。 */
  conversationId: string;
}>();

const source = computed(() => classifyImage(props.src));

/**
 * 已允许加载的外部域名（会话内）。
 *
 * 〔为什么要记域名而不是"每个链接单独点"〕
 * 同一个文档里可能有多张同域图片。每张都要点一次非常烦，
 * 而"同域"意味着**已经向那个域泄露过一次了**，再泄露几次不增加信息量。
 */
const trustedHosts = ref<Set<string>>(new Set());

/** 用户是否点了"加载图片"。 */
const manualOpen = ref(false);

/** 加载失败原因。 */
const loadError = ref<ImageLoadError | null>(null);

/** 是否已折叠（超过 400px 高）。 */
const collapsed = ref(false);

/** 是否显示原图（未折叠）。 */
const showFull = ref(false);

/** 最终的 `<img src>`：`null` 表示**不渲染 img**。 */
const resolveSrc = computed<string | null>(() => {
  const s = source.value;
  if (s.kind === 'rejected') return null;

  // 自动加载的三类
  if (shouldAutoLoad(s)) {
    if (s.kind === 'attachment') {
      return `/api/v1/attachments/${s.sha256}?conversationId=${encodeURIComponent(props.conversationId)}`;
    }
    if (s.kind === 'data') return s.url;
    if (s.kind === 'same-origin') return s.path;
  }

  // 外部：只有用户点过、或该域名已被信任时才给 src
  if (s.kind === 'external') {
    const allowed = manualOpen.value || trustedHosts.value.has(s.host);
    return allowed ? s.url : null;
  }
  return null;
});

/** 是否要显示占位卡。 */
const showPlaceholder = computed(() => {
  const s = source.value;
  if (s.kind === 'rejected') return true;
  if (s.kind !== 'external') return false;
  return !(manualOpen.value || trustedHosts.value.has(s.host));
});

/** 占位卡标题：域名 + 加密标注。 */
const placeholderTitle = computed(() => {
  const s = source.value;
  if (s.kind === 'rejected') return '这个地址不被允许加载';
  if (s.kind === 'external') {
    return s.https ? s.host : `${s.host}（非加密）`;
  }
  return '';
});

/** 标签文本（alt 缺失用 URL 末段）。 */
const label = computed(() => imageLabel(props.alt, source.value));

/** 是否是动图。 */
const animated = computed(() => isAnimated(props.src));

/** 点击占位卡。 */
function enable(): void {
  const s = source.value;
  if (s.kind === 'external') {
    const next = new Set(trustedHosts.value);
    next.add(s.host);
    trustedHosts.value = next;
  }
  manualOpen.value = true;
}

/** 图片加载完成：判断是否需要折叠。 */
function onLoad(e: Event): void {
  const img = e.target as HTMLImageElement | null;
  if (img === null) return;
  loadError.value = null;
  if (shouldCollapse(img.naturalHeight)) collapsed.value = true;
}

/** 加载失败：给出原因。 */
function onError(): void {
  // 浏览器不告诉具体原因，只能区分"有 src 但失败"
  loadError.value = 'http-error';
}

/** 展开原图。 */
function expand(): void {
  showFull.value = true;
}

/** 对外暴露：供父组件测试。 */
defineExpose({ source, resolveSrc, showPlaceholder });
</script>

<template>
  <!-- ★ 被拒绝：不渲染 img，也不给可点链接 -->
  <span v-if="source.kind === 'rejected'" class="md-img-rejected">
    [图片不可显示：{{ label }}]
  </span>

  <!-- ★ 外部占位卡：没有 src，不发请求 -->
  <span v-else-if="showPlaceholder" class="md-img-card">
    <span class="md-img-card-icon" aria-hidden="true">🖼</span>
    <span class="md-img-card-label">{{ label }}</span>
    <span class="md-img-card-host">{{ placeholderTitle }}</span>
    <button type="button" class="md-img-card-load" @click="enable">加载图片</button>
    <span class="md-img-card-note">不加载就不会向该网站暴露你读过这条消息</span>
  </span>

  <!-- 加载失败 -->
  <span v-else-if="loadError !== null" class="md-img-card">
    <span class="md-img-card-label">{{ label }}</span>
    <span class="md-img-card-error">{{ describeLoadError(loadError) }}</span>
    <button type="button" class="md-img-card-load" @click="loadError = null; enable()">重试</button>
  </span>

  <!-- ★ 真正渲染 -->
  <figure v-else-if="resolveSrc !== null" class="md-img">
    <img
      :src="resolveSrc"
      :alt="alt"
      loading="lazy"
      decoding="async"
      @load="onLoad"
      @error="onError"
    />
    <figcaption v-if="alt.trim() !== ''">{{ alt }}</figcaption>

    <!-- 超过 400px 高：折叠为"点击查看原图"（§6.3） -->
    <div v-if="collapsed && !showFull" class="md-img-collapse">
      <span>这张图较高（{{ animated ? '动图，' : '' }}已折叠）</span>
      <button type="button" @click="expand">查看原图</button>
    </div>
    <div v-else-if="animated" class="md-img-animated">
      <span>{{ label }}（动图）</span>
    </div>
  </figure>
</template>

<style scoped>
.md-img {
  margin: 0.4em 0;
}
.md-img img {
  max-width: 100%;
  border-radius: 6px;
  display: block;
}
.md-img figcaption {
  margin-top: 3px;
  font-size: 0.82em;
  color: #8a94a0;
}
/* 折叠态：只显示一条窄带，不显示整张高图 */
.md-img img[data-collapsed='true'] {
  max-height: 120px;
  object-fit: cover;
}
.md-img-collapse {
  display: flex;
  gap: 8px;
  align-items: baseline;
  margin-top: 4px;
  font-size: 0.8em;
  color: #8a5a00;
}
.md-img-collapse button {
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: #2f6f9f;
  cursor: pointer;
  text-decoration: underline;
}
.md-img-animated {
  margin-top: 3px;
  font-size: 0.8em;
  color: #6b7684;
}

/* ★ 占位卡：不是图片，是一个说明块 */
.md-img-card {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  padding: 6px 9px;
  border: 1px dashed rgba(60, 68, 80, 0.28);
  border-radius: 7px;
  background: rgba(38, 46, 54, 0.025);
  font-size: 0.86em;
}
.md-img-card-icon {
  color: #8a94a0;
}
.md-img-card-label {
  color: #3c4450;
  overflow-wrap: anywhere;
}
.md-img-card-host {
  color: #6b7684;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.9em;
}
.md-img-card-load {
  border: 1px solid rgba(47, 111, 159, 0.28);
  border-radius: 5px;
  background: rgba(47, 111, 159, 0.07);
  padding: 1px 8px;
  font: inherit;
  color: #2f6f9f;
  cursor: pointer;
}
.md-img-card-load:hover {
  background: rgba(47, 111, 159, 0.14);
}
.md-img-card-note {
  flex: 1 1 100%;
  font-size: 0.78em;
  color: #8a94a0;
}
.md-img-card-error {
  color: #b3261e;
}
.md-img-rejected {
  color: #b3261e;
  font-size: 0.86em;
}
</style>
