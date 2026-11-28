<script setup lang="ts">
/**
 * 附件渲染（R5）。
 *
 * ══════════════════════════════════════════════════
 * 依据 `docs/render-design.md §6.4`
 * ══════════════════════════════════════════════════
 *
 *   image/*                 → 图片
 *   text/*, application/json → 可展开预览前 200 行
 *   audio/*, video/*        → 播放器（**不自动播放**）
 *   其他                     → 文件卡（名称 + 大小 + 下载）
 *
 * ══════════════════════════════════════════════════
 * ★ 三点与本项目安全模型的关系
 * ══════════════════════════════════════════════════
 *
 * ① **地址由 sha256 拼，不由 `ref.path` 拼。**
 *    `path` 是服务端给的信息，但客户端不该拿它去取文件 ——
 *    取文件的唯一凭据是哈希，且服务端还会校验会话归属。
 *
 * ② **音视频不自动播放。**
 *    自动播放会让"打开一个会话"就消耗流量与 CPU，
 *    而且声音突然响起来是明确的体验事故。
 *
 * ③ **文本预览有行数上限。**
 *    否则一个 10 万行的日志会卡死界面。
 */
import { computed, ref } from 'vue';

import type { MessageRef } from '../types/chat';

const props = defineProps<{
  refs: MessageRef[];
  /** 会话 id —— 端点要用它做归属校验。 */
  conversationId: string;
}>();

/** 预览行数上限。 */
const PREVIEW_LINES = 200;

/** 每个附件的预览状态（按 sha256 记）。 */
const openPreview = ref<Set<string>>(new Set());
const textCache = ref<Map<string, string>>(new Map());
const loadError = ref<Map<string, string>>(new Map());

function urlOf(ref_: MessageRef): string {
  // 只认哈希；路径不作为取文件凭据
  return `/api/v1/attachments/${ref_.sha256}?conversationId=${encodeURIComponent(props.conversationId)}`;
}

type Kind = 'image' | 'audio' | 'video' | 'text' | 'file';

/**
 * 按 MIME 分类。
 *
 * 〔为什么不信任 `ref.mime`〕它是发送方记录的信息，可能错。
 * 服务端返回时会**按扩展名重新判定**；这里同样以扩展名为准，
 * 两者一致才不会出现"前端按图片渲染，服务端按下载返回"的错位。
 */
function kindOf(ref_: MessageRef): Kind {
  const name = (ref_.name ?? '').toLowerCase();
  const ext = name.split('.').pop() ?? '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image';
  if (['mp3', 'wav', 'ogg'].includes(ext)) return 'audio';
  if (['mp4', 'webm', 'mov'].includes(ext)) return 'video';
  if (['txt', 'md', 'json', 'csv', 'log'].includes(ext)) return 'text';
  return 'file';
}

