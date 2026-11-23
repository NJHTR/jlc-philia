<script setup lang="ts">
import { ref, watch } from 'vue';
import { getNotifications, markAllNotificationsRead, markNotificationRead } from '../api/workspace';
import type { NotificationType, WorkspaceNotification } from '../types/workspace';
import { formatTime } from '../utils/format';

const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{
  close: [];
  navigate: [target: { view: string; id: number | null }];
  unread: [count: number];
}>();

const notices = ref<WorkspaceNotification[]>([]);
const unreadCount = ref(0);
const loading = ref(false);
const busy = ref(false);
const error = ref('');
let loadSequence = 0;

const typeMeta: Record<NotificationType, { initial: string; tone: string }> = {
  MESSAGE: { initial: '讯', tone: '' },
  MAIL: { initial: '邮', tone: 'mail-notice' },
  TASK: { initial: '办', tone: 'task-notice' },
  REVIEW: { initial: '审', tone: 'review-notice' },
  DOCUMENT: { initial: '文', tone: 'document-notice' },
  SYSTEM: { initial: '系', tone: '' },
};

function meta(type: NotificationType) {
  return typeMeta[type] || typeMeta.SYSTEM;
}

function publishUnread(count: number) {
  unreadCount.value = Math.max(0, count);
  emit('unread', unreadCount.value);
}

async function load() {
  const sequence = ++loadSequence;
  loading.value = true;
  error.value = '';
  try {
    const result = await getNotifications(12);
    if (sequence !== loadSequence) return;
    notices.value = result.items;
    publishUnread(result.unreadCount);
  } catch (cause) {
    if (sequence !== loadSequence) return;
    error.value = cause instanceof Error ? cause.message : '无法加载提醒。';
  } finally {
    if (sequence === loadSequence) loading.value = false;
  }
}

async function openNotice(notice: WorkspaceNotification) {
  if (busy.value) return;
  busy.value = true;
  error.value = '';
  try {
    if (!notice.read) {
      await markNotificationRead(notice.id);
      notice.read = true;
      publishUnread(unreadCount.value - 1);
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '提醒状态更新失败。';
  } finally {
    busy.value = false;
  }
  emit('navigate', { view: notice.targetView, id: notice.targetId });
  emit('close');
}

async function markAllRead() {
  if (busy.value || unreadCount.value === 0) return;
  busy.value = true;
  error.value = '';
  try {
    await markAllNotificationsRead();
    notices.value.forEach((notice) => { notice.read = true; });
    publishUnread(0);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法将提醒标记为已读。';
  } finally {
    busy.value = false;
  }
}

watch(() => props.open, (open) => {
  if (open) void load();
});
</script>

<template>
  <aside class="notification-popover" :hidden="!open" aria-labelledby="notification-title">
    <div class="notification-head">
      <div><h2 id="notification-title">提醒</h2><span>{{ unreadCount ? `${unreadCount} 条未读` : '全部已读' }}</span></div>
      <button type="button" :disabled="busy || unreadCount === 0" @click="markAllRead">全部已读</button>
    </div>
    <div v-if="loading" class="notification-state" role="status">正在加载提醒…</div>
    <div v-else-if="error && !notices.length" class="notification-state is-error" role="alert">
      <span>{{ error }}</span><button type="button" @click="load">重试</button>
    </div>
    <template v-else>
      <button
        v-for="notice in notices"
        :key="notice.id"
        type="button"
        class="notification-row"
        :class="{ unread: !notice.read }"
        @click="openNotice(notice)"
      >
        <span class="notice-avatar" :class="meta(notice.type).tone">{{ meta(notice.type).initial }}</span>
        <span><strong>{{ notice.title }}</strong><small>{{ notice.summary }}</small></span>
        <time>{{ formatTime(notice.createdAt) }}</time>
      </button>
      <p v-if="!notices.length" class="notification-state">暂时没有新的提醒。</p>
      <p v-if="error" class="notification-state is-error">{{ error }}</p>
      <button v-if="notices.length" type="button" class="notification-refresh" :disabled="loading" @click="load">刷新提醒</button>
    </template>
  </aside>
</template>