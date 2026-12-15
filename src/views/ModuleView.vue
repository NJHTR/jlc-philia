<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getModuleDetail } from '../api/workspace';
import type { ModuleDetail, ModuleItem } from '../types/workspace';
import { formatDateTime } from '../utils/format';

const route = useRoute();
const router = useRouter();
const moduleKey = computed(() => String(route.params.moduleId || ''));
const detail = ref<ModuleDetail | null>(null);
const loading = ref(true);
const error = ref('');
const selectedItem = ref<ModuleItem | null>(null);

async function load() {
  loading.value = true;
  error.value = '';
  try {
    detail.value = await getModuleDetail(moduleKey.value);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法加载业务模块。';
  } finally {
    loading.value = false;
  }
}

function openItem(item: ModuleItem) {
  if (item.linkView === 'messages') {
    void router.push({ name: 'messages', query: item.linkId ? { conversation: String(item.linkId) } : {} });
    return;
  }
  if (item.linkView === 'mail') {
    void router.push({ name: 'mail', query: item.linkId ? { mail: String(item.linkId) } : {} });
    return;
  }
  if (item.linkView === 'workbench') {
    void router.push({ name: 'workbench' });
    return;
  }
  selectedItem.value = item;
}

onMounted(load);
watch(moduleKey, load);
</script>

<template>
  <section class="module-view">
    <button class="module-back" type="button" @click="router.push('/workbench')">← 返回工作台</button>
    <div class="module-heading">
      <span>JLC Philia　/　业务模块</span>
      <h1>{{ detail?.title || (loading ? '正在加载…' : '业务模块') }}</h1>
      <p>{{ detail?.description || error || '内部协同业务空间' }}</p>
    </div>

    <div v-if="loading" class="workbench-state" role="status">正在加载模块数据…</div>
    <div v-else-if="error" class="workbench-state is-error" role="alert"><span>{{ error }}</span><button type="button" @click="load">重试</button></div>
    <template v-else-if="detail">
      <div class="module-stats"><div v-for="stat in detail.stats" :key="stat.label"><span>{{ stat.label }}</span><strong>{{ stat.value }}</strong></div></div>
      <div class="module-list">
        <button v-for="item in detail.items" :key="`${item.id}-${item.title}`" type="button" class="module-item" @click="openItem(item)">
          <span class="module-item-status">{{ item.status }}</span>
          <span class="module-item-copy"><strong>{{ item.title }}</strong><small>{{ item.subtitle }}</small></span>
          <span class="module-item-meta"><small>{{ item.metaLabel }}</small><strong>{{ item.metaValue }}</strong><time v-if="item.updatedAt">{{ formatDateTime(item.updatedAt) }}</time></span>
        </button>
        <p v-if="!detail.items.length" class="inline-empty">这个模块暂时没有内容。</p>
      </div>
    </template>

    <Teleport to="body">
      <div v-if="selectedItem" class="im-dialog-overlay" role="presentation" @pointerdown.self="selectedItem = null">
        <section class="im-dialog module-detail-dialog" role="dialog" aria-modal="true" aria-labelledby="module-detail-title">
          <header>
            <div>
              <h2 id="module-detail-title">{{ selectedItem.title }}</h2>
              <p>{{ detail?.title || '业务模块' }} · {{ selectedItem.metaLabel }} {{ selectedItem.metaValue }}</p>
            </div>
            <button type="button" aria-label="关闭" @click="selectedItem = null"><svg viewBox="0 0 20 20"><path d="m5 5 10 10M15 5 5 15" /></svg></button>
          </header>
          <span class="module-detail-status">{{ selectedItem.status }}</span>
          <p class="module-detail-subtitle">{{ selectedItem.subtitle }}</p>
          <div class="module-detail-meta">
            <span>{{ selectedItem.metaLabel }}</span>
            <strong>{{ selectedItem.metaValue }}</strong>
            <span>事项编号</span>
            <strong>#{{ selectedItem.id }}</strong>
            <time v-if="selectedItem.updatedAt">最近更新：{{ formatDateTime(selectedItem.updatedAt) }}</time>
          </div>
          <footer><button type="button" class="im-button secondary" @click="selectedItem = null">关闭</button></footer>
        </section>
      </div>
    </Teleport>
  </section>
