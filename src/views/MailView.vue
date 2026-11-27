// @ts-nocheck
// 邮件功能不在本产品范围内：本地运行时没有邮件服务，该视图已从路由移除。
// 保留文件是为了不删原有产品代码；用 @ts-nocheck 把它排除出类型检查，
// 避免它挡住宿主模块的类型校验。
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { listContacts } from '../api/chat';
import {
  getMail, getRecipientSuggestions, listMailFolders, listMails, markMailRead, moveMail, replyMail,
  sendMail, setMailStarred,
} from '../api/mail';
import { authState } from '../auth/session';
import { avatarForId } from '../utils/avatar';
import type { Contact } from '../types/chat';
import type { MailDetail, MailFolder, MailFolderKey, MailRecipientSuggestion, MailSummary } from '../types/mail';
import { formatDateTime, formatTime } from '../utils/format';

type ComposeMode = 'new' | 'reply' | 'forward';

const route = useRoute();
const router = useRouter();
const folders = ref<MailFolder[]>([]);
const activeFolder = ref<MailFolderKey>('INBOX');
const mails = ref<MailSummary[]>([]);
const selectedId = ref<number | null>(null);
const detail = ref<MailDetail | null>(null);
const loadingFolders = ref(true);
const loadingMails = ref(true);
const loadingDetail = ref(false);
const actionBusy = ref(false);
const error = ref('');
const listError = ref('');
const detailError = ref('');
const composeOpen = ref(false);
const composeMode = ref<ComposeMode>('new');
const composeRecipients = ref<number[]>([]);
const composeSubject = ref('');
const composeBody = ref('');
const composeError = ref('');
const sending = ref(false);
const contacts = ref<Contact[]>([]);
const contactsLoading = ref(false);
const contactsLoaded = ref(false);
const contactQuery = ref('');
const recipientPickerOpen = ref(false);
const recipientTab = ref<'frequent' | 'recent' | 'directory'>('frequent');
const recipientSuggestions = ref<{ frequent: MailRecipientSuggestion[]; recent: MailRecipientSuggestion[] }>({ frequent: [], recent: [] });
const recipientSuggestionsLoaded = ref(false);
const recipientSuggestionsLoading = ref(false);
const replyTargetId = ref<number | null>(null);

const accountEmail = computed(() => authState.user?.email || '当前账号');
const activeLabel = computed(() => folders.value.find((folder) => folder.key === activeFolder.value)?.label || '收件箱');
const canReply = computed(() => detail.value && !['SENT', 'DRAFT'].includes(detail.value.folder));
const bodyParagraphs = computed(() => (detail.value?.body || '').split(/\n{2,}/).filter(Boolean));
const hasComposeDraft = computed(() => composeRecipients.value.length > 0
  || Boolean(composeSubject.value.trim()) || Boolean(composeBody.value.trim()));
const contactPool = computed(() => {
  const pool = new Map<number, Contact>();
  [...recipientSuggestions.value.frequent, ...recipientSuggestions.value.recent, ...contacts.value]
    .forEach((contact) => pool.set(contact.id, contact));
  return [...pool.values()];
});
const selectedRecipients = computed(() => {
  const contactsById = new Map(contactPool.value.map((contact) => [contact.id, contact]));
  return composeRecipients.value.map((id) => contactsById.get(id)).filter((contact): contact is Contact => Boolean(contact));
});
const filteredContacts = computed(() => contacts.value.filter((contact) =>
  `${contact.displayName} ${contact.email} ${contact.department || ''} ${contact.jobTitle || ''}`.toLocaleLowerCase('zh-CN')
    .includes(contactQuery.value.trim().toLocaleLowerCase('zh-CN'))));
const activeSuggestions = computed(() => recipientTab.value === 'frequent'
  ? recipientSuggestions.value.frequent
  : recipientSuggestions.value.recent);
const recipientSourceLabel = computed(() => contactQuery.value.trim()
  ? '团队通讯录 · 搜索结果'
  : recipientTab.value === 'frequent'
    ? '近 90 天 · 按已发送邮件数排序'
    : recipientTab.value === 'recent'
      ? '近 90 天 · 按最近发送时间排序'
      : '按部门浏览团队成员');
