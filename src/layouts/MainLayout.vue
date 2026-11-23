<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { RouterView, useRoute, useRouter } from 'vue-router';
import AppTopbar from '../components/AppTopbar.vue';
import NavigationRail from '../components/NavigationRail.vue';
import NotificationPopover from '../components/NotificationPopover.vue';
import SearchOverlay from '../components/SearchOverlay.vue';
import SettingsPopover from '../components/SettingsPopover.vue';
import { logout as logoutSession } from '../api/auth';
import { getUnreadNotificationCount, searchWorkspace } from '../api/workspace';
import { authState, clearAuthState } from '../auth/session';
import { assetOptions } from '../data/assets';
import type { AssetKey, BackgroundPlacement, LiquidGlassElement, RouteName } from '../types/app';
import type { SearchItem, SearchResult } from '../types/workspace';

const route = useRoute();
const router = useRouter();
const stage = ref<HTMLElement | null>(null);
const stageBg = ref<HTMLElement | null>(null);
const appShell = ref<HTMLElement | null>(null);
const appGlassSurfaces = ref<LiquidGlassElement | null>(null);
const searchOpen = ref(false);
const settingsOpen = ref(false);
const notificationsOpen = ref(false);
const globalSearch = ref('');
const notificationUnread = ref(0);
const searchResult = ref<SearchResult | null>(null);
const searchLoading = ref(false);
const searchError = ref('');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const ui = reactive({ asset: 'wave' as AssetKey, placement: (reducedMotion ? 'off' : 'full') as BackgroundPlacement, playback: !reducedMotion, intensity: 32 });
const isStandalone = computed(() => route.name === 'module');
const currentView = computed<RouteName>(() => route.name === 'messages' || route.name === 'mail' ? route.name : 'workbench');
const currentWallpaper = computed(() => assetOptions[ui.asset].poster);
const currentUserName = computed(() => authState.user?.displayName || '用户');
const currentUserId = computed(() => authState.user?.id ?? null);
const isAuthenticated = computed(() => authState.status === 'authenticated');
const intensityMax = 55;
let video: HTMLVideoElement | null = null;
let resizeObserver: ResizeObserver | null = null;
let glassReadyTimer = 0;
let composerGlassRefreshTimer = 0;
let lastGlassFrameAt = 0;
let glassSurfaceLayoutKey = '';
let searchGlassLayoutKey = '';
let videoFrameRequest = 0;
let disposed = false;
let searchSequence = 0;
const backdropCanvases = new WeakMap<HTMLElement, HTMLCanvasElement>();
const backdropContexts = new WeakMap<HTMLElement, CanvasRenderingContext2D>();

function navigateTo(name: RouteName) {
  void router.push({ name });
}

function navigateTarget(view: string, targetId?: number | null) {
  searchOpen.value = false;
  settingsOpen.value = false;
  notificationsOpen.value = false;
  if (view === 'messages') {
    void router.push({ name: 'messages', query: targetId ? { conversation: String(targetId) } : {} });
    return;
  }
  if (view === 'mail') {
    void router.push({ name: 'mail', query: targetId ? { mail: String(targetId) } : {} });
    return;
  }
  if (view === 'workbench') {
    void router.push({ name: 'workbench' });
    return;
  }
  void router.push({ name: 'module', params: { moduleId: view } });
}

function goToLogin() {
  void router.push({ name: 'login', query: { redirect: route.fullPath } });
}

function onSessionExpired() {
  if (route.meta.requiresAuth) {
    void router.replace({ name: 'login', query: { redirect: route.fullPath } });
  }
}

async function signOut() {
  searchOpen.value = false;
  settingsOpen.value = false;
  notificationsOpen.value = false;
  try {
    await logoutSession();
  } finally {
    clearAuthState();
    notificationUnread.value = 0;
    await router.replace({ name: 'workbench' });
  }
}

async function refreshNotificationUnread() {
  if (!isAuthenticated.value) {
    notificationUnread.value = 0;
    return;
  }
  try {
    const result = await getUnreadNotificationCount();
    notificationUnread.value = result.count;
  } catch {
    notificationUnread.value = 0;
  }
}

async function runSearch(value: string) {
  const normalized = value.trim();
  if (!normalized) {
    searchResult.value = null;
    searchError.value = '';
    searchLoading.value = false;
    return;
  }
  const sequence = ++searchSequence;
  searchLoading.value = true;
  searchError.value = '';
  try {
    const result = await searchWorkspace(normalized);
    if (sequence === searchSequence) searchResult.value = result;
  } catch (cause) {
    if (sequence === searchSequence) {
      searchResult.value = null;
      searchError.value = cause instanceof Error ? cause.message : '搜索暂时不可用。';
    }
  } finally {
    if (sequence === searchSequence) searchLoading.value = false;
  }
}

