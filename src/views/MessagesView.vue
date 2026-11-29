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
import MarkdownBody from '../components/MarkdownBody.vue';
import MessageAttachments from '../components/MessageAttachments.vue';
import { createUnreadState, updateUnread, type UnreadState } from '../../local/src/unread-burst.js';
import { subscribeStream, type StreamEvent } from '../api/stream';
import { applySquircle, OUTER_RADIUS, INNER_RADIUS } from '../lib/squircle-apply';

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

/**
 * 未读 burst（P1）。
 *
 * 〔为什么是 burst 而不是条数〕agent 一轮回答会拆成多条消息（同 burstId）。
 * 实测 seq 445–449 是同一轮的 5 条碎片 —— 按条计数会说"5 条新消息"，
 * 但实际只有 1 个回答。那个数字会骗人。
 *
 * 〔为什么不用服务端未读标记〕消息可能被全量刷新，我们没有"已读游标"。
 * 这里维护一个"已见过的 burst 键"集合：新出现的键才算未读。
 */
const unread = ref<UnreadState>(createUnreadState());

let unsubscribe: (() => void) | null = null;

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
/** 三个承载 squircle 的元素（外层玻璃壳 / 内层两块）。 */
const chatViewEl = ref<HTMLElement | null>(null);
const chatListEl = ref<HTMLElement | null>(null);
const chatMainEl = ref<HTMLElement | null>(null);
/** 卸载时释放 ResizeObserver。 */
let disposeSquircle: (() => void) | null = null;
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
    /*
     * 切换会话：未读状态要**重新开始**。
     * 〔为什么不能保留〕"已见过的 burst 键"属于上一个会话，
     * 混在一起会让新会话的第一批消息被当成"已见过"。
     */
    unread.value = createUnreadState();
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
/**
 * 给面板套上 squircle（曲率连续圆角）。
 *
 * 〔为什么只圆外侧两角的内层〕`.chat-list` 与 `.chat-main` 是并排的两块，
 * 它们**合起来**才是内层的一个圆角矩形。全圆会让中间接缝处出现两段多余的弧。
 * 所以：列表只圆左两角、会话区只圆右两角。
 *
 * 〔为什么外层要等 nextTick〕`clientWidth/clientHeight` 需要布局完成。
 */
function applyPanelSquircle(): void {
  disposeSquircle?.();
  disposeSquircle = null;

  const outer = chatViewEl.value;
  const list = chatListEl.value;
  const main = chatMainEl.value;
  if (outer === null || list === null || main === null) return;

  const disposers: Array<() => void> = [
    applySquircle(outer, { radius: OUTER_RADIUS }),
    applySquircle(list, {
      radius: { topLeft: INNER_RADIUS, bottomLeft: INNER_RADIUS, topRight: 0, bottomRight: 0 },
    }),
    applySquircle(main, {
      radius: { topRight: INNER_RADIUS, bottomRight: INNER_RADIUS, topLeft: 0, bottomLeft: 0 },
    }),
  ];

  disposeSquircle = () => {
    for (const d of disposers) d();
  };
}

/**
 * 用当前消息列表重算未读（P1）。
 *
 * 〔为什么单独一个函数〕两条路径都要调用：
 *   ① `refreshDetail`（消息落盘）
 *   ② 切换会话 / 首屏
 * 集中一处避免两边的判断不一致。
 */
function syncUnread(messages: Array<{ id: string; burstId?: string | null; senderId?: string }>): void {
  const next = updateUnread(unread.value, messages, atBottom.value);
  if (next !== unread.value) unread.value = next;
}

/** 滚到最新并清未读（点击提示条时调）。 */
async function jumpToLatest(): Promise<void> {
  atBottom.value = true;
  unread.value = { ...unread.value, unread: 0 };
  await scrollToBottom(true);
}

async function scrollToBottom(force = false): Promise<void> {
  await nextTick();
  const el = messageList.value;
  if (el === null) return;
  /*
   * 〔为什么在这里同步留白〕nextTick 之后 DOM 已就位，能量到输入框真实高度。
   * 切换会话、首屏加载都会走这里——比只在 resizeComposer 里调可靠得多
   * （后者只在用户打字变高时才触发）。
   */
  syncComposerReserve();
  // 切会话/首屏后尺寸可能变，路径需要重算
  applyPanelSquircle();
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
  const wasAtBottom = atBottom.value;
  atBottom.value = distance <= BOTTOM_TOLERANCE;
  /*
   * ★ 用户自己滚回底部 → 未读清零（P1）。
   * 〔为什么在这里而不是等下一次 refreshDetail〕
   * 用户滚到底的瞬间就应该看到提示条消失，
   * 而不是等下一轮消息到达才消失。
   */
  if (atBottom.value && !wasAtBottom) {
    syncUnread(detail.value?.messages ?? []);
  }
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

    /*
     * ★ 先更新未读（P1），再决定是否滚到底。
     *
     * 〔为什么要先更新〕`scrollToBottom` 会读 `atBottom`；
     * 而"新消息算不算未读"也依赖 `atBottom`。
     * 两者必须在**同一时刻**判断，否则会出现
     * "滚到底了但未读没清零"或"离开底部却没收未读"。
     */
    syncUnread(next.messages);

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
  const next = Math.min(Math.min(142, window.innerHeight * 0.2), Math.max(42, field.scrollHeight));
  field.style.height = `${next}px`;
  field.style.overflowY = field.scrollHeight > field.clientHeight ? 'auto' : 'hidden';
  syncComposerReserve();
}