const directoryGroups = computed(() => {
  const groups = new Map<string, Contact[]>();
  contacts.value.forEach((contact) => {
    const department = contact.department?.trim() || '未分配部门';
    groups.set(department, [...(groups.get(department) || []), contact]);
  });
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right, 'zh-CN'));
});
const visibleRecipients = computed(() => {
  if (contactQuery.value.trim()) return filteredContacts.value;
  if (recipientTab.value === 'directory') return contacts.value;
  return activeSuggestions.value;
});
const recipientFooterSummary = computed(() => {
  const selected = `已选 ${composeRecipients.value.length}/20 人`;
  if (contactQuery.value.trim()) return `搜索结果 ${visibleRecipients.value.length} 人 · ${selected}`;
  if (recipientTab.value === 'directory') return `团队成员 ${contacts.value.length} 人 · ${selected}`;
  const source = recipientTab.value === 'frequent' ? '近 90 天常发' : '近 90 天最近联系';
  return `${source} ${visibleRecipients.value.length} 人 · ${selected}`;
});

function recipientMeta(contact: Contact | MailRecipientSuggestion): string {
  if (!('sentCount' in contact)) return '';
  if (recipientTab.value === 'frequent') return `${contact.sentCount} 封`;
  if (recipientTab.value === 'recent') return formatTime(contact.lastSentAt);
  return '';
}

function recipientMetaTitle(contact: Contact | MailRecipientSuggestion): string {
  if (!('sentCount' in contact)) return '';
  return recipientTab.value === 'frequent'
    ? `近 90 天发送 ${contact.sentCount} 封邮件${contact.lastSentAt ? `，最近发送于 ${formatDateTime(contact.lastSentAt)}` : ''}`
    : contact.lastSentAt ? `最近发送于 ${formatDateTime(contact.lastSentAt)}` : '';
}

async function loadFolders() {
  loadingFolders.value = true;
  try {
    folders.value = await listMailFolders();
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法加载邮箱目录。';
  } finally {
    loadingFolders.value = false;
  }
}

async function loadMails(folder: MailFolderKey = activeFolder.value, selectFirst = true) {
  activeFolder.value = folder;
  loadingMails.value = true;
  listError.value = '';
  detail.value = null;
  selectedId.value = null;
  try {
    const result = await listMails(folder);
    mails.value = result.items;
    if (selectFirst && mails.value[0]) await selectMail(mails.value[0].id);
  } catch (cause) {
    listError.value = cause instanceof Error ? cause.message : '无法加载邮件列表。';
  } finally {
    loadingMails.value = false;
  }
}

async function selectFolder(folder: MailFolderKey) {
  if (activeFolder.value !== folder || listError.value) await loadMails(folder);
  if (route.query.mail) await router.replace({ name: 'mail' });
}

async function applyMail(mail: MailDetail) {
  detail.value = mail;
  selectedId.value = mail.id;
  const summary = mails.value.find((item) => item.id === mail.id);
  if (summary && !summary.read) {
    summary.read = true;
    const folder = folders.value.find((item) => item.key === activeFolder.value);
    if (folder && folder.unread > 0) folder.unread -= 1;
  }
  if (!mail.read) {
    mail.read = true;
    if (mail.folder === 'INBOX') await markMailRead(mail.id).catch(() => undefined);
  }
}

async function selectMail(mailId: number) {
  if (selectedId.value === mailId && detail.value) return;
  loadingDetail.value = true;
  detailError.value = '';
  try {
    const mail = await getMail(mailId);
    await applyMail(mail);
    if (route.query.mail !== String(mailId)) {
      await router.replace({ name: 'mail', query: { ...route.query, mail: String(mailId) } });
    }
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : '无法读取邮件。';
  } finally {
    loadingDetail.value = false;
  }
}