function selectSearchResult(item: SearchItem) {
  navigateTarget(item.view, item.targetId);
}

function selectAsset(key: AssetKey) {
  ui.asset = key;
  const asset = assetOptions[key];
  const player = video;
  if (!player) return;
  player.src = asset.src;
  player.poster = asset.poster;
  appGlassSurfaces.value?.setAttribute('wallpaper', asset.poster);
  document.querySelector('.rail-glass')?.setAttribute('wallpaper', asset.poster);
  document.querySelector('.search-dialog-glass')?.setAttribute('wallpaper', asset.poster);
  document.querySelector('#intensity-glass')?.setAttribute('wallpaper', asset.poster);
  player.load();
  updateVideoTarget();
  requestAnimationFrame(syncGlassVideoFrame);
}

function updateVideoTarget() {
  const player = video;
  const background = stageBg.value;
  if (!player || !background) return;
  if (ui.placement === 'off' || (ui.placement === 'hero' && currentView.value !== 'workbench') || isStandalone.value) {
    player.pause();
    player.remove();
    background.style.backgroundImage = 'none';
    return;
  }
  const target = ui.placement === 'hero' ? document.querySelector<HTMLElement>('#workbench-hero') : background;
  if (!target) {
    player.pause();
    player.remove();
    return;
  }
  if (player.parentElement !== target) target.append(player);
  if (ui.playback) void player.play().catch(() => {});
  else player.pause();
}

function getGlassTargets() {
  return [...document.querySelectorAll<HTMLElement>('.app-glass-surfaces, .rail-glass, .search-dialog-glass, #intensity-glass')];
}

function syncGlassVideoFrame() {
  const player = video;
  const hasVideoFrame = Boolean(player && player.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && player.parentElement && player.videoWidth && player.videoHeight);
  const videoRect = hasVideoFrame ? player!.getBoundingClientRect() : null;
  const scale = videoRect && player ? Math.max(videoRect.width / player.videoWidth, videoRect.height / player.videoHeight) : 1;
  const renderedWidth = player ? player.videoWidth * scale : 0;
  const renderedHeight = player ? player.videoHeight * scale : 0;
  const cropX = videoRect ? (renderedWidth - videoRect.width) / 2 : 0;
  const cropY = videoRect ? (renderedHeight - videoRect.height) / 2 : 0;
  const videoOpacity = player ? Number.parseFloat(getComputedStyle(player).opacity) || 0 : 0;
  const videoFilter = player ? getComputedStyle(player).filter : 'none';

  getGlassTargets().forEach((target) => {
    if (!target.isConnected || (target.matches('.search-dialog-glass') && !searchOpen.value) || (target.id === 'intensity-glass' && !settingsOpen.value)) return;
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const pixelRatio = window.devicePixelRatio || 1;
    const resolution = target.matches('.app-glass-surfaces') ? Math.min(pixelRatio, 1.25) : Math.min(pixelRatio, 1.5);
    const width = Math.max(2, Math.round(rect.width * resolution));
    const height = Math.max(2, Math.round(rect.height * resolution));
    let canvas = backdropCanvases.get(target);
    if (!canvas) {
      canvas = document.createElement('canvas');
      backdropCanvases.set(target, canvas);
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) return;
      backdropContexts.set(target, context);
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = backdropContexts.get(target);
    if (!context) return;
    context.fillStyle = stage.value ? getComputedStyle(stage.value).backgroundColor : '#dfe9f1';
    context.fillRect(0, 0, width, height);
    const popup = target.id === 'intensity-glass' ? target.closest<HTMLElement>('.settings-popover') : null;
    const popupStyle = popup ? getComputedStyle(popup) : null;
    if (videoRect && player && ui.placement !== 'off') {
      const left = Math.max(rect.left, videoRect.left);
      const top = Math.max(rect.top, videoRect.top);
      const right = Math.min(rect.right, videoRect.right);
      const bottom = Math.min(rect.bottom, videoRect.bottom);
      if (right > left && bottom > top) {
        const sourceX = (left - videoRect.left + cropX) / scale;
        const sourceY = (top - videoRect.top + cropY) / scale;
        const sourceWidth = (right - left) / scale;
        const sourceHeight = (bottom - top) / scale;
        const destX = (left - rect.left) / rect.width * width;
        const destY = (top - rect.top) / rect.height * height;
        const destWidth = (right - left) / rect.width * width;
        const destHeight = (bottom - top) / rect.height * height;
        const popupFilter = popupStyle?.backdropFilter ?? 'none';
        const scaledPopupFilter = popupFilter.replace(/blur\(([\d.]+)px\)/g, (_match, value: string) => `blur(${Number(value) * resolution}px)`);
        context.globalAlpha = videoOpacity;
        context.filter = `${videoFilter} ${scaledPopupFilter}`.trim();
        context.drawImage(player, sourceX, sourceY, sourceWidth, sourceHeight, destX, destY, destWidth, destHeight);
        context.globalAlpha = 1;
        context.filter = 'none';
      }
    }
    if (popupStyle) {
      context.fillStyle = popupStyle.backgroundColor;
      context.fillRect(0, 0, width, height);
    }
    (target as LiquidGlassElement).setWallpaperSource?.(canvas);
  });
  scheduleGlassReveal();
}

