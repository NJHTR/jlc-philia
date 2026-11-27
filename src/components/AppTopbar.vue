<script setup lang="ts">
import { avatarForId } from '../utils/avatar';

defineProps<{
  searchOpen: boolean;
  notificationsOpen: boolean;
  settingsOpen: boolean;
  userName: string;
  userId: string | null;
  authenticated: boolean;
  unreadNotifications: number;
}>();
const emit = defineEmits<{ search: []; notifications: []; settings: []; login: []; logout: [] }>();
</script>

<template>
  <header class="app-topbar">
    <div class="top-left"><img class="brand-logo" src="/assets/brand-logo.jpg" alt="广东建设工程监理有限公司" /></div>
    <div class="top-right">
      <button v-if="authenticated" id="search-trigger" type="button" class="top-action search-trigger" :class="{ 'is-open': searchOpen }" :aria-label="searchOpen ? '关闭搜索' : '打开搜索'" :aria-expanded="searchOpen" title="搜索" @click="emit('search')"><svg v-if="!searchOpen" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m12.8 12.8 4.2 4.2" /></svg><svg v-else viewBox="0 0 20 20"><path d="m5 5 10 10M15 5 5 15" /></svg></button>
      <button v-if="authenticated" id="notification-trigger" type="button" class="top-action notification-trigger" :aria-label="unreadNotifications ? `提醒，${unreadNotifications} 条未读` : '提醒'" :aria-expanded="notificationsOpen" title="提醒" @click="emit('notifications')"><svg viewBox="0 0 20 20"><path d="M5.5 8a4.5 4.5 0 0 1 9 0c0 5 2 5.2 2 6.5h-13c0-1.3 2-1.5 2-6.5Z" /><path d="M8 16.5h4" /></svg><span v-if="unreadNotifications" class="top-badge">{{ unreadNotifications > 99 ? '99+' : unreadNotifications }}</span></button>
      <button type="button" class="top-action settings-trigger" aria-label="界面设置" :aria-expanded="settingsOpen" title="设置" @click="emit('settings')"><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="3" /><path d="M10 2.5v2M10 15.5v2M2.5 10h2M15.5 10h2M4.7 4.7l1.4 1.4M13.9 13.9l1.4 1.4M15.3 4.7l-1.4 1.4M6.1 13.9l-1.4 1.4" /></svg></button>
      <button v-if="authenticated" type="button" class="avatar" :aria-label="`${userName}，退出登录`" :title="`${userName} · 退出登录`" @click="emit('logout')"><img :src="avatarForId(userId)" alt="" /></button>
      <button v-else type="button" class="login-action" @click="emit('login')"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3h6v14h-6M3 10h10M9 6l4 4-4 4" /></svg><span>登录</span></button>
    </div>
  </header>
</template>