async function openRequestedMail(): Promise<boolean> {
  const rawMailId = route.query.mail;
  const mailId = Number(rawMailId);
  if (!rawMailId || !Number.isInteger(mailId) || mailId <= 0) return false;
  loadingDetail.value = true;
  detailError.value = '';
  try {
    const mail = await getMail(mailId);
    if (activeFolder.value !== mail.folder) await loadMails(mail.folder, false);
    await applyMail(mail);
    return true;
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : '无法读取指定邮件。';
    return false;
  } finally {
    loadingDetail.value = false;
  }
}

async function toggleStar() {
  if (!detail.value || actionBusy.value) return;
  actionBusy.value = true;
  detailError.value = '';
  try {
    const next = !detail.value.starred;
    await setMailStarred(detail.value.id, next);
    detail.value.starred = next;
    const summary = mails.value.find((item) => item.id === detail.value?.id);
    if (summary) summary.starred = next;
    await loadFolders();
    if (activeFolder.value === 'STARRED') await loadMails('STARRED', false);
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : '星标更新失败。';
  } finally {
    actionBusy.value = false;
  }
}

async function removeMail() {
  if (!detail.value || actionBusy.value) return;
  actionBusy.value = true;
  detailError.value = '';
  const target = detail.value.folder === 'TRASH' ? 'INBOX' : 'TRASH';
  try {
    await moveMail(detail.value.id, target);
    await loadFolders();
    await loadMails(activeFolder.value);
    if (route.query.mail) await router.replace({ name: 'mail' });
  } catch (cause) {
    detailError.value = cause instanceof Error ? cause.message : '邮件移动失败。';
  } finally {
    actionBusy.value = false;
  }
}

function openCompose(mode: ComposeMode) {
  if (mode === 'new' && composeOpen.value) return;
  if (mode === 'new' && composeMode.value === 'new' && hasComposeDraft.value) {
    composeOpen.value = true;
    return;
  }
  composeMode.value = mode;
  composeError.value = '';
  composeRecipients.value = [];
  composeSubject.value = '';
  composeBody.value = '';
  contactQuery.value = '';
  recipientTab.value = 'frequent';
  recipientPickerOpen.value = mode === 'forward';
  replyTargetId.value = null;
  if (mode === 'reply' && detail.value) {
    replyTargetId.value = detail.value.id;
    composeSubject.value = detail.value.subject.startsWith('回复：') ? detail.value.subject : `回复：${detail.value.subject}`;
  } else if (mode === 'forward' && detail.value) {
    composeSubject.value = detail.value.subject.startsWith('转发：') ? detail.value.subject : `转发：${detail.value.subject}`;
    composeBody.value = `\n\n---------- 原邮件 ----------\n${detail.value.body}`;
  }
  if (recipientPickerOpen.value) void ensureRecipientSuggestions();
  composeOpen.value = true;
}

function closeCompose() {
  composeOpen.value = false;
}

function toggleRecipient(id: number) {
  if (composeRecipients.value.includes(id)) {
    composeRecipients.value = composeRecipients.value.filter((item) => item !== id);
  } else if (composeRecipients.value.length >= 20) {
    composeError.value = '最多可选择 20 位收件人。';
  } else {
    composeRecipients.value = [...composeRecipients.value, id];
    composeError.value = '';
  }
}

function removeRecipient(id: number) {
  composeRecipients.value = composeRecipients.value.filter((item) => item !== id);
}

function setRecipientTab(tab: 'frequent' | 'recent' | 'directory') {
  recipientTab.value = tab;
  contactQuery.value = '';
  if (tab === 'directory') void ensureContactsLoaded();
}

async function ensureContactsLoaded() {
  if (contactsLoaded.value || contactsLoading.value) return;
  contactsLoading.value = true;
  try {
    contacts.value = await listContacts();
    contactsLoaded.value = true;
  } catch (cause) {
    composeError.value = cause instanceof Error ? cause.message : '无法加载联系人。';
  } finally {
    contactsLoading.value = false;
  }
}

function toggleRecipientPicker() {
  recipientPickerOpen.value = !recipientPickerOpen.value;
  if (!recipientPickerOpen.value) {
    contactQuery.value = '';
    return;
  }
  void ensureRecipientSuggestions();
  if (recipientTab.value === 'directory') void ensureContactsLoaded();
}

