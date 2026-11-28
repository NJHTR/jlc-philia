<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  createConversation, getConversation, listContacts, listConversations,
  getConversationReadStates, markConversationRead, sendMessage,
} from '../api/chat';
import { authState } from '../auth/session';
import { readSessionToken } from '../auth/storage';
import type { ChatMessage, Contact, ConversationDetail, ConversationSummary } from '../types/chat';
import { avatarForId } from '../utils/avatar';
import { formatExactDateTime, formatRelativeDateTime } from '../utils/format';
import AgentMessage from '../components/AgentMessage.vue';
import MemoryPanel from '../components/MemoryPanel.vue';
import { getMemoryOverview } from '../api/memory';
import { getPeerPause, setPeerPause } from '../api/peers';
import type { MemoryOverview } from '../types/memory';
import { subscribeStream, type StreamEvent } from '../api/stream';

const route = useRoute();
const router = useRouter();
const query = ref('');
const draft = ref('');
/**
 * 哪些消息的过程是展开的。
 *
 * **默认全部收起**——人先读它说的话；需要复盘时才展开看它调了什么。
 * 像 codex / Claude Code 那样：过程默认折叠在结果下面。
 */
const expandedTraces = ref(new Set<string>());

/**
 * 流式状态：哪个 agent 正在生成、思考到什么、正文到什么、调了哪些工具。
 *
 * **只保留一个**：同一会话里同一时刻只可能有一个 agent 在说话
 * （运行时 §6.2 单飞）。多 agent 同时生成会让界面无法归属增量。
 */
const live = ref<{
  agentId: string;
  turnId: string;
  reasoning: string;
  content: string;
  tools: Array<{ name: string; args: string; ok: boolean; digest?: string }>;
} | null>(null);

/** 连接状态——断线时显示"重连中"，但不遮挡内容。 */
const streamStatus = ref<'connected' | 'reconnecting' | 'closed' | 'error'>('closed');

/** 用户是否在底部附近。不在底部时收到新消息不强行拉下去。 */
const atBottom = ref(true);

let unsubscribe: (() => void) | null = null;

/**
 * 记忆面板状态。
 *
 * 〔为什么只显示"第一个 agent"的记忆〕因为这是会话级的入口，
 * 而记忆是 per-agent 的。多 agent 时选一个代表（第一个 agent 成员），
 * 界面上标明是谁——不假装它是"会话的记忆"。
 */
/**
 * agent 之间自动传播是否暂停。
 *
 * 〔为什么要把它放到界面上〕协作 §18.2 把「人可随时叫停」列为
 * 「退化闲聊」这条风险的唯一对策之一。能力早就在后端（且有测试），
 * 但没人够得到——等于没有。
 *
 * null = 还没读到（不假装"没暂停"）
 */
const peersPaused = ref<boolean | null>(null);
const peersBusy = ref(false);

async function loadPeerPause(): Promise<void> {
  const token = readSessionToken();
  if (token === '') return;
  const state = await getPeerPause(token);
  peersPaused.value = state?.paused ?? null;
}

async function togglePeerPause(): Promise<void> {
  const token = readSessionToken();
  if (token === '' || peersBusy.value) return;
  peersBusy.value = true;
  try {
    const next = !(peersPaused.value === true);
    const state = await setPeerPause(next, token);
    if (state !== null) peersPaused.value = state.paused;
  } finally {
    peersBusy.value = false;
  }
}

const memoryOpen = ref(false);
const memoryLoading = ref(false);
const memoryData = ref<MemoryOverview | null>(null);

/** 这个会话里第一个 agent 成员（用来展示记忆）。 */
const memoryAgentId = computed<string | null>(() => {
  const first = detail.value?.members.find((m) => m.kind === 'agent');
  return first?.id ?? null;
});

const memoryAgentName = computed<string>(() => {
  const id = memoryAgentId.value;
  if (id === null) return '';
  return detail.value?.members.find((m) => m.id === id)?.name ?? id;
});

/** 打开时懒加载——不在每次切会话都读一次。 */
async function openMemory(): Promise<void> {
  memoryOpen.value = true;
  await loadMemory();
}

async function loadMemory(): Promise<void> {
  const agentId = memoryAgentId.value;
  const token = readSessionToken();
  if (agentId === null || token === '') return;
  memoryLoading.value = true;
  try {
    memoryData.value = await getMemoryOverview(agentId, token);
  } finally {
    memoryLoading.value = false;
  }
}