</template>

<style scoped>
.module-view { display: flex; height: 100%; overflow: auto; flex-direction: column; gap: 14px; padding: 20px; border: 1px solid rgba(255,255,255,.92); border-radius: 18px; background: rgba(242,248,251,.9); }
.module-back { align-self: flex-start; padding: 8px 12px; border: 1px solid rgba(255,255,255,.92); border-radius: 8px; background: rgba(255,255,255,.56); color: #315f82; cursor: pointer; }
.module-heading { margin: 0; }
.module-heading span { color: #67808f; font-size: 11px; }
.module-heading h1 { margin: 10px 0 6px; color: #233d4d; font-size: 26px; }
.module-heading p { margin: 0; color: #617783; font-size: 13px; }
.module-stats { display: grid; grid-template-columns: repeat(auto-fit,minmax(130px,1fr)); gap: 8px; }
.module-stats > div { display: flex; min-height: 68px; flex-direction: column; justify-content: center; gap: 6px; padding: 12px 14px; border: 1px solid rgba(255,255,255,.9); border-radius: 12px; background: rgba(255,255,255,.52); box-shadow: inset 0 1px #ffffffd5; }
.module-stats span { color: #6a7d88; font-size: 10px; }
.module-stats strong { color: #1e4e70; font-size: 20px; }
.module-list { display: flex; flex-direction: column; gap: 7px; }
.module-item { display: grid; grid-template-columns: auto minmax(0,1fr) minmax(130px,auto); align-items: center; gap: 12px; width: 100%; padding: 11px 13px; border: 1px solid rgba(255,255,255,.9); border-radius: 12px; background: rgba(255,255,255,.5); color: inherit; text-align: left; cursor: pointer; box-shadow: inset 0 1px #ffffffd5; }
.module-item:hover { background: rgba(255,255,255,.72); }
.module-item-status { padding: 4px 7px; border-radius: 6px; background: rgba(206,227,243,.7); color: #2f6385; font-size: 10px; white-space: nowrap; }
.module-item-copy { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.module-item-copy strong { overflow: hidden; color: #253d4b; font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.module-item-copy small { overflow: hidden; color: #687c87; font-size: 10px; text-overflow: ellipsis; white-space: nowrap; }
.module-item-meta { display: flex; flex-direction: column; align-items: flex-end; gap: 2px; color: #5d7380; font-size: 10px; }
.module-item-meta strong { color: #345c77; font-size: 11px; }
.module-item-meta time { color: #85949c; font-size: 9px; }
.module-detail-dialog { max-width: 520px; }
.module-detail-status { align-self: flex-start; padding: 4px 8px; border-radius: 6px; background: rgba(205,226,243,.7); color: #2f6385; font-size: 10px; }
.module-detail-subtitle { margin: 0; color: #536b79; font-size: 12px; line-height: 1.7; }
.module-detail-meta { display: grid; grid-template-columns: auto minmax(0,1fr); gap: 5px 14px; padding: 12px; border: 1px solid rgba(135,161,177,.2); border-radius: 9px; background: rgba(255,255,255,.44); color: #657b88; font-size: 10px; }
.module-detail-meta strong { color: #2e536b; font-size: 11px; }
.module-detail-meta time { grid-column: 1 / -1; color: #87969f; font-size: 9px; }
@media (max-width: 560px) { .module-view { padding: 13px; } .module-heading h1 { font-size: 20px; } .module-item { grid-template-columns: auto minmax(0,1fr); } .module-item-meta { grid-column: 2; align-items: flex-start; } }
</style>