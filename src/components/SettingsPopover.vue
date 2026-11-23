<script setup lang="ts">
import { onMounted, ref, watch } from 'vue';
import type { AssetKey, BackgroundPlacement, RouteName } from '../types/app';
import { assetOptions } from '../data/assets';

const props = defineProps<{ open: boolean; view: RouteName; placement: BackgroundPlacement; asset: AssetKey; playback: boolean; intensity: number }>();
const emit = defineEmits<{ close: []; navigate: [name: RouteName]; placement: [value: BackgroundPlacement]; asset: [value: AssetKey]; playback: [value: boolean]; intensity: [value: number] }>();
const slider = ref<HTMLElement | null>(null);
const intensityMax = 55;
const wallpaper = () => assetOptions[props.asset].poster;

function setSlider(value: number) {
  const element = slider.value as (HTMLElement & { setState?: (patch: object) => void }) | null;
  element?.setState?.({ sliderValue: value / intensityMax * 100 });
}

function onSliderChange(event: Event) {
  const value = (event as CustomEvent<{ sliderValue?: number }>).detail.sliderValue;
  if (typeof value === 'number') emit('intensity', value / 100 * intensityMax);
}

function onSliderKeydown(event: KeyboardEvent) {
  const step = event.shiftKey ? 5 : 1;
  const changes: Record<string, number> = { ArrowLeft: -step, ArrowDown: -step, ArrowRight: step, ArrowUp: step, PageDown: -5, PageUp: 5 };
  if (event.key === 'Home') { event.preventDefault(); emit('intensity', 0); return; }
  if (event.key === 'End') { event.preventDefault(); emit('intensity', intensityMax); return; }
  const delta = changes[event.key];
  if (delta === undefined) return;
  event.preventDefault();
  emit('intensity', props.intensity + delta);
}

onMounted(async () => {
  await customElements.whenDefined('liquid-glass');
  setSlider(props.intensity);
});
watch(() => props.intensity, setSlider);
</script>

<template>
  <aside class="settings-popover" :hidden="!open" aria-labelledby="settings-title">
    <div class="settings-head"><div><h2 id="settings-title">界面与动态背景</h2><p>模块、背景位置、素材和播放控制</p></div><button type="button" class="settings-close" aria-label="关闭设置" @click="emit('close')"><svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="m5 5 10 10M15 5 5 15" /></svg></button></div>
    <section class="controls" aria-label="界面设置">
      <div class="control-group"><span class="control-label">模块</span><div class="segmented"><button v-for="item in [{ key: 'messages', label: '消息' }, { key: 'workbench', label: '工作台' }, { key: 'mail', label: '邮件' }] as const" :key="item.key" type="button" :aria-pressed="view === item.key" @click="emit('navigate', item.key)">{{ item.label }}</button></div></div>
      <div class="control-group"><span class="control-label">背景位置</span><div class="segmented"><button v-for="item in [{ key: 'full', label: '应用底层' }, { key: 'hero', label: '欢迎区底层' }, { key: 'off', label: '关闭' }] as const" :key="item.key" type="button" :aria-pressed="placement === item.key" @click="emit('placement', item.key)">{{ item.label }}</button></div></div>
      <div class="control-group range-control"><div class="range-heading"><span class="control-label" id="opacity-label">背景强度</span><output class="range-value">{{ intensity }}%</output></div><liquid-glass id="intensity-glass" ref="slider" class="intensity-glass" mode="single-slider" transparent-background :wallpaper="wallpaper()" dpr="1" role="slider" tabindex="0" aria-labelledby="opacity-label" aria-valuemin="0" :aria-valuemax="intensityMax" :aria-valuenow="intensity" :aria-valuetext="`${intensity}%`" @lg-statechange="onSliderChange" @keydown="onSliderKeydown" /></div>
      <div class="control-group"><span class="control-label">动态素材</span><div class="segmented"><button v-for="asset in assetOptions" :key="asset.key" type="button" :aria-pressed="props.asset === asset.key" @click="emit('asset', asset.key)">{{ asset.label }}</button></div></div>
      <div class="control-group"><span class="control-label">播放</span><div class="segmented"><button type="button" :aria-pressed="playback" @click="emit('playback', true)">动态</button><button type="button" :aria-pressed="!playback" @click="emit('playback', false)">静帧</button></div></div>
    </section>
  </aside>
</template>