function toggleMemory(): void {
  if (memoryOpen.value) {
    memoryOpen.value = false;
    return;
  }
  void openMemory();
}

/**
 * seq → 消息 的查找表。
 *
 * 〔为什么不在渲染时 find〕每条消息都扫一遍列表是 O(n²)。
 * 一条会话几千条消息时这会明显卡。
 */
const messageBySeq = computed(() => {
  const map = new Map<number, ChatMessage>();
  for (const m of detail.value?.messages ?? []) {
    const seq = Number(m.id);
    if (Number.isInteger(seq)) map.set(seq, m);
  }
  return map;
});

/** 给一条消息找出它引用的那条（没有则 null）。 */
function quotedOf(message: ChatMessage): { id: string; senderName: string; content: string } | null {
  const seq = message.replyToSeq;
  if (seq === null || seq === undefined) return null;
  const target = messageBySeq.value.get(seq);
  if (target === undefined) return null;
  return { id: target.id, senderName: target.senderName, content: target.content };
}

/**
 * 跳到某条消息并高亮一小会儿。
 *
 * 〔为什么要高亮〕引用块点击后如果只是滚动，人会不确定"跳到哪了"。
 */
const highlightedId = ref<string | null>(null);
let highlightTimer = 0;

async function jumpToMessage(id: string): Promise<void> {
  const el = messageList.value?.querySelector(`[data-message-id="${id}"]`);
  if (el === null || el === undefined) return;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  highlightedId.value = id;
  window.clearTimeout(highlightTimer);
  highlightTimer = window.setTimeout(() => {
    highlightedId.value = null;
  }, 1600);
}

/**
 * 滚动条显隐计时器。
 *
 * 滚动/悬停时加 `.is-scrolling`，停下 900ms 后移除——
 * 这就是 macOS 那种"动才出现"的手感。用计时器而不是 CSS，
 * 因为滚动结束没有对应的事件。
 */
let scrollIdleTimer = 0;
const SCROLL_IDLE_MS = 900;

function markScrolling(el: HTMLElement | null): void {
  if (el === null) return;
  el.classList.add('is-scrolling');
  window.clearTimeout(scrollIdleTimer);
  window.clearTimeout(highlightTimer);
  scrollIdleTimer = window.setTimeout(() => {
    el.classList.remove('is-scrolling');
  }, SCROLL_IDLE_MS);
}

function toggleTrace(messageId: string): void {
  const next = new Set(expandedTraces.value);
  if (next.has(messageId)) next.delete(messageId);
  else next.add(messageId);
  expandedTraces.value = next;
}

function traceKindLabel(kind: string): string {
  if (kind === 'tool') return '调工具';
  if (kind === 'decided') return '给决定';
  return '出错';
}

