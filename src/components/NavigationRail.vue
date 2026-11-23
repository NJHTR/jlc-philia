<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { RouteName } from '../types/app';

const props = defineProps<{ current: RouteName; wallpaper: string }>();
const emit = defineEmits<{ navigate: [name: RouteName] }>();
const glass = ref<HTMLElement | null>(null);
const orientation = ref(matchMedia('(max-width: 560px)').matches ? 'horizontal' : 'vertical');
const items: { name: RouteName; label: string; icon: string }[] = [
  { name: 'messages', label: '消息', icon: 'M20 14a2 2 0 0 1-2 2h-7l-4 4v-4H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2z' },
  { name: 'mail', label: '邮件', icon: 'M3 5h18v14H3z M4 7l8 6 8-6' },
  { name: 'workbench', label: '工作台', icon: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z' },
];
const indexByName: Record<RouteName, number> = { messages: 0, mail: 1, workbench: 2 };

function setGlassIndex(index: number) {
  const element = glass.value as (HTMLElement & { setState?: (patch: object) => void }) | null;
  element?.setState?.({ selectedTab: index });
}

function updateOrientation() {
  orientation.value = matchMedia('(max-width: 560px)').matches ? 'horizontal' : 'vertical';
}

onMounted(async () => {
  window.addEventListener('resize', updateOrientation, { passive: true });
  await customElements.whenDefined('liquid-glass');
  const element = glass.value as (HTMLElement & { setTabs?: (tabs: object[][]) => void }) | null;
  element?.setTabs?.([[{ icon: '', label: '' }, { icon: '', label: '' }, { icon: '', label: '' }]]);
  setGlassIndex(indexByName[props.current]);
  glass.value?.addEventListener('lg-statechange', (event) => {
    const index = (event as CustomEvent<{ selectedTab?: number }>).detail.selectedTab;
    if (typeof index !== 'number') return;
    const selected = items[index];
    if (selected && selected.name !== props.current) emit('navigate', selected.name);
  });
});

onBeforeUnmount(() => window.removeEventListener('resize', updateOrientation));

watch(() => props.current, async (current) => {
  await nextTick();
  setGlassIndex(indexByName[current]);
});
watch(() => props.wallpaper, (wallpaper) => glass.value?.setAttribute('wallpaper', wallpaper));
</script>

<template>
  <nav class="rail" aria-label="主导航" role="tablist" aria-orientation="vertical">
    <liquid-glass ref="glass" class="rail-glass" mode="single-bottom-tabs" :orientation="orientation" :wallpaper="wallpaper" dpr="1.5" aria-hidden="true" />
    <div class="rail-items"><button v-for="item in items" :key="item.name" type="button" class="rail-item" :class="{ active: current === item.name }" role="tab" :aria-label="item.label" :aria-selected="current === item.name" :tabindex="current === item.name ? 0 : -1" @click="emit('navigate', item.name)"><svg viewBox="0 0 24 24"><path :d="item.icon" /></svg><span>{{ item.label }}</span></button></div>
  </nav>
</template>
