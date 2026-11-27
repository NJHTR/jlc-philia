<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  createConversation, getConversation, listContacts, listConversations,
  getConversationReadStates, markConversationRead, sendMessage,
} from '../api/chat';
import { authState } from '../auth/session';
import type { ChatMessage, Contact, ConversationDetail, ConversationSummary } from '../types/chat';
import { avatarForId } from '../utils/avatar';
import { formatExactDateTime, formatRelativeDateTime } from '../utils/format';
import AgentActivityPanel from '../components/AgentActivityPanel.vue';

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
    await scrollToBottom();
  } catch (cause) {
    messageError.value = cause instanceof Error ? cause.message : '无法加载会话内容。';
  } finally {
    detailLoading.value = false;
  }
}

async function scrollToBottom() {
  await nextTick();
  if (messageList.value) messageList.value.scrollTop = messageList.value.scrollHeight;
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
  relativeTimeTimer = window.setInterval(() => { relativeNow.value = Date.now(); }, 30000);
  readStateTimer = window.setInterval(() => { void refreshReadStates(); }, 15000);
});
onBeforeUnmount(() => {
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
        </div>
        <div ref="messageList" class="messages" aria-live="polite">
          <div v-if="detailLoading" class="inline-empty">正在加载消息…</div>
          <template v-for="message in detail.messages" :key="message.id">
            <div v-if="message.system" class="system-message">{{ message.content }}</div>
            <div v-else class="message-item" :class="{ outgoing: message.own }">
              <div class="bubble" :class="{ outgoing: message.own }">
                <span v-if="detail.group && !message.own" class="bubble-sender">{{ senderLabel(message) }}</span>
                {{ message.content }}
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
          <div v-if="!detailLoading && !detail.messages.length" class="inline-empty">还没有消息，发一条开始协作吧。</div>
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
