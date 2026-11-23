<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { authState } from '../auth/session';
import { completeWorkItem, getPublicWorkbench, getWorkbench } from '../api/workspace';
import type { PublicWorkbench, WorkItem, Workbench } from '../types/workspace';
import { formatDue, formatTime, formatToday } from '../utils/format';

const route = useRoute();
const router = useRouter();
const isAuthenticated = computed(() => authState.status === 'authenticated');
const loading = ref(true);
const error = ref('');
const data = ref<Workbench | null>(null);
const publicData = ref<PublicWorkbench | null>(null);
const completing = ref<number | null>(null);
const now = ref(new Date());
let clockTimer = 0;

const modules = computed(() => (isAuthenticated.value ? data.value?.modules : publicData.value?.modules) || []);
const openCount = computed(() => data.value?.workItems.openCount || 0);
const unread = computed(() => data.value?.unread || { messages: 0, mails: 0, notifications: 0 });
const currentTime = computed(() => now.value.toLocaleTimeString('zh-CN', {
  hour: '2-digit', minute: '2-digit', hour12: false,
}));

const typeLabels: Record<string, string> = { APPROVAL: '审批', REVIEW: '复核', TASK: '任务' };

async function load() {
  loading.value = true;
  error.value = '';
  try {
    if (isAuthenticated.value) {
      data.value = await getWorkbench();
      publicData.value = null;
    } else {
      publicData.value = await getPublicWorkbench();
      data.value = null;
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法加载工作台。';
  } finally {
    loading.value = false;
  }
}

function goToLogin() {
  void router.push({ name: 'login', query: { redirect: route.fullPath } });
}

function openModule(moduleKey: string) {
  void router.push({ name: 'module', params: { moduleId: moduleKey } });
}

function openRecent(view: string) {
  if (view === 'messages' || view === 'mail' || view === 'workbench') {
    void router.push({ name: view });
  } else {
    openModule(view);
  }
}

async function complete(item: WorkItem) {
  if (completing.value !== null) return;
  completing.value = item.id;
  try {
    await completeWorkItem(item.id);
    await load();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '待办更新失败。';
  } finally {
    completing.value = null;
  }
}

onMounted(() => {
  void load();
  clockTimer = window.setInterval(() => { now.value = new Date(); }, 60_000);
});
onBeforeUnmount(() => window.clearInterval(clockTimer));
watch(isAuthenticated, () => { void load(); });
</script>

<template>
  <section class="view workbench-view active" :class="{ 'is-guest-preview': !isAuthenticated }">
    <div v-if="!isAuthenticated" class="guest-preview" role="status">
      <span>访客预览</span>
      <p>{{ publicData?.message || '当前展示静态入口，不包含团队实时数据。' }}</p>
      <button type="button" @click="goToLogin">登录后继续</button>
    </div>

    <div class="workbench-hero" id="workbench-hero">
      <div class="hero-content">
        <small>{{ isAuthenticated ? `${data?.greeting || '你好'}　/　${formatToday()}` : '工程监理协同　/　静态预览' }}</small>
        <h2>工程项目协同中心</h2>
        <p v-if="isAuthenticated">{{ openCount }} 项待办 · {{ unread.mails }} 封未读邮件 · {{ unread.messages }} 条未读消息</p>
        <p v-else>{{ publicData?.organization || '广东建设工程监理有限公司' }} · 登录后查看团队数据</p>
      </div>
      <div class="hero-date"><strong>{{ currentTime }}</strong><span>{{ formatToday() }}</span></div>
    </div>

    <div v-if="loading" class="workbench-state" role="status">正在加载工作台…</div>
    <div v-else-if="error" class="workbench-state is-error" role="alert">
      <span>{{ error }}</span><button type="button" @click="load">重试</button>
    </div>

    <template v-else>
      <div class="workbench-row-title">常用应用</div>
      <div class="app-grid">
        <button v-for="app in modules" :key="app.key" type="button" class="app-tile" @click="openModule(app.key)">
          <i class="tile-icon"><svg viewBox="0 0 20 20"><path :d="app.iconPath" /></svg></i>
          <div><strong>{{ app.title }}</strong><small>{{ app.description }}</small></div>
        </button>
      </div>

      <template v-if="isAuthenticated && data">
        <section class="task-section" aria-labelledby="task-section-title">
          <div class="project-section-head">
            <div><h3 id="task-section-title">待办事项</h3><p>{{ data.workItems.openCount }} 项待处理 · {{ data.workItems.doneCount }} 项已完成</p></div>
            <button type="button" @click="openModule('approval')">全部待办　›</button>
          </div>
          <div v-if="data.workItems.items.length" class="task-list">
            <article v-for="item in data.workItems.items" :key="item.id" class="task-row">
              <span class="task-type">{{ typeLabels[item.type] || item.type }}</span>
              <div class="task-copy"><strong>{{ item.title }}</strong><p>{{ item.detail }}</p></div>
              <div class="task-side"><time>{{ formatDue(item.dueAt) }}</time><button type="button" :disabled="completing === item.id" @click="complete(item)">{{ completing === item.id ? '处理中' : '完成' }}</button></div>
            </article>
          </div>
          <p v-else class="inline-empty">当前没有待办事项。</p>
        </section>

        <section class="project-section" aria-labelledby="project-section-title">
          <div class="project-section-head">
            <div><h3 id="project-section-title">重点项目</h3><p>工程进度与现场动态</p></div>
            <button type="button" @click="openModule('analytics')">全部项目　›</button>
          </div>
          <div v-if="data.projects.length" class="project-grid">
            <article v-for="project in data.projects" :key="project.id" class="project-card">
              <div class="project-photo"><img :src="project.imageUrl" :alt="project.imageAlt" loading="lazy" decoding="async" /></div>
              <div class="project-info">
                <div class="project-kicker"><img src="/assets/brand-engineering/brand-mark.png" alt="" />{{ project.category }}</div>
                <h4>{{ project.name }}</h4><p>{{ project.status }}</p>
                <div class="project-progress"><span>总体进度</span><strong>{{ project.progress }}%</strong><div class="project-progress-track" role="progressbar" :aria-label="`${project.name}总体进度`" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="project.progress"><span :style="{ width: `${project.progress}%` }" /></div></div>
              </div>
            </article>
          </div>
          <p v-else class="inline-empty">你还没有加入项目，请联系项目管理员。</p>
        </section>

        <div class="announcement">
          <article>
            <strong>团队公告</strong>
            <button v-for="item in data.announcements" :key="item.id" type="button" class="insight-row" @click="openModule('documents')">
              <span>{{ item.title }}</span><small>{{ item.body }}</small>
            </button>
            <p v-if="!data.announcements.length">暂无公告。</p>
          </article>
          <article>
            <strong>最近访问</strong>
            <button v-for="item in data.recent" :key="item.id" type="button" class="insight-row" @click="openRecent(item.targetView)">
              <span>{{ item.action }}</span><small>{{ item.target }} · {{ formatTime(item.occurredAt) }}</small>
            </button>
            <p v-if="!data.recent.length">暂无最近访问记录。</p>
          </article>
        </div>
      </template>
    </template>
  </section>
</template>