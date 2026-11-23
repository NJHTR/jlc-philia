<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { SearchItem, SearchResult } from '../types/workspace';

const props = defineProps<{
  open: boolean;
  wallpaper: string;
  modelValue: string;
  result: SearchResult | null;
  loading: boolean;
  error: string;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: string];
  close: [];
  submit: [value: string];
  select: [item: SearchItem];
}>();
const dialog = ref<HTMLElement | null>(null);
const input = ref<HTMLTextAreaElement | null>(null);
const query = computed({ get: () => props.modelValue, set: (value: string) => emit('update:modelValue', value) });
const visibleResult = computed(() => {
  const value = query.value.trim();
  return props.result && props.result.query === value ? props.result : null;
});
const hint = computed(() => {
  if (props.loading) return '正在检索工作区…';
  if (props.error) return props.error;
  if (visibleResult.value) {
    return visibleResult.value.total ? `找到 ${visibleResult.value.total} 条与“${visibleResult.value.query}”相关的内容` : `没有找到与“${visibleResult.value.query}”相关的内容`;
  }
  return '输入关键词后按 Enter 搜索，Shift + Enter 换行';
});

function fit() {
  const field = input.value;
  if (!field || !dialog.value) return;
  const canvas = fit as typeof fit & { measureCanvas?: HTMLCanvasElement };
  canvas.measureCanvas ??= document.createElement('canvas');
  const context = canvas.measureCanvas.getContext('2d');
  const style = getComputedStyle(field);
  if (context) {
    context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const longestLine = query.value.split('\n').reduce((width, line) => Math.max(width, context.measureText(line).width), 0);
    const available = Math.max(0, window.innerWidth - 32);
    const base = Math.min(520, available);
    const max = Math.max(base, Math.min(780, window.innerWidth * 0.78, available));
    dialog.value.style.setProperty('--search-dialog-width', `${query.value ? Math.min(max, Math.max(base, longestLine + 156)) : base}px`);
  }
  field.style.height = '0px';
  const maxHeight = Math.min(168, window.innerHeight * 0.26);
  field.style.height = `${Math.min(maxHeight, Math.max(29, field.scrollHeight))}px`;
  field.style.overflowY = field.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

function submit() {
  emit('submit', query.value.trim());
}

function clearQuery() {
  emit('update:modelValue', '');
  nextTick(() => {
    fit();
    input.value?.focus();
  });
}

function onKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') emit('close');
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    submit();
  }
}

watch(() => props.open, async (open) => {
  if (!open) return;
  await nextTick();
  fit();
  input.value?.focus();
  requestAnimationFrame(() => dialog.value?.classList.add('search-ready'));
});
watch(query, () => nextTick(fit));
onMounted(() => window.addEventListener('resize', fit, { passive: true }));
onBeforeUnmount(() => window.removeEventListener('resize', fit));
</script>

<template>
  <div class="search-overlay" :hidden="!open" role="presentation" @pointerdown.self="emit('close')">
    <section ref="dialog" class="search-dialog" role="dialog" aria-modal="true" aria-labelledby="search-title">
      <liquid-glass class="search-dialog-glass" mode="glass-panels" :wallpaper="wallpaper" dpr="0.75" aria-hidden="true" />
      <div class="search-dialog-content">
        <h2 id="search-title">全局搜索</h2>
        <form class="search-form" role="search" @submit.prevent="submit">
          <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m12.8 12.8 4.2 4.2" /></svg>
          <textarea ref="input" v-model="query" rows="1" autocomplete="off" placeholder="搜索消息、联系人、邮件和资料" aria-label="全局搜索关键词" @input="fit" @compositionend="fit" @keydown="onKeydown" />
          <button type="button" aria-label="清空搜索" title="清空" @click="clearQuery"><svg viewBox="0 0 20 20"><path d="m5 5 10 10M15 5 5 15" /></svg></button>
        </form>
        <p class="search-hint" :class="{ 'is-error': error }" aria-live="polite">{{ hint }}</p>

        <div v-if="loading" class="search-results is-loading" role="status">
          <span class="search-loading-bar" />
        </div>
        <div v-else-if="visibleResult?.groups.length" class="search-results">
          <section v-for="group in visibleResult.groups" :key="group.kind" class="search-result-group">
            <h3>{{ group.label }}<span>{{ group.items.length }}</span></h3>
            <button v-for="item in group.items" :key="`${group.kind}-${item.kind}-${item.id}`" type="button" class="search-result" @click="emit('select', item)">
              <span class="search-result-kind">{{ item.kind === 'conversation' ? '会话' : item.kind === 'message' ? '消息' : item.kind === 'mail' ? '邮件' : item.kind === 'person' ? '成员' : item.kind === 'project' ? '项目' : '资料' }}</span>
              <span class="search-result-copy"><strong>{{ item.title }}</strong><small>{{ item.subtitle }}</small></span>
              <span class="search-result-arrow" aria-hidden="true">›</span>
            </button>
          </section>
        </div>
      </div>
    </section>
  </div>
</template>