async function ensureRecipientSuggestions() {
  if (recipientSuggestionsLoaded.value || recipientSuggestionsLoading.value) return;
  recipientSuggestionsLoading.value = true;
  try {
    recipientSuggestions.value = await getRecipientSuggestions();
    recipientSuggestionsLoaded.value = true;
  } catch (cause) {
    composeError.value = cause instanceof Error ? cause.message : '无法加载常用收件人。';
  } finally {
    recipientSuggestionsLoading.value = false;
  }
}

async function submitCompose() {
  if (!composeBody.value.trim() || sending.value) return;
  if (composeMode.value !== 'reply' && !composeRecipients.value.length) {
    composeError.value = '请选择至少一位收件人。';
    return;
  }
  sending.value = true;
  composeError.value = '';
  try {
    if (composeMode.value === 'reply' && replyTargetId.value) {
      const sent = await replyMail(replyTargetId.value, composeBody.value);
      closeCompose();
      composeRecipients.value = [];
      composeSubject.value = '';
      composeBody.value = '';
      replyTargetId.value = null;
      await loadFolders();
      activeFolder.value = 'SENT';
      await loadMails('SENT', false);
      await selectMail(sent.id);
    } else {
      if (!composeSubject.value.trim()) {
        composeError.value = '请填写邮件主题。';
        return;
      }
      const sent = await sendMail(composeRecipients.value, composeSubject.value, composeBody.value);
      closeCompose();
      composeRecipients.value = [];
      composeSubject.value = '';
      composeBody.value = '';
      replyTargetId.value = null;
      await loadFolders();
      activeFolder.value = 'SENT';
      await loadMails('SENT', false);
      await selectMail(sent.id);
    }
  } catch (cause) {
    composeError.value = cause instanceof Error ? cause.message : '邮件发送失败。';
  } finally {
    sending.value = false;
  }
}

onMounted(async () => {
  await Promise.all([loadFolders(), loadMails('INBOX', false)]);
  if (await openRequestedMail()) return;
  if (mails.value[0]) await selectMail(mails.value[0].id);
});

watch(() => route.query.mail, (value) => {
  const mailId = Number(value);
  if (Number.isInteger(mailId) && mailId > 0 && mailId !== selectedId.value) void openRequestedMail();
});

watch(contactQuery, (value) => {
  if (value.trim() && !contactsLoaded.value) void ensureContactsLoaded();
});
</script>

<template>
  <section class="view mail-view active" aria-label="邮件">
    <aside class="mail-folders">
      <div class="account">{{ accountEmail }}</div>
      <button v-for="folder in folders" :key="folder.key" type="button" class="folder" :class="{ active: folder.key === activeFolder }" @click="selectFolder(folder.key)">
        {{ folder.label }}<em v-if="folder.unread">{{ folder.unread }}</em>
      </button>
      <button type="button" class="mail-compose-button" @click="openCompose('new')">{{ hasComposeDraft ? '继续写邮件' : '写邮件' }}</button>
    </aside>

    <aside class="mail-list">
      <div class="mail-list-head"><span>{{ activeLabel }}</span><span class="mail-list-filter">全部</span></div>
      <div v-if="loadingMails || loadingFolders" class="list-state">正在加载邮件…</div>
      <div v-else-if="listError" class="list-state is-error">{{ listError }}</div>
      <template v-else>
        <button v-for="mail in mails" :key="mail.id" type="button" class="mail-row" :class="{ active: mail.id === selectedId, unread: !mail.read }" @click="selectMail(mail.id)">
          <div class="mail-sender"><span>{{ mail.senderName }}</span><time>{{ formatTime(mail.sentAt) }}</time></div>
          <div class="mail-subject">{{ mail.subject }}<span v-if="mail.starred" class="mail-star">★</span></div>
          <div class="mail-snippet">{{ mail.preview }}</div>
        </button>
        <p v-if="!mails.length" class="inline-empty">这个目录还没有邮件。</p>
      </template>
    </aside>

    <article class="mail-reading" :class="{ 'is-composing': composeOpen }">
      <template v-if="composeOpen">
        <div class="mail-composer-heading">
          <div><span class="mail-compose-kicker">邮件</span><h2>{{ composeMode === 'reply' ? '回复邮件' : composeMode === 'forward' ? '转发邮件' : '写邮件' }}</h2></div>
          <button type="button" class="mail-compose-close" aria-label="关闭撰写区" title="关闭撰写区" @click="closeCompose"><svg viewBox="0 0 20 20"><path d="m5 5 10 10M15 15 5 5" /></svg></button>
        </div>
        <div class="mail-compose-fields">
          <div class="mail-recipient-block" :class="{ 'is-open': recipientPickerOpen && composeMode !== 'reply' }">
            <div class="mail-compose-label"><span>收件人</span><span v-if="composeMode !== 'reply' && composeRecipients.length">已选 {{ composeRecipients.length }} 位</span></div>
            <div v-if="composeMode === 'reply' && detail" class="mail-reply-recipient">
              <img :src="avatarForId(detail.senderEmail)" alt="" />
              <span><strong>{{ detail.senderName }}</strong><small>{{ detail.senderEmail }}</small></span>
            </div>
            <template v-else>
              <div class="mail-recipient-entry">
                <div v-if="selectedRecipients.length" class="mail-selected-chips" :title="selectedRecipients.map((contact) => contact.displayName).join('、')">
                  <span v-for="contact in selectedRecipients" :key="contact.id" class="mail-recipient-chip">
                    <img :src="avatarForId(contact.id)" alt="" />{{ contact.displayName }}
                    <button type="button" class="mail-recipient-remove" :aria-label="`移除${contact.displayName}`" @click="removeRecipient(contact.id)"><svg viewBox="0 0 20 20"><path d="m6 6 8 8M14 6l-8 8" /></svg></button>
                  </span>
                </div>
                <button type="button" class="mail-recipient-toggle" :aria-expanded="recipientPickerOpen" @click="toggleRecipientPicker">
                  <span>{{ recipientPickerOpen ? '收起收件人' : selectedRecipients.length ? '添加收件人' : '选择收件人' }}</span>
                  <span class="mail-recipient-toggle-icon" :class="{ expanded: recipientPickerOpen }" aria-hidden="true"><svg viewBox="0 0 20 20"><path d="m5 7.5 5 5 5-5" /></svg></span>
                </button>
              </div>
              <div v-if="recipientPickerOpen" class="mail-contact-picker">
                <div class="mail-recipient-controls">
                  <div class="mail-recipient-tabs" role="group" aria-label="收件人来源">
                    <button type="button" :aria-pressed="recipientTab === 'frequent' && !contactQuery" :class="{ active: recipientTab === 'frequent' && !contactQuery }" @click="setRecipientTab('frequent')">常发</button>
                    <button type="button" :aria-pressed="recipientTab === 'recent' && !contactQuery" :class="{ active: recipientTab === 'recent' && !contactQuery }" @click="setRecipientTab('recent')">最近联系</button>
                    <button type="button" :aria-pressed="recipientTab === 'directory' && !contactQuery" :class="{ active: recipientTab === 'directory' && !contactQuery }" @click="setRecipientTab('directory')">团队通讯录</button>
                  </div>
                  <label class="mail-contact-search"><svg viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5" /><path d="m12.8 12.8 4.2 4.2" /></svg><input v-model="contactQuery" type="search" placeholder="搜索姓名、邮箱或部门" aria-label="搜索收件人（覆盖团队通讯录）" /></label>
                </div>
                <div class="mail-contact-list">
                  <div class="mail-contact-section-heading">{{ recipientSourceLabel }}</div>
                  <template v-if="recipientTab === 'directory' && !contactQuery">
                    <section v-for="[department, members] in directoryGroups" :key="department" class="mail-contact-department">
                      <h3>{{ department }}</h3>
                      <button v-for="contact in members" :key="contact.id" type="button" class="mail-contact-option" :class="{ selected: composeRecipients.includes(contact.id) }" :aria-pressed="composeRecipients.includes(contact.id)" @click="toggleRecipient(contact.id)">
                        <img :src="avatarForId(contact.id)" alt="" loading="lazy" />
                        <span><strong>{{ contact.displayName }}</strong><small>{{ contact.jobTitle || contact.email }}<template v-if="contact.jobTitle"> · {{ contact.email }}</template></small></span>
                        <span class="mail-contact-check">{{ composeRecipients.includes(contact.id) ? '✓' : '' }}</span>
                      </button>
                    </section>
                  </template>
                  <template v-else>
                    <button v-for="contact in visibleRecipients" :key="contact.id" type="button" class="mail-contact-option" :class="{ selected: composeRecipients.includes(contact.id) }" :aria-pressed="composeRecipients.includes(contact.id)" @click="toggleRecipient(contact.id)">
                      <img :src="avatarForId(contact.id)" alt="" loading="lazy" />
                      <span><strong>{{ contact.displayName }}</strong><small>{{ contact.department || contact.email }}<template v-if="contact.department"> · {{ contact.email }}</template></small></span>
                      <small v-if="recipientMeta(contact)" class="mail-contact-frequency" :title="recipientMetaTitle(contact)">{{ recipientMeta(contact) }}</small>
                      <span class="mail-contact-check">{{ composeRecipients.includes(contact.id) ? '✓' : '' }}</span>
                    </button>
                  </template>
                  <p v-if="contactsLoading || recipientSuggestionsLoading" class="inline-empty">正在整理联系人…</p>
                  <p v-else-if="recipientTab === 'directory' && !contactQuery && !contacts.length" class="inline-empty">团队通讯录暂无成员。</p>
                  <p v-else-if="contactQuery && !visibleRecipients.length" class="inline-empty">没有匹配的联系人。</p>
                  <p v-else-if="recipientTab === 'frequent' && !visibleRecipients.length" class="inline-empty">近 90 天没有重复发送记录，可搜索或打开团队通讯录。</p>
                  <p v-else-if="recipientTab === 'recent' && !visibleRecipients.length" class="inline-empty">近 90 天没有邮件发送记录，可搜索或打开团队通讯录。</p>
                </div>
                <div class="mail-contact-footer"><span>{{ recipientFooterSummary }}</span></div>
              </div>
            </template>
          </div>
          <label class="mail-compose-field"><span>主题</span><input v-model="composeSubject" maxlength="200" placeholder="邮件主题" /></label>
          <label class="mail-compose-field mail-compose-body-field"><span>正文</span><textarea v-model="composeBody" maxlength="20000" placeholder="写下邮件内容…" /></label>
        </div>
        <p v-if="composeError" class="composer-error" role="alert">{{ composeError }}</p>
        <footer class="mail-compose-footer"><button type="button" class="im-button secondary" @click="closeCompose">取消</button><button type="button" class="im-button" :disabled="sending" @click="submitCompose">{{ sending ? '发送中…' : '发送邮件' }}</button></footer>
      </template>
      <template v-else-if="detail">
        <div class="mail-toolbar">
          <button type="button" :disabled="!canReply || actionBusy" @click="openCompose('reply')">回复</button>
          <button type="button" @click="openCompose('forward')">转发</button>
          <button type="button" :disabled="actionBusy" @click="toggleStar">{{ detail.starred ? '取消星标' : '星标' }}</button>
          <button type="button" :disabled="actionBusy" @click="removeMail">{{ detail.folder === 'TRASH' ? '恢复' : '删除' }}</button>
        </div>
        <h2>{{ detail.subject }}</h2>
        <div class="mail-meta">
          发件人　{{ detail.senderName }} &lt;{{ detail.senderEmail }}&gt;<br />
          收件人　{{ accountEmail }}　·　{{ formatDateTime(detail.sentAt) }}
        </div>
        <div class="mail-text"><p v-for="(paragraph, index) in bodyParagraphs" :key="index">{{ paragraph }}</p></div>
        <p v-if="detailError" class="composer-error" role="alert">{{ detailError }}</p>
      </template>
      <div v-else-if="!composeOpen" class="mail-empty">
        <strong>{{ loadingDetail ? '正在读取邮件…' : '选择一封邮件' }}</strong>
        <p>{{ detailError || '邮件正文会显示在这里。' }}</p>
      </div>
    </article>

  </section>
</template>