/** 人类可读的大小。 */
function sizeLabel(bytes: number | undefined): string {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** 展示名（缺 name 时用哈希前 8 位）。 */
function displayName(ref_: MessageRef): string {
  return ref_.name ?? `附件 ${ref_.sha256.slice(0, 8)}`;
}

/** 是否展开了这个附件的文本预览。 */
function isOpen(ref_: MessageRef): boolean {
  return openPreview.value.has(ref_.sha256);
}

/** 取文本预览（带缓存）。 */
async function toggleText(ref_: MessageRef): Promise<void> {
  const sha = ref_.sha256;
  const next = new Set(openPreview.value);
  if (next.has(sha)) {
    next.delete(sha);
    openPreview.value = next;
    return;
  }
  next.add(sha);
  openPreview.value = next;
  if (textCache.value.has(sha)) return;
  try {
    const r = await fetch(urlOf(ref_));
    if (!r.ok) throw new Error(String(r.status));
    const text = await r.text();
    const cache = new Map(textCache.value);
    cache.set(sha, text);
    textCache.value = cache;
  } catch {
    const errs = new Map(loadError.value);
    errs.set(sha, '读取失败');
    loadError.value = errs;
  }
}

/** 预览文本的前 N 行。 */
function previewOf(ref_: MessageRef): string {
  const text = textCache.value.get(ref_.sha256) ?? '';
  const lines = text.split('\n');
  return lines.slice(0, PREVIEW_LINES).join('\n');
}

/** 是否因为超出行数被截断。 */
function previewTruncated(ref_: MessageRef): boolean {
  const text = textCache.value.get(ref_.sha256) ?? '';
  return text.split('\n').length > PREVIEW_LINES;
}

/** 图片加载失败。 */
function onImageError(ref_: MessageRef): void {
  const errs = new Map(loadError.value);
  errs.set(ref_.sha256, '图片无法显示');
  loadError.value = errs;
}

const items = computed(() => props.refs ?? []);
</script>

<template>
  <ul v-if="items.length" class="att-list">
    <li v-for="item in items" :key="item.sha256" class="att-item">
      <!-- ── 图片 ── -->
      <template v-if="kindOf(item) === 'image' && !loadError.has(item.sha256)">
        <figure class="att-image">
          <img
            :src="urlOf(item)"
            :alt="displayName(item)"
            loading="lazy"
            @error="onImageError(item)"
          />
          <figcaption>{{ displayName(item) }} · {{ sizeLabel(item.size) }}</figcaption>
        </figure>
      </template>

      <!-- ── 音视频：不自动播放 ── -->
      <template v-else-if="kindOf(item) === 'audio'">
        <div class="att-player">
          <span class="att-label">{{ displayName(item) }}</span>
          <audio :src="urlOf(item)" controls preload="none" />
        </div>
      </template>
      <template v-else-if="kindOf(item) === 'video'">
        <div class="att-player">
          <span class="att-label">{{ displayName(item) }}</span>
          <video :src="urlOf(item)" controls preload="none" />
        </div>
      </template>

      <!-- ── 文本：可展开预览 ── -->
      <template v-else-if="kindOf(item) === 'text'">
        <div class="att-text">
          <button type="button" class="att-text-head" @click="toggleText(item)">
            <span class="att-label">{{ displayName(item) }}</span>
            <span class="att-size">{{ sizeLabel(item.size) }}</span>
            <span class="att-toggle">{{ isOpen(item) ? '收起' : '预览' }}</span>
          </button>
          <div v-if="isOpen(item)" class="att-text-body">
            <p v-if="loadError.has(item.sha256)" class="att-error">{{ loadError.get(item.sha256) }}</p>
            <pre v-else>{{ previewOf(item) }}</pre>
            <p v-if="previewTruncated(item)" class="att-more">只显示前 {{ PREVIEW_LINES }} 行</p>
          </div>
        </div>
      </template>

      <!-- ── 其他：文件卡 ── -->
      <template v-else>
        <a class="att-file" :href="urlOf(item)" :download="displayName(item)">
          <span class="att-file-icon" aria-hidden="true">▣</span>
          <span class="att-label">{{ displayName(item) }}</span>
          <span class="att-size">{{ sizeLabel(item.size) }}</span>
          <span class="att-download">下载</span>
        </a>
      </template>

      <p v-if="kindOf(item) === 'image' && loadError.has(item.sha256)" class="att-error">
        {{ loadError.get(item.sha256) }}
        <a :href="urlOf(item)" :download="displayName(item)">下载原文件</a>
      </p>
    </li>
  </ul>
</template>

<style scoped>
.att-list {
  list-style: none;
  margin: 6px 0 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.att-item {
  font-size: 12px;
}
.att-image {
  margin: 0;
}
.att-image img {
  max-width: 100%;
  border-radius: 6px;
  display: block;
}
.att-image figcaption {
  margin-top: 3px;
  font-size: 10px;
  color: #8a94a0;
}
.att-player {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.att-player audio,
.att-player video {
  max-width: 100%;
}
.att-label {
  color: #3c4450;
  overflow-wrap: anywhere;
}
.att-size {
  color: #8a94a0;
  font-variant-numeric: tabular-nums;
}
.att-text-head {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  border: 0;
  background: transparent;
  padding: 2px 0;
  font: inherit;
  cursor: pointer;
  text-align: left;
}
.att-toggle {
  margin-left: auto;
  color: #2f6f9f;
}
.att-text-body pre {
  margin: 4px 0 0;
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(38, 46, 54, 0.055);
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 0.9em;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.att-more {
  margin: 4px 0 0;
  font-size: 0.8em;
  color: #8a5a00;
}
.att-file {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid rgba(60, 68, 80, 0.12);
  border-radius: 7px;
  background: rgba(38, 46, 54, 0.03);
  text-decoration: none;
}
.att-file-icon {
  color: #8a94a0;
}
.att-download {
  margin-left: auto;
  color: #2f6f9f;
}
.att-error {
  margin: 4px 0 0;
  font-size: 0.85em;
  color: #b3261e;
}
</style>