function traceMs(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

/** 收起时那一行：调了几次工具、多久。 */
function traceSummary(message: ChatMessage): string {
  const steps = message.trace ?? [];
  const tools = steps.reduce((n, s) => n + (s.tools?.length ?? 0), 0);
  const total = steps.reduce((n, s) => n + s.latencyMs, 0);
  return `看过程 · ${tools} 次工具 · ${traceMs(total)}`;
}
const conversations = ref<ConversationSummary[]>([]);
const contacts = ref<Contact[]>([]);
const detail = ref<ConversationDetail | null>(null);
const selectedId = ref<string | null>(null);
const loading = ref(true);
const detailLoading = ref(false);
const sending = ref(false);
const error = ref('');
const messageError = ref('');
const messageList = ref<HTMLElement | null>(null);
const newConversationOpen = ref(false);
const selectedContacts = ref<string[]>([]);
const groupName = ref('');
const creating = ref(false);
const newConversationError = ref('');
const relativeNow = ref(Date.now());
const exactTimeKeys = ref(new Set<string>());
let relativeTimeTimer = 0;
let readStateTimer = 0;

const filtered = computed(() => conversations.value.filter((item) =>
  `${item.name} ${item.preview}`.toLocaleLowerCase('zh-CN')
    .includes(query.value.trim().toLocaleLowerCase('zh-CN'))));
const selectedConversation = computed(() => conversations.value.find((item) => item.id === selectedId.value) || null);

async function loadConversations() {
  loading.value = true;
  error.value = '';
  try {
    conversations.value = await listConversations();
    // 会话 id 是字符串（c1），不再做 Number() 转换
    const requested = typeof route.query.conversation === 'string' ? route.query.conversation : '';
    const target = requested !== '' && conversations.value.some((item) => item.id === requested)
      ? requested
      : conversations.value[0]?.id;
    if (target) await selectConversation(target, false);
    else detail.value = null;
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法加载会话。';
  } finally {
    loading.value = false;
  }
}

async function selectConversation(id: string, updateRoute = true) {
  if (selectedId.value === id && detail.value) return;
  selectedId.value = id;
  detailLoading.value = true;
  messageError.value = '';
  try {
    detail.value = await getConversation(id);
    const conversation = conversations.value.find((item) => item.id === id);
    if (conversation && conversation.unreadCount > 0) {
      conversation.unreadCount = 0;
      await markConversationRead(id);
      const currentUserId = authState.user?.id;
      if (currentUserId !== undefined && detail.value?.id === id) {
        // 消息 id 也是字符串了，不能用 Math.max 比大小——直接取最后一条
        const lastMessageId = detail.value.messages.at(-1)?.id ?? null;
        const currentMember = detail.value.members.find((member) => member.id === currentUserId);
        if (currentMember && lastMessageId !== null) currentMember.lastReadMessageId = lastMessageId;
      }
    }
    if (updateRoute) {
      await router.replace({ name: 'messages', query: { ...route.query, conversation: String(id) } });
    }
    atBottom.value = true;
    await scrollToBottom(true);
    connectStream();
  } catch (cause) {
    messageError.value = cause instanceof Error ? cause.message : '无法加载会话内容。';
  } finally {
    detailLoading.value = false;
  }
}

/**
 * 滚到底部。
 *
 * **只在用户本来就在底部时才滚** —— 否则用户往上翻历史时会被强行拽回来，
 * 这是聊天界面最常见的坏体验。
 */
async function scrollToBottom(force = false): Promise<void> {
  await nextTick();
  const el = messageList.value;
  if (el === null) return;
  if (!force && !atBottom.value) return;
  el.scrollTop = el.scrollHeight;
}

/** 距离底部多少像素以内算"在底部"。给一点容差，避免抖动。 */
const BOTTOM_TOLERANCE = 48;

function onMessageScroll(): void {
  const el = messageList.value;
  if (el === null) return;
  markScrolling(el);
  const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
  atBottom.value = distance <= BOTTOM_TOLERANCE;
}

/** 鼠标移入也让滚动条露出来——不然不知道还能滚。 */
function onMessagesEnter(): void {
  markScrolling(messageList.value);
}

/** 接入流式。切换会话时重新订阅。 */
function connectStream(): void {
  unsubscribe?.();
  unsubscribe = null;
  live.value = null;

  const token = readSessionToken();
  if (token === '' || selectedId.value === null) return;

  unsubscribe = subscribeStream({
    conversationId: selectedId.value,
    accessToken: token,
    onStatus: (s) => {
      streamStatus.value = s;
      // 断线重连后补一次拉取，避免漏掉断线期间完成的完整消息
      if (s === 'connected') void refreshDetail();
    },
    onEvent: (event: StreamEvent) => handleStreamEvent(event),
  });
}

/** 处理一条流式事件。**只处理当前会话的**，其余丢弃。 */
function handleStreamEvent(event: StreamEvent): void {
  if (event.kind === 'ready') return;
  if (event.conversationId !== undefined && event.conversationId !== selectedId.value) return;

  switch (event.kind) {
    case 'turn_start': {
      // 整轮开始：清掉上一轮的残留，避免串味。
      // **只在这里清**——step_start 不清，否则多步工具调用时
      // 每步都会把已累积的思考抹掉，看起来就是"思考出来又消失"。
      live.value = {
        agentId: event.agentId ?? '',
        turnId: event.turnId ?? '',
        reasoning: '',
        content: '',
        tools: [],
      };
      break;
    }
    case 'step_start': {
      // 某一步开始：什么都不清，只是保持 live 存在。
      // 如果 live 意外丢了（比如订阅晚了），这里补一个空的。
      if (live.value === null) {
        live.value = {
          agentId: event.agentId ?? '',
          turnId: event.turnId ?? '',
          reasoning: '',
          content: '',
          tools: [],
        };
      }
      break;
    }
    case 'reasoning': {
      if (live.value === null) return;
      live.value = { ...live.value, reasoning: live.value.reasoning + (event.text ?? '') };
      break;
    }
    case 'content': {
      if (live.value === null) return;
      live.value = { ...live.value, content: live.value.content + (event.text ?? '') };
      void scrollToBottom();
      break;
    }
    case 'tool': {
      if (live.value === null || event.tool === undefined) return;
      live.value = { ...live.value, tools: [...live.value.tools, event.tool] };
      break;
    }
    case 'turn_end': {
      // ★ 先取到完整消息，**再**清 ghost。
      //
      // 反过来的话会有一段空档：ghost 已卸载、真消息还没到，
      // 用户看到"刚出现的整条消息突然消失，然后又出现"。
      // 这就是"内容出来又消失"的第二个来源。
      void (async () => {
        try {
          await refreshDetail();
        } finally {
          live.value = null;
        }
      })();
      break;
    }
    case 'error': {
      live.value = null;
      messageError.value = event.error ?? '生成失败';
      break;
    }
  }
}

/** 只刷新消息，不重置滚动位置。 */
async function refreshDetail(): Promise<void> {
  if (selectedId.value === null) return;
  try {
    const next = await getConversation(selectedId.value);
    const previousCount = detail.value?.messages.length ?? 0;
    detail.value = next;

    // ★ 幽灵气泡去重。
    //
    // 流式时我们用一个临时气泡显示增量；完整消息落盘后，那条消息会出现在
    // messages 里。如果此时 ghost 还在，用户就**看到两条一模一样的话**。
    //
    // 正常情况下 turn_end 会先清掉 ghost；但事件可能丢（断线、代理缓冲）。
    // 所以这里加一道兜底：只要最新落盘的 agent 消息内容覆盖了 ghost 的内容，
    // 就认为它已经落盘，清掉 ghost。
    if (live.value !== null) {
      const ghost = live.value;
      const landed = next.messages.some(
        (m) => m.senderId === ghost.agentId && m.content.length >= ghost.content.length &&
          (ghost.content === '' || m.content.startsWith(ghost.content.slice(0, 32))),
      );
      if (landed) live.value = null;
    }

    if (next.messages.length > previousCount) await scrollToBottom();
  } catch {
    // 刷新失败不打扰用户——下一次事件或轮询会补上
  }
}

async function send() {
  const content = draft.value.trim();
  if (!content || !detail.value || sending.value) return;
  sending.value = true;
  messageError.value = '';
  try {
    const message = await sendMessage(detail.value.id, content);
    detail.value.messages.push(message);
    draft.value = '';
    const conversation = conversations.value.find((item) => item.id === detail.value?.id);
    if (conversation) {
      conversation.preview = `我：${content}`;
      conversation.latestSenderName = '我';
      conversation.updatedAt = message.createdAt;
      conversations.value = [conversation, ...conversations.value.filter((item) => item.id !== conversation.id)];
    }
    await scrollToBottom();
  } catch (cause) {
    messageError.value = cause instanceof Error ? cause.message : '消息发送失败。';
  } finally {
    sending.value = false;
  }
}

async function openNewConversation() {
  newConversationOpen.value = true;
  newConversationError.value = '';
  selectedContacts.value = [];
  groupName.value = '';
  if (contacts.value.length) return;
  try {
    contacts.value = await listContacts();
  } catch (cause) {
    newConversationError.value = cause instanceof Error ? cause.message : '无法加载联系人。';
  }
}

function toggleContact(id: string) {
  selectedContacts.value = selectedContacts.value.includes(id)
    ? selectedContacts.value.filter((item) => item !== id)
    : [...selectedContacts.value, id];
  if (selectedContacts.value.length <= 1) groupName.value = '';
}

async function createNewConversation() {
  if (!selectedContacts.value.length) {
    newConversationError.value = '请选择至少一位联系人。';
    return;
  }
  if (selectedContacts.value.length > 1 && !groupName.value.trim()) {
    newConversationError.value = '群聊需要填写名称。';
    return;
  }
  creating.value = true;
  newConversationError.value = '';
  try {
    const conversation = await createConversation(selectedContacts.value, groupName.value);
    newConversationOpen.value = false;
    conversations.value = await listConversations();
    selectedId.value = null;
    detail.value = null;
    await selectConversation(conversation.id);
  } catch (cause) {
    newConversationError.value = cause instanceof Error ? cause.message : '会话创建失败。';
  } finally {
    creating.value = false;
  }
}

function resizeComposer(event: Event) {
  const field = event.target as HTMLTextAreaElement;
  field.style.height = '42px';
  field.style.height = `${Math.min(Math.min(142, window.innerHeight * 0.2), Math.max(42, field.scrollHeight))}px`;
  field.style.overflowY = field.scrollHeight > field.clientHeight ? 'auto' : 'hidden';
}

function resizeInput(event: Event) {
  const field = event.target as HTMLTextAreaElement;
  field.style.height = '20px';
  field.style.height = `${Math.min(72, Math.max(20, field.scrollHeight))}px`;
}

function senderLabel(message: ChatMessage) {
  return message.senderName;
}

function toggleTime(key: string) {
  const next = new Set(exactTimeKeys.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  exactTimeKeys.value = next;
}

function timeLabel(key: string, value: string | null | undefined) {
  return exactTimeKeys.value.has(key)
    ? formatExactDateTime(value)
    : formatRelativeDateTime(value, relativeNow.value);
}

function readersFor(message: ChatMessage) {
  if (!detail.value || !message.own) return [];
  const currentUserId = authState.user?.id;
  return detail.value.members.filter((member) => member.id !== currentUserId
    && (member.lastReadMessageId ?? 0) >= message.id);
}

function receiptLabel(message: ChatMessage) {
  const readers = readersFor(message);
  if (!detail.value?.group) return readers.length ? '已读' : '已发送';
  return `已读 ${readers.length}/${Math.max(0, detail.value.members.length - 1)}`;
}

function receiptTitle(message: ChatMessage) {
  const names = readersFor(message).map((member) => member.name);
  return names.length ? `已读：${names.join('、')}` : '尚无成员读到这条消息';
}

async function refreshReadStates() {
  const id = selectedId.value;
  if (!id || document.visibilityState !== 'visible') return;
  try {
    const members = await getConversationReadStates(id);
    if (selectedId.value === id && detail.value?.id === id) detail.value.members = members;
  } catch {
    // Keep the latest known receipt state when a background refresh fails.
  }
}

onMounted(() => {
  void loadConversations();
  void loadPeerPause();
  relativeTimeTimer = window.setInterval(() => { relativeNow.value = Date.now(); }, 30000);
  readStateTimer = window.setInterval(() => { void refreshReadStates(); }, 15000);
});
onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
  window.clearTimeout(scrollIdleTimer);
  window.clearInterval(relativeTimeTimer);
  window.clearInterval(readStateTimer);
});
watch(() => route.query.conversation, (value) => {
  const id = typeof value === 'string' ? value : '';
  if (id !== '' && id !== selectedId.value) void selectConversation(id, false);
});
</script>