function scheduleGlassReveal() {
  if (document.documentElement.classList.contains('glass-ready') || glassReadyTimer) return;
  glassReadyTimer = window.setTimeout(() => {
    document.documentElement.classList.add('glass-ready');
    glassReadyTimer = 0;
  }, 120);
}

function scheduleGlassVideoFrames() {
  if (!video || video.paused || video.ended || !video.requestVideoFrameCallback || disposed) return;
  videoFrameRequest = video.requestVideoFrameCallback((now) => {
    if (now - lastGlassFrameAt >= 100) {
      lastGlassFrameAt = now;
      syncGlassVideoFrame();
    }
    scheduleGlassVideoFrames();
  });
}

function refreshGlassSurfaces() {
  const glass = appGlassSurfaces.value;
  if (!glass?.setSurfaces || !glass.isConnected) return;
  const layerRect = glass.getBoundingClientRect();
  const selectors = ['.search-trigger', '.chat-list', '.search-small', '.composer', '.workbench-hero', '.hero-date', '.app-tile', '.announcement article', '.mail-folders', '.mail-list'];
  const surfaces: Record<string, unknown>[] = [];
  const maskRects: { x: number; y: number; w: number; h: number; radius: number; leftOnly: boolean }[] = [];
  selectors.forEach((selector) => document.querySelectorAll<HTMLElement>(selector).forEach((element) => {
    if (!element.getClientRects().length) return;
    const rect = element.getBoundingClientRect();
    const local = { x: rect.left - layerRect.left, y: rect.top - layerRect.top, w: rect.width, h: rect.height };
    const leftEdgePanel = selector === '.chat-list' || selector === '.mail-folders';
    const radius = selector === '.search-trigger' ? rect.width / 2 : leftEdgePanel || selector === '.mail-list' ? 0 : selector === '.search-small' ? 9 : selector === '.workbench-hero' ? 16 : selector === '.app-tile' || selector === '.announcement article' ? 12 : selector === '.hero-date' ? 10 : 7;
    const maskRadius = leftEdgePanel ? Math.max(0, Math.min(24, Number.parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0)) : radius;
    surfaces.push({ id: `surface-${surfaces.length}`, radius, refractionHeight: 14, refractionAmount: -17, blurRadius: 1.25, saturation: 0.68, surfaceColor: [1, 1, 1, 0.16], rect: local });
    maskRects.push({ ...local, radius: maskRadius, leftOnly: leftEdgePanel });
  }));
  const width = Math.max(1, Math.ceil(layerRect.width));
  const height = Math.max(1, Math.ceil(layerRect.height));
  const paths = maskRects.map(({ x, y, w, h, radius, leftOnly }) => {
    if (!leftOnly || radius <= 0) return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${radius}" fill="white"/>`;
    const r = Math.min(radius, w / 2, h / 2);
    return `<path d="M ${x + r} ${y} H ${x + w} V ${y + h} H ${x + r} A ${r} ${r} 0 0 1 ${x} ${y + h - r} V ${y + r} A ${r} ${r} 0 0 1 ${x + r} ${y} Z" fill="white"/>`;
  }).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${paths}</svg>`;
  const mask = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  const key = JSON.stringify({ width, height, surfaces, maskRects });
  if (key === glassSurfaceLayoutKey) return;
  glassSurfaceLayoutKey = key;
  glass.setSurfaces(surfaces);
  glass.style.setProperty('--glass-mask', mask);
}

function refreshSearchGlass() {
  const glass = document.querySelector<HTMLElement>('.search-dialog-glass') as LiquidGlassElement | null;
  if (!glass?.setSurfaces) return;
  const width = glass.clientWidth;
  const height = glass.clientHeight;
  const key = `${width}:${height}`;
  if (!width || !height || key === searchGlassLayoutKey) return;
  searchGlassLayoutKey = key;
  glass.setSurfaces([{ id: 'search-panel', rect: { x: 1, y: 1, w: width - 2, h: height - 2 }, radius: 18, refractionHeight: 13, refractionAmount: -16, blurRadius: 1.3, saturation: 0.82, surfaceColor: [1, 1, 1, 0.2] }]);
}

function scheduleComposerGlassRefresh() {
  window.clearTimeout(composerGlassRefreshTimer);
  composerGlassRefreshTimer = window.setTimeout(refreshGlassSurfaces, 120);
}

function setPlacement(value: BackgroundPlacement) {
  ui.placement = value;
  updateVideoTarget();
  requestAnimationFrame(syncGlassVideoFrame);
}

function setPlayback(value: boolean) {
  ui.playback = value;
  if (video && value) void video.play().catch(() => {});
  else video?.pause();
  requestAnimationFrame(syncGlassVideoFrame);
}

function setIntensity(value: number) {
  ui.intensity = Math.max(0, Math.min(intensityMax, Math.round(value)));
  video?.style.setProperty('--backdrop-opacity', String(ui.intensity / 100));
  requestAnimationFrame(syncGlassVideoFrame);
}

function closeSearch() { searchOpen.value = false; }
function closeSettings(restoreFocus = false) {
  settingsOpen.value = false;
  if (restoreFocus) document.querySelector<HTMLButtonElement>('.settings-trigger')?.focus();
}
function closeNotifications() { notificationsOpen.value = false; }

function toggleSearch() {
  const opening = !searchOpen.value;
  settingsOpen.value = false;
  notificationsOpen.value = false;
  searchOpen.value = opening;
  if (opening) nextTick(() => { refreshSearchGlass(); syncGlassVideoFrame(); });
  else document.querySelector<HTMLButtonElement>('#search-trigger')?.focus();
}

function toggleSettings() {
  const opening = !settingsOpen.value;
  searchOpen.value = false;
  notificationsOpen.value = false;
  settingsOpen.value = opening;
  if (opening) nextTick(syncGlassVideoFrame);
}

function toggleNotifications() {
  const opening = !notificationsOpen.value;
  searchOpen.value = false;
  settingsOpen.value = false;
  notificationsOpen.value = opening;
}

function onOutsidePointer(event: PointerEvent) {
  if (!(event.target instanceof Element)) return;
  const target = event.target;
  if (searchOpen.value && !target.closest('.search-dialog') && !target.closest('#search-trigger')) closeSearch();
  if (settingsOpen.value && !target.closest('.settings-popover') && !target.closest('.settings-trigger')) closeSettings();
  if (notificationsOpen.value && !target.closest('.notification-popover') && !target.closest('#notification-trigger')) closeNotifications();
}

function onGlobalKeydown(event: KeyboardEvent) {
  if (event.key !== 'Escape') return;
  if (searchOpen.value) { event.preventDefault(); closeSearch(); document.querySelector<HTMLButtonElement>('#search-trigger')?.focus(); }
  else if (settingsOpen.value) { event.preventDefault(); closeSettings(true); }
  else if (notificationsOpen.value) { event.preventDefault(); closeNotifications(); document.querySelector<HTMLButtonElement>('#notification-trigger')?.focus(); }
}

function onResize() {
  requestAnimationFrame(syncGlassVideoFrame);
  requestAnimationFrame(refreshGlassSurfaces);
}

function onVideoError() { scheduleGlassReveal(); }
function onVideoLoaded() { syncGlassVideoFrame(); }

watch(() => route.fullPath, async () => {
  await nextTick();
  updateVideoTarget();
  glassSurfaceLayoutKey = '';
  requestAnimationFrame(refreshGlassSurfaces);
  requestAnimationFrame(syncGlassVideoFrame);
});
watch(() => ui.placement, () => { stage.value?.setAttribute('data-placement', ui.placement); });
watch(globalSearch, (value) => {
  if (!value.trim()) {
    searchResult.value = null;
    searchError.value = '';
    searchLoading.value = false;
  } else if (searchResult.value && searchResult.value.query !== value.trim()) {
    searchResult.value = null;
  }
});
watch(isAuthenticated, (authenticated) => {
  if (authenticated) void refreshNotificationUnread();
  else notificationUnread.value = 0;
});
watch(searchOpen, async (open) => {
  await nextTick();
  if (open) {
    refreshSearchGlass();
    syncGlassVideoFrame();
  }
});

onMounted(async () => {
  void refreshNotificationUnread();
  video = document.createElement('video');
  video.className = 'backdrop-video';
  video.muted = true;
  video.loop = true;
  video.autoplay = true;
  video.playsInline = true;
  video.preload = 'metadata';
  video.addEventListener('loadeddata', onVideoLoaded);
  video.addEventListener('play', scheduleGlassVideoFrames);
  video.addEventListener('error', onVideoError);
  selectAsset(ui.asset);
  document.addEventListener('pointerdown', onOutsidePointer, true);
  document.addEventListener('keydown', onGlobalKeydown);
  window.addEventListener('im:session-expired', onSessionExpired);
  window.addEventListener('resize', onResize, { passive: true });
  await customElements.whenDefined('liquid-glass');
  if (disposed) return;
  refreshGlassSurfaces();
  if (ui.placement === 'off' || video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) scheduleGlassReveal();
  resizeObserver = new ResizeObserver(() => {
    refreshGlassSurfaces();
    syncGlassVideoFrame();
  });
  if (appShell.value) resizeObserver.observe(appShell.value);
  const appBody = appShell.value?.querySelector('.app-body');
  if (appBody) resizeObserver.observe(appBody);
  document.querySelectorAll<HTMLElement>('.search-small, .composer, .workbench-hero, .hero-date, .app-tile, .announcement article, .chat-list, .mail-folders, .mail-list').forEach((element) => resizeObserver?.observe(element));
  document.querySelector('.workbench-view')?.addEventListener('scroll', refreshGlassSurfaces, { passive: true });
});

onBeforeUnmount(() => {
  disposed = true;
  resizeObserver?.disconnect();
  resizeObserver = null;
  window.clearTimeout(glassReadyTimer);
  window.clearTimeout(composerGlassRefreshTimer);
  document.removeEventListener('pointerdown', onOutsidePointer, true);
  document.removeEventListener('keydown', onGlobalKeydown);
  window.removeEventListener('im:session-expired', onSessionExpired);
  window.removeEventListener('resize', onResize);
  if (video) {
    if (videoFrameRequest && video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(videoFrameRequest);
    video.removeEventListener('loadeddata', onVideoLoaded);
    video.removeEventListener('play', scheduleGlassVideoFrames);
    video.removeEventListener('error', onVideoError);
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.remove();
    video = null;
  }
  document.documentElement.classList.remove('glass-ready');
});
</script>

<template>
  <main class="page">
    <section ref="stage" class="stage" :data-placement="ui.placement">
      <div ref="stageBg" class="stage-bg" />
      <div ref="appShell" class="app-shell" :class="{ 'search-open': searchOpen, 'is-standalone': isStandalone }">
        <liquid-glass ref="appGlassSurfaces" class="app-glass-surfaces" mode="glass-panels" :wallpaper="currentWallpaper" dpr="1.25" aria-hidden="true" />
        <AppTopbar v-if="!isStandalone" :search-open="searchOpen" :notifications-open="notificationsOpen" :settings-open="settingsOpen" :user-name="currentUserName" :user-id="currentUserId" :authenticated="isAuthenticated" :unread-notifications="notificationUnread" @search="toggleSearch" @notifications="toggleNotifications" @settings="toggleSettings" @login="goToLogin" @logout="signOut" />
        <div class="app-body">
          <NavigationRail v-if="!isStandalone" :current="currentView" :wallpaper="currentWallpaper" @navigate="navigateTo" />
          <RouterView />
        </div>
      </div>
      <SearchOverlay v-if="isAuthenticated" v-model="globalSearch" :open="searchOpen && !isStandalone" :wallpaper="currentWallpaper" :result="searchResult" :loading="searchLoading" :error="searchError" @close="closeSearch" @submit="runSearch" @select="selectSearchResult" />
      <SettingsPopover v-if="!isStandalone" :open="settingsOpen" :view="currentView" :placement="ui.placement" :asset="ui.asset" :playback="ui.playback" :intensity="ui.intensity" @close="closeSettings(true)" @navigate="navigateTo" @placement="setPlacement" @asset="selectAsset" @playback="setPlayback" @intensity="setIntensity" />
      <NotificationPopover v-if="!isStandalone && isAuthenticated" :open="notificationsOpen" @close="closeNotifications" @unread="notificationUnread = $event" @navigate="navigateTarget($event.view, $event.id)" />
    </section>
  </main>
</template>