/**
 * 把悬浮输入框的实际高度写进 CSS 变量，让消息区留出同样的底部空间。
 *
 * 〔为什么量 offsetHeight 而不是自己算〕输入框是 grid（工具栏 30 + 输入区 1fr），
 * 真实高度受字号、行高、内边距影响，手算会和渲染结果漂移。
 * 量一次比算一次可靠。
 *
 * 〔为什么 + 12 + 28〕
 *   +12 = .composer 的 bottom: 12px（它离容器底还有 12px）
 *   +28 = 呼吸空间；不留会让最后一条贴着输入框上沿
 */
function syncComposerReserve(): void {
  const composer = document.querySelector<HTMLElement>('.chat-main .composer');
  if (composer === null) return;
  const reserve = composer.offsetHeight + 12 + 28;
  document.documentElement.style.setProperty('--composer-reserve', `${reserve}px`);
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
  // 首屏也同步一次：scrollToBottom 不一定被调用（还没选中会话）
  void nextTick().then(() => {
    syncComposerReserve();
    applyPanelSquircle();
  });
  relativeTimeTimer = window.setInterval(() => { relativeNow.value = Date.now(); }, 30000);
  readStateTimer = window.setInterval(() => { void refreshReadStates(); }, 15000);
});
onBeforeUnmount(() => {
  disposeSquircle?.();
  disposeSquircle = null;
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
  <section ref="chatViewEl" class="view chat-view active" aria-label="消息">
    <aside ref="chatListEl" class="chat-list">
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

    <div ref="chatMainEl" class="chat-main">
      <template v-if="detail">
        <div class="chat-title">
          <strong>{{ detail.name }}</strong>
          <span class="member-summary" :aria-label="`共 ${detail.members.length} 位成员`" :title="detail.members.map((member) => member.name).join('、')">
            <span class="member-stack" aria-hidden="true"><img v-for="member in detail.members.slice(0, 3)" :key="member.id" class="member-avatar" :src="avatarForId(member.id)" alt="" loading="lazy" /><i v-if="detail.members.length > 3" class="member-avatar member-more">···</i></span>
            <span>{{ detail.members.length }} 位成员</span>
          </span>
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
                            :conversation-id="detail?.id ?? ''"
              />
              <div v-else class="bubble outgoing">
                <!-- 自己发的也带抬头：群聊里"我"也要能一眼认出来 -->
                <div class="msg-head">
                  <span class="msg-sender">{{ message.senderName }}</span>
                  <hr class="msg-rule" />
                </div>
                <!--
                  ★ 消息正文走 markdown 渲染（第 90 轮，R1）。
                  〔为什么不再直接插值〕真实数据里 112 条消息含行内代码，
                  之前每一处反引号都原样显示（`docs/render-design.md §4.2.1`）。
                  `MarkdownBody` 内部用 Vue 插值，**没有 v-html**（§7.3）。
                -->
                <div class="msg-text"><MarkdownBody :text="message.content" compact :conversation-id="detail?.id ?? ''" /></div>
                <!--
                  ★ 附件（R5）。
                  〔为什么放在正文之后〕正文是这个人在说什么，附件是附带的东西。
                  先读话，再看附件 —— 与 §8.6「注意力可折叠」的次序一致。
                -->
                <MessageAttachments
                  v-if="message.refs !== undefined && message.refs.length > 0"
                  :refs="message.refs"
                  :conversation-id="detail?.id ?? ''"
                />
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
                        :conversation-id="detail?.id ?? ''"
            />
          </div>
          <div v-if="!detailLoading && !detail.messages.length && live === null" class="inline-empty">还没有消息，发一条开始协作吧。</div>
        </div>
        <!--
          ★ 新消息提示条（P0）。
          〔为什么要有〕你往上读的时候新回答来了，现在的实现**完全不打扰**
          —— 但也不告诉你。你会错过它。
          〔为什么不直接滚到底〕那会把你的阅读位置推走。§8.6「注意力可折叠」
          说的是"要不要推到你面前"，不是"替你决定看哪条"。
          〔为什么用 z-index 3〕它悬在消息区之上，与 composer 同层（第 78 轮的层级模型）。
        -->
        <button
          v-if="unread.unread > 0 && !atBottom"
          type="button"
          class="unread-pill"
          :aria-label="`有 ${unread.unread} 条新回复，点击跳到最新`"
          @click="jumpToLatest"
        >
          <span class="unread-count">{{ unread.unread }}</span>
          <span class="unread-text">{{ unread.unread === 1 ? '条新回复' : '条新回复' }}</span>
          <span class="unread-arrow" aria-hidden="true">↓</span>
        </button>

        <p v-if="messageError" class="composer-error" role="alert">{{ messageError }}</p>
        <!--
          ★ DOM 顺序 = 视觉顺序 = Tab 顺序。
          原来是「工具栏 → 输入 → 发送」，视觉上工具栏在最上，
          但发送按钮在右边，三者顺序对不上。改成「输入 → 工具栏 → 发送」，
          Tab 键从输入框走到底部按钮，和眼睛看到的一致。
        -->
        <div class="composer">
          <textarea v-model="draft" class="composer-input" rows="1" :placeholder="`发送给 ${detail.name}`" aria-label="消息内容" @input="resizeComposer" @compositionend="resizeComposer" />
          <div class="composer-tools">
            <button type="button" aria-label="表情" title="表情功能暂未开放" disabled><svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="7" /><path d="M7 12c.8 1 1.8 1.5 3 1.5s2.2-.5 3-1.5M7.5 8h.01M12.5 8h.01" /></svg></button>
            <button type="button" aria-label="附件" title="附件功能暂未开放" disabled><svg viewBox="0 0 20 20"><path d="m7 10.5 4.8-4.8a2.6 2.6 0 0 1 3.7 3.7L9 15.9a4 4 0 0 1-5.7-5.7l6.4-6.4" /></svg></button>
          </div>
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