<template>
  <section class="view chat-view active" aria-label="消息">
    <aside class="chat-list">
      <div class="list-heading"><span>最近会话</span><button type="button" class="list-add" aria-label="新建会话" title="新建会话" @click="openNewConversation"><svg viewBox="0 0 20 20"><path d="M10 4v12M4 10h12" /></svg></button></div>
      <label class="search-small"><svg viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m12.8 12.8 4.2 4.2" /></svg><textarea v-model="query" rows="1" placeholder="搜索会话" aria-label="搜索会话" @input="resizeInput" /></label>
      <div v-if="loading" class="list-state">正在加载会话…</div>
      <div v-else-if="error" class="list-state is-error">{{ error }}</div>
      <div v-for="item in filtered" v-else :key="item.id" class="conversation-row" :class="{ selected: item.id === selectedId }">
        <button type="button" class="conversation" :aria-label="`${item.name}：${item.preview}`" @click="selectConversation(item.id)">
          <img class="person" :src="avatarForId(item.id)" alt="" loading="lazy" />
          <div><div class="conv-name">{{ item.name }}</div><div class="conv-preview">{{ item.preview }}</div></div>
        </button>
        <button type="button" class="conv-time" :title="exactTimeKeys.has(`conversation-${item.id}`) ? '切换为相对时间' : '点击查看精确时间'" @click="toggleTime(`conversation-${item.id}`)">{{ timeLabel(`conversation-${item.id}`, item.updatedAt) }}</button>
        <span v-if="item.unreadCount" class="conv-unread">{{ item.unreadCount > 99 ? '99+' : item.unreadCount }}</span>
      </div>
      <div v-if="!loading && !error && !filtered.length" class="list-state">暂无匹配会话</div>
    </aside>

    <div class="chat-main">
      <template v-if="detail">
        <div class="chat-title">
          <strong>{{ detail.name }}</strong>
          <span class="member-summary" :aria-label="`共 ${detail.members.length} 位成员`" :title="detail.members.map((member) => member.name).join('、')">
            <span class="member-stack" aria-hidden="true"><img v-for="member in detail.members.slice(0, 3)" :key="member.id" class="member-avatar" :src="avatarForId(member.id)" alt="" loading="lazy" /><i v-if="detail.members.length > 3" class="member-avatar member-more">···</i></span>
            <span>{{ detail.members.length }} 位成员</span>
          </span>
          <!--
            记忆入口：放在标题栏右侧。
            〔为什么在这里〕它是"这个 agent 知道什么"的旁支信息，
            不该占用主对话区域，但也不该藏进设置里——
            人要能随时确认"它记住的东西对不对"。
          -->
          <button
            v-if="memoryAgentId !== null"
            type="button"
            class="memory-entry"
            :aria-expanded="memoryOpen"
            :title="`查看 ${memoryAgentName} 学到了什么`"
            @click="toggleMemory"
          >
            记忆
          </button>
          <!--
            叫停开关：协作 §18.2 要求「人可随时叫停」。
            〔为什么放在这里而不是设置里〕它是应急开关——发现 agent 互相
            刷屏时要能立刻按到。藏进设置里等于没有。
            〔为什么只关"agent 之间的自动传播"〕人自己说话当然还要能唤醒它们。
          -->
          <button
            v-if="peersPaused !== null"
            type="button"
            class="peers-toggle"
            :class="{ paused: peersPaused }"
            :disabled="peersBusy"
            :title="peersPaused ? '恢复 agent 之间互相唤醒' : '暂停 agent 之间互相唤醒（人发言仍会唤醒）'"
            @click="togglePeerPause"
          >
            {{ peersPaused ? '已叫停' : '叫停' }}
          </button>
        </div>

        <MemoryPanel
          v-if="memoryOpen && memoryData !== null"
          :agent-id="memoryAgentId ?? ''"
          :access-token="readSessionToken()"
          :overview="memoryData"
          :loading="memoryLoading"
          @refresh="loadMemory"
        />
        <div v-if="memoryOpen && memoryData === null && memoryLoading" class="inline-empty">
          正在读取记忆…
        </div>
        <div v-if="memoryOpen && memoryData === null && !memoryLoading" class="inline-empty">
          {{ memoryAgentName }} 还没有可读的记忆。
        </div>
        <div ref="messageList" class="messages" aria-live="polite" @scroll.passive="onMessageScroll" @mouseenter="onMessagesEnter">
          <div v-if="detailLoading" class="inline-empty">正在加载消息…</div>
          <template v-for="message in detail.messages" :key="message.id">
            <div v-if="message.system" class="system-message">{{ message.content }}</div>
            <div
              v-else
              class="message-item"
              :class="{ outgoing: message.own, 'is-highlighted': highlightedId === message.id }"
              :data-message-id="message.id"
            >
              <!-- agent 的消息用带过程的组件；自己的消息保持简洁 -->
              <AgentMessage
                v-if="!message.own"
                :message="message"
                :quoted="quotedOf(message)"
                @jump="jumpToMessage"
              />
              <div v-else class="bubble outgoing">
                <!-- 自己发的也带抬头：群聊里"我"也要能一眼认出来 -->
                <div class="msg-head">
                  <span class="msg-sender">{{ message.senderName }}</span>
                  <hr class="msg-rule" />
                </div>
                <div class="msg-text">{{ message.content }}</div>
              </div>
              <div class="message-meta">
                <button type="button" class="message-timestamp" :title="exactTimeKeys.has(`message-${message.id}`) ? '切换为相对时间' : '点击查看精确时间'" @click.stop="toggleTime(`message-${message.id}`)">{{ timeLabel(`message-${message.id}`, message.createdAt) }}</button>
                <span v-if="message.own" class="read-receipt" :title="receiptTitle(message)">
                  <span class="receipt-avatars" aria-hidden="true"><img v-for="member in readersFor(message).slice(0, 3)" :key="member.id" :src="avatarForId(member.id)" alt="" /><i v-if="readersFor(message).length > 3">+{{ readersFor(message).length - 3 }}</i></span>
                  {{ receiptLabel(message) }}
                </span>
              </div>
            </div>
          </template>
          <!-- 流式中的临时气泡：完整消息落盘后会由 refreshDetail 替换掉它 -->
          <div v-if="live !== null" class="message-item streaming-item">
            <AgentMessage
              :message="{
                id: `live-${live.turnId}`,
                senderId: live.agentId,
                senderName: live.agentId,
                content: live.content,
                createdAt: new Date().toISOString(),
                own: false,
                system: false,
              }"
              :streaming="true"
              :live-reasoning="live.reasoning"
              :live-content="live.content"
              :live-tools="live.tools"
            />
          </div>
          <div v-if="!detailLoading && !detail.messages.length && live === null" class="inline-empty">还没有消息，发一条开始协作吧。</div>
        </div>
        <p v-if="messageError" class="composer-error" role="alert">{{ messageError }}</p>
        <div class="composer">
          <div class="composer-tools">
            <button type="button" aria-label="表情" title="表情功能暂未开放" disabled><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" /><path d="M7 12c.8 1 1.8 1.5 3 1.5s2.2-.5 3-1.5M7.5 8h.01M12.5 8h.01" /></svg></button>
            <button type="button" aria-label="附件" title="附件功能暂未开放" disabled><svg viewBox="0 0 20 20"><path d="m7 10.5 4.8-4.8a2.6 2.6 0 0 1 3.7 3.7L9 15.9a4 4 0 0 1-5.7-5.7l6.4-6.4" /></svg></button>
          </div>
          <textarea v-model="draft" class="composer-input" rows="1" :placeholder="`发送给 ${detail.name}`" aria-label="消息内容" @input="resizeComposer" @compositionend="resizeComposer" />
          <button type="button" class="composer-send" :disabled="!draft.trim() || sending" @click="send">{{ sending ? '发送中' : '发送' }}</button>
        </div>
      </template>
      <div v-else class="chat-empty">
        <strong>{{ loading ? '正在准备会话…' : '选择一个会话开始协作' }}</strong>
        <p>{{ error || '左侧会话来自团队真实的成员关系与消息记录。' }}</p>
        <button v-if="error" type="button" class="list-add" @click="loadConversations">重试</button>
      </div>
    </div>

    <Teleport to="body">
      <div v-if="newConversationOpen" class="im-dialog-overlay" role="presentation" @pointerdown.self="newConversationOpen = false">
        <section class="im-dialog" role="dialog" aria-modal="true" aria-labelledby="new-conversation-title">
          <header><div><h2 id="new-conversation-title">新建会话</h2><p>选择一位成员开始私聊，或选择多位成员创建群聊。</p></div><button type="button" aria-label="关闭" @click="newConversationOpen = false"><svg viewBox="0 0 20 20"><path d="m5 5 10 10M15 5 5 15" /></svg></button></header>
          <label class="im-field"><span>群聊名称（多选时必填）</span><input v-model="groupName" maxlength="100" placeholder="例如：项目研发群" /></label>
          <div class="contact-picker">
            <button v-for="contact in contacts" :key="contact.id" type="button" class="contact-option" :class="{ selected: selectedContacts.includes(contact.id) }" @click="toggleContact(contact.id)">
              <img class="person" :src="avatarForId(contact.id)" alt="" loading="lazy" />
              <span><strong>{{ contact.displayName }}</strong><small>{{ contact.department || '未分配部门' }}<template v-if="contact.jobTitle"> · {{ contact.jobTitle }}</template></small></span>
              <span class="contact-check">{{ selectedContacts.includes(contact.id) ? '✓' : '' }}</span>
            </button>
            <p v-if="!contacts.length" class="inline-empty">暂无其他联系人。</p>
          </div>
          <p v-if="newConversationError" class="composer-error" role="alert">{{ newConversationError }}</p>
          <footer><button type="button" class="im-button secondary" @click="newConversationOpen = false">取消</button><button type="button" class="im-button" :disabled="creating" @click="createNewConversation">{{ creating ? '创建中…' : '创建会话' }}</button></footer>
        </section>
      </div>
    </Teleport>
  </section>
</template>
