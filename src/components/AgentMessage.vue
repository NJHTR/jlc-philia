<script setup lang="ts">
/**
 * 一条 agent 的回复。**结构照 DSH 复刻。**
 *
 * ── 从 DSH 源码读到的三件事 ──────────────────────────
 *
 * 1. **一个过程块，两层内容**（`process-groups.ts` 原文）：
 *      "One Node, two rows: reasoning joins the step run, a reply stands outside it."
 *    思考与工具调用属于**同一个「过程」**，正文独立站在过程之外。
 *    所以这里只有一个折叠块，而不是「思考块 + 轨迹块」两个。
 *
 * 2. **摘要按类别计数，不是列工具名**（`process-activity.ts` 的 processActivity）：
 *      `搜索 3 · 读取 2 · 3.9s`    按次数降序
 *    人关心"读了几次、搜了几次"，具体工具名留到展开后看。
 *
 * 3. **实时详情只取最关键的一项**（`LIVE_TOOL_DETAIL_KEYS`）：
 *    参数里按优先级挑一个（command/query/pattern/path…），截 160 字素。
 *    一行摘要里只读得下一个短语——「读 tools.ts」比
 *    「path=local/src/tools.ts offset=40 limit=30」更接近人话。
 *
 * ── 展开/收起规则（可预测，不玩花样）──────────────
 *   · 生成中：过程块**自动展开**并跟随最新内容（人在看它干活）
 *   · 生成结束：**自动收起**成一行摘要（此时人要读答案）
 *   · 任何时候：可手动切换；手动状态优先于自动，直到下一轮开始
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { ChatMessage } from '../types/chat';
import { avatarForId } from '../utils/avatar';
import MarkdownBody from './MarkdownBody.vue';
import MarkdownJson from './MarkdownJson.vue';

const emit = defineEmits<{ jump: [id: string] }>();

const props = defineProps<{
  message: ChatMessage;
  streaming?: boolean;
  liveReasoning?: string;
  liveContent?: string;
  liveTools?: Array<{ name: string; args: string; ok: boolean; digest?: string }>;
  /**
   * 被引用的那条消息（父组件按 replyToSeq 查表给出）。
   *
   * 〔为什么由父组件传〕组件不该自己去查消息列表——那会让它依赖整个
   * 会话状态，难测也难复用。父组件手里已经有列表。
   */
  quoted?: { id: string; senderName: string; content: string } | null;
  /**
   * 会话 id（R6）。
   *
   * 〔为什么需要〕正文里的图片若是本会话附件（裸 sha256），
   * 要拼 `?conversationId=` 才能取内容 —— 服务端靠它做归属校验（§6.4）。
   * 由父组件传入，组件不自己查会话状态。
   */
  conversationId?: string;
}>();

/** 过程块是否展开。生成中自动展开，结束后自动收起。 */
const processOpen = ref(false);
/** 用户是否手动切换过——手动优先，直到下一轮开始。 */
const manualOverride = ref(false);
/** 哪些工具结果被展开（第二层：核对证据）。 */
const expandedTools = ref(new Set<string>());
const thinkBody = ref<HTMLElement | null>(null);

const reasoningText = computed(() => {
  const liveText = props.liveReasoning ?? '';
  if (liveText !== '') return liveText;
  return props.message.reasoning ?? '';
});

const traceSteps = computed(() => props.message.trace ?? []);

/**
 * 过程块要不要出现。
 *
 * ══════════════════════════════════════════════════
 * 为什么需要这个判断（用户报的 bug）
 * ══════════════════════════════════════════════════
 *
 * 用户：「明明是空的但是却还是显示……就是点击过程的展开后是空的」
 *
 * 根因：过程块本身**没有 v-if**，永远渲染；
 * 而它内部的两个内容区都带 v-if：
 *
 *   <div v-if="processOpen">                        ← 容器无条件
 *     <div v-if="reasoningText">…</div>            ← 无思考就空
 *     <ol v-if="traceSteps.length || liveTools">…  ← 没调工具就空
 *   </div>
 *
 * 于是一条「纯回答、没调工具、没思维链」的消息，会显示一行
 * 「● 展开」，点开之后什么都没有 —— 空壳。
 *
 * 〔为什么以前没暴露〕之前 agent 几乎每轮都调工具（grep / read_file），
 * trace 总是非空。这一轮出现了一条**不调工具的纯文本回复**，
 * 空壳就露出来了。
 *
 * 〔判断依据〕只要下面任一项存在，过程块才有意义：
 *   · 有思维链（reasoning）
 *   · 有工具步骤（trace steps 或流式中的 live tools）
 *   · 正在流式生成（即使暂时空，也要让用户看到"它在动"）
 */
const hasProcess = computed(
  () =>
    reasoningText.value !== '' ||
    traceSteps.value.length > 0 ||
    (props.liveTools?.length ?? 0) > 0 ||
    props.streaming === true,
);

/** 工具类别 → 中文标签（与服务端 process.ts 同一套）。 */
const ACTIVITY_LABEL: Record<string, string> = {
  read: '读取', readImage: '看图', search: '搜索', write: '写入', edit: '编辑',
  commands: '执行命令', code: '运行代码', webSearch: '联网搜索', webFetch: '抓取网页',
  subagents: '子任务', plan: '规划', questions: '询问', tools: '工具',
};

/** 与服务端 activityOf 一致的归类。 */
function activityOf(name: string): string {
  if (name === 'read_file' || name === 'read') return 'read';
  if (name === 'read_image') return 'readImage';
  if (name === 'grep' || name === 'glob' || name === 'list' || name.endsWith('_inspect')) return 'search';
  if (name === 'write' || name === 'write_file') return 'write';
  if (name === 'edit' || name === 'apply_patch') return 'edit';
  if (name === 'bash' || name === 'pwsh' || name === 'exec_command' || name.startsWith('terminal_')) return 'commands';
  if (name === 'run_code') return 'code';
  if (name === 'web_search') return 'webSearch';
  if (name === 'web_fetch') return 'webFetch';
  if (name === 'subagent' || name.startsWith('subagent_')) return 'subagents';
  if (['list_tasks', 'claim_task', 'decline_task', 'complete_task', 'release_task', 'todo_write'].includes(name)) return 'plan';
  if (name === 'ask_user_question' || name === 'request_user_input') return 'questions';
  return 'tools';
}

/** 按类别计数，次数降序——和 DSH 一样。 */
const counts = computed(() => {
  const map = new Map<string, number>();
  for (const step of traceSteps.value) {
    for (const tool of step.tools ?? []) {
      const kind = activityOf(tool.name);
      map.set(kind, (map.get(kind) ?? 0) + 1);
    }
  }
  for (const tool of props.liveTools ?? []) {
    const kind = activityOf(tool.name);
    map.set(kind, (map.get(kind) ?? 0) + 1);
  }
  return [...map.entries()]
    .map(([kind, count]) => ({ label: ACTIVITY_LABEL[kind] ?? '工具', count }))
    .sort((a, b) => b.count - a.count);
});

const totalLatency = computed(() => traceSteps.value.reduce((n, s) => n + s.latencyMs, 0));

/**
 * **必看的步骤**：有副作用的工具（改文件、认领任务、问人）。
 *
 * 它们**不放进折叠块**，而是直接显示在摘要行下面。
 * 〔为什么〕如果不看就折叠，人不知道"它改了什么、接了哪个活"——
 * 而这些恰恰是最需要当场确认的事。
 *
 * 这是 EasyCode 的 Retention 语义在 UI 上的用法：
 * Required 不参与折叠，Optional 才参与。
 */
const pinnedTools = computed(() => {
  const out: Array<{ key: string; name: string; args: string; ok: boolean; digest: string; code?: string }> = [];
  for (const step of traceSteps.value) {
    for (const [ti, tool] of (step.tools ?? []).entries()) {
      if (tool.retention !== 'Required') continue;
      out.push({
        key: step.step + '-' + ti,
        name: tool.name,
        args: tool.args,
        ok: tool.ok,
        digest: tool.digest,
        ...(tool.code === undefined ? {} : { code: tool.code }),
      });
    }
  }
  return out;
});

/** 折叠块里的工具数（不含 pinned）。 */
const foldedToolCount = computed(() => {
  let n = 0;
  for (const step of traceSteps.value) {
    for (const tool of step.tools ?? []) {
      if (tool.retention !== 'Required') n += 1;
    }
  }
  n += props.liveTools?.length ?? 0;
  return n;
});

/** 一行摘要：`搜索 3 · 读取 2 · 思考 320 字 · 3.9s` */
const summary = computed(() => {
  const parts = counts.value.map((c) => `${c.label} ${c.count}`);
  if (pinnedTools.value.length > 0) parts.push(`必看 ${pinnedTools.value.length}`);
  if (reasoningText.value.length > 0) parts.push(`思考 ${reasoningText.value.length} 字`);
  if (totalLatency.value > 0) parts.push(fmtMs(totalLatency.value));
  if (props.streaming === true) parts.push('进行中');
  return parts.join(' · ') || '过程';
});

/** 正在跑的实时提示：最后一段思考（去掉 **）或最近一次工具的参数。 */
const runningHint = computed(() => {
  if (props.streaming !== true) return '';
  const live = props.liveTools ?? [];
  const last = live[live.length - 1];
  if (last !== undefined) return shortDetail(last.args);
  const text = reasoningText.value;
  if (text === '') return '正在思考';
  const paragraphs = text.split(/\r?\n\s*\r?\n/);
  for (let i = paragraphs.length - 1; i >= 0; i -= 1) {
    const t = (paragraphs[i] ?? '').replaceAll('**', '').replace(/\s+/g, ' ').trim();
    if (t !== '') return t.length > 80 ? `${t.slice(0, 79)}…` : t;
  }
  return '正在思考';
});

/** 从参数里挑最关键的一项——照 DSH 的 key 优先级。 */
function shortDetail(args: string): string {
  const match = /(?:command|query|pattern|path|file_path|url|name)=([^ ]+)/.exec(args);
  const raw = match?.[1] ?? args;
  const text = raw.replace(/\s+/g, ' ').trim();
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

/** 引用摘要：定长，超出省略。定长是为了**不让引用块忽高忽低**。 */
const QUOTE_MAX = 60;
function excerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat === '') return '（无文字内容）';
  return flat.length > QUOTE_MAX ? `${flat.slice(0, QUOTE_MAX - 1)}…` : flat;
}

function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

function toggleProcess(): void {
  manualOverride.value = true;
  processOpen.value = !processOpen.value;
}

function toggleTool(key: string): void {
  const next = new Set(expandedTools.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedTools.value = next;
}

/** 防御性出口：认不出的 detail 也要显示内容，不能渲染成空白。 */
function detailText(detail: unknown): string {
  if (detail === null || detail === undefined) return '';
  if (typeof detail === 'string') return detail;
  const maybe = detail as { text?: unknown };
  if (typeof maybe.text === 'string') return maybe.text;
  try { return JSON.stringify(detail, null, 2); } catch { return String(detail); }
}

// ── 自动展开/收起 ───────────────────────────────────

watch(
  () => props.streaming,
  (now, before) => {
    if (now === true) {
      manualOverride.value = false;
      processOpen.value = true;
      expandedTools.value = new Set();
    } else if (before === true && !manualOverride.value) {
      processOpen.value = false;
    }
  },
  { immediate: true },
);

// 生成中：思考区跟随到底
watch(
  () => reasoningText.value,
  async () => {
    if (props.streaming !== true || !processOpen.value) return;
    await nextTick();
    const el = thinkBody.value;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
  },
);
</script>

<template>
  <div class="bubble agent-bubble" :class="{ streaming }">
    <div class="msg-head">
      <img class="msg-avatar" :src="avatarForId(message.senderId)" alt="" loading="lazy" />
      <span class="msg-sender">{{ message.senderName }}</span>
      <hr class="msg-rule" />
    </div>

    <!--
      引用块：指明这条在回哪一条（协作 §5.4）。
      〔为什么放在正文之前、过程之前〕引用是**上下文前提**——
      读"他在回什么"比读"他做了什么"更靠前。
      定高一行 + 省略：否则引用长文会把消息撑高，破坏滚动稳定性。
    -->
    <button
      v-if="quoted"
      type="button"
      class="quote-block"
      :title="`跳转到「${quoted.senderName}」的那条消息`"
      @click="emit('jump', quoted.id)"
    >
      <span class="quote-bar" aria-hidden="true" />
      <span class="quote-head">{{ quoted.senderName }}</span>
      <span class="quote-text">{{ excerpt(quoted.content) }}</span>
    </button>

    <!-- ★ 必看的步骤：有副作用的工具，不参与折叠（Retention = Required） -->
    <ul v-if="pinnedTools.length" class="pinned-tools">
      <li v-for="tool in pinnedTools" :key="tool.key" class="pinned-tool">
        <span class="pinned-badge">必看</span>
        <code class="tool-name">{{ tool.name }}</code>
        <span class="tool-args">{{ tool.args }}</span>
        <span class="tool-mark" :class="tool.ok ? 'ok' : (tool.code || 'fail')">
          {{ tool.ok ? '成功' : (tool.code || '失败') }}
        </span>
        <span class="tool-digest">{{ tool.digest }}</span>
      </li>
    </ul>

    <!--
      ★ 一个过程块：思考与可折叠的工具（照 DSH）

      〔为什么要 v-if="hasProcess"〕见上面 hasProcess 的注释——
      没有思维链、没有工具、也不在流式生成时，这个块是**空壳**：
      只剩一行「展开」，点开什么都没有。
    -->
    <div v-if="hasProcess" class="process-block" :class="{ open: processOpen }">
      <button type="button" class="process-head" :aria-expanded="processOpen" @click="toggleProcess">
        <span class="process-pulse" :class="{ live: streaming }" aria-hidden="true" />
        <span class="process-summary">{{ summary }}</span>
        <span class="process-toggle">{{ processOpen ? '收起' : '展开' }}</span>
      </button>

      <!-- 收起时的实时提示：不用展开也知道它此刻在干什么 -->
      <div v-if="streaming && !processOpen && runningHint" class="process-hint">{{ runningHint }}</div>

      <div v-if="processOpen" class="process-body">
        <div v-if="reasoningText" ref="thinkBody" class="think-body" :class="{ 'is-live': streaming }">{{ reasoningText }}</div>

        <ol v-if="traceSteps.length || liveTools?.length" class="steps">
          <li v-for="step in traceSteps" :key="step.step" class="step">
            <span class="step-kind" :class="step.kind">
              {{ step.kind === 'tool' ? '调工具' : step.kind === 'decided' ? '得出答案' : '出错' }}
            </span>
            <span class="step-meta">{{ step.outputTokens }} tok · {{ fmtMs(step.latencyMs) }}</span>
            <ul v-if="step.tools?.length" class="tools">
              <li v-for="(tool, ti) in step.tools" :key="ti" class="tool">
                <span class="tool-cat">{{ ACTIVITY_LABEL[activityOf(tool.name)] ?? '工具' }}</span>
                <code class="tool-name">{{ tool.name }}</code>
                <span class="tool-args">{{ tool.args }}</span>
                <span class="tool-mark" :class="tool.ok ? 'ok' : (tool.code || 'fail')">
                  {{ tool.ok ? '成功' : (tool.code || '失败') }}
                </span>
                <button
                  v-if="tool.detail"
                  type="button"
                  class="tool-digest is-clickable"
                  @click="toggleTool(step.step + '-' + ti)"
                >
                  {{ tool.digest }}<span class="tool-more">{{ expandedTools.has(step.step + '-' + ti) ? ' 收起' : ' 展开' }}</span>
                </button>
                <span v-else class="tool-digest">{{ tool.digest }}</span>

                <div v-if="tool.detail && expandedTools.has(step.step + '-' + ti)" class="tool-detail">
                  <template v-if="tool.detail.kind === 'matches'">
                    <div class="detail-head">{{ tool.detail.total }} 条命中 · {{ tool.detail.files }} 个文件 · 扫了 {{ tool.detail.scannedFiles }} 个</div>
                    <!--
                      ★ 扫了哪些文件。
                      〔为什么要有〕原来只有「扫了 14 个」这个数字——用户看不出
                      是哪 14 个，也就无法判断"扫的范围对不对"（比如它扫的是
                      docs/ 而你期望 src/）。这正是这条信息的唯一用途。
                    -->
                    <div v-if="tool.detail.scanned?.length" class="detail-scanned">
                      <span class="detail-scanned-label">扫描范围</span>
                      <ul class="detail-scanned-list">
                        <li v-for="(f, fi) in tool.detail.scanned" :key="fi">{{ f }}</li>
                      </ul>
                      <div v-if="tool.detail.scannedMore" class="detail-more">另有 {{ tool.detail.scannedMore }} 个文件未列出</div>
                    </div>
                    <ul class="detail-matches">
                      <li v-for="(m, mi) in tool.detail.items" :key="mi" class="detail-match">
                        <span class="m-loc">{{ m.path }}:{{ m.line }}</span>
                        <span class="m-text">{{ m.text }}</span>
                      </li>
                    </ul>
                    <div v-if="tool.detail.truncated" class="detail-more">还有 {{ tool.detail.total - tool.detail.items.length }} 条未显示</div>
                  </template>
                  <template v-else-if="tool.detail.kind === 'lines'">
                    <div class="detail-head">{{ tool.detail.path }} · 第 {{ tool.detail.offset }}-{{ tool.detail.offset + tool.detail.lines.length - 1 }} 行 / 共 {{ tool.detail.totalLines }} 行</div>
                    <ol class="detail-lines">
                      <li v-for="(line, li) in tool.detail.lines" :key="li" class="detail-line">
                        <span class="l-no">{{ tool.detail.offset + li }}</span>
                        <span class="l-text">{{ line }}</span>
                      </li>
                    </ol>
                    <div v-if="tool.detail.hasMore" class="detail-more">文件还有更多行</div>
                  </template>
                  <template v-else-if="tool.detail.kind === 'entries'">
                    <div class="detail-head">{{ tool.detail.items.length }} 个条目</div>
                    <ul class="detail-entries">
                      <li v-for="(e, ei) in tool.detail.items" :key="ei" class="detail-entry">
                        <span class="e-kind">{{ e.kind === 'dir' ? '▸' : '·' }}</span>
                        <span class="e-name">{{ e.name }}</span>
                      </li>
                    </ul>
                    <div v-if="tool.detail.truncated" class="detail-more">列表已截断</div>
                  </template>
                  <template v-else-if="tool.detail.kind === 'tasks'">
                    <!--
                      ★ 任务板列表。
                      〔为什么需要〕`list_tasks` 返回的是结构化任务数组，
                      上一版的兜底**刻意跳过 JSON**，于是界面只剩一行
                      「返回 507 字符」——完全看不到内容。用户明确要求能看到。
                    -->
                    <div class="detail-head">
                      {{ tool.detail.items.length }} 个任务{{ tool.detail.truncated ? '（已截断）' : '' }}
                    </div>
                    <ul class="detail-tasks">
                      <li v-for="task in tool.detail.items" :key="task.taskId" class="detail-task">
                        <div class="t-head">
                          <span class="t-id">{{ task.taskId }}</span>
                          <span class="t-mode" :class="task.mode">{{ task.mode }}</span>
                          <span class="t-state">{{ task.state }}</span>
                          <span class="t-meta">rev {{ task.revision }} · 剩 {{ task.remaining }}</span>
                        </div>
                        <div class="t-subject">{{ task.subject }}</div>
                        <div v-if="task.accepted.length" class="t-accepted">
                          已接：{{ task.accepted.join('、') }}
                        </div>
                        <div v-if="task.declined.length" class="t-declined">
                          拒绝：
                          <span v-for="(d, di) in task.declined" :key="di">
                            {{ d.agentId }}{{ d.reason ? `（${d.reason}）` : '' }}
                          </span>
                        </div>
                      </li>
                    </ul>
                  </template>
                  <!--
                    ★ 结构化 JSON 走 JSON 视图（R4）：深度折叠 + 五类着色。
                    〔为什么不再用 <pre> 显示格式化字符串〕
                    那只是"好看一点的字符串"：不能折叠、不能着色，
                    深层结构要人自己数括号（§6.1）。
                  -->
                  <MarkdownJson v-else-if="tool.detail.kind === 'json'" :value="tool.detail.value" />
                  <pre v-else class="detail-text">{{ detailText(tool.detail) }}</pre>
                </div>
              </li>
            </ul>
            <p v-if="step.error" class="step-error">{{ step.error }}</p>
          </li>
          <li v-if="liveTools?.length" class="step">
            <span class="step-kind">进行中</span>
            <ul class="tools">
              <li v-for="(tool, i) in liveTools" :key="i" class="tool">
                <span class="tool-cat">{{ ACTIVITY_LABEL[activityOf(tool.name)] ?? '工具' }}</span>
                <code class="tool-name">{{ tool.name }}</code>
                <span class="tool-args">{{ tool.args }}</span>
                <span class="tool-mark" :class="tool.ok ? 'ok' : 'fail'">{{ tool.ok ? '✓' : '✗' }}</span>
                <span v-if="tool.digest" class="tool-digest">{{ tool.digest }}</span>
              </li>
            </ul>
          </li>
        </ol>
      </div>
    </div>

    <!--
      正文：独立站在过程之外（照 DSH）

      ★ 走 markdown 渲染（第 90 轮，R1）。
      真实数据里 agent 消息有 112 条含行内代码、24 条含粗体、65 条含
      `docs/xxx.md:36` 这类内部引用 —— 之前全部原样显示反引号与星号。
      见 `docs/render-design.md §4.2.1`。

      〔为什么流式时也走 markdown〕否则打字过程中标记会"先出现后消失"。
      `MarkdownBody` 的解析是 computed，文本不变不会重解析（§9.3）。
    -->
    <div class="msg-text" :class="{ 'is-streaming': streaming }">
      <MarkdownBody
        :text="streaming ? (liveContent ?? message.content) : message.content"
        compact
        :conversation-id="conversationId ?? ''"
        :streaming="streaming"
      />
    </div>

    <p v-if="!streaming && message.content === '' && !reasoningText" class="msg-empty">（这一轮没有输出）</p>
  </div>
</template>

<style scoped>
.agent-bubble { display: flex; flex-direction: column; gap: 6px; }
.msg-avatar {
  width: 24px; height: 24px; border-radius: 50%; object-fit: cover; flex: 0 0 auto;
  box-shadow: 0 0 0 1px rgba(60, 68, 80, 0.06);
}

/* ── 过程块（思考 + 工具合一） ─────────────────── */
/* ── 必看的步骤（Retention = Required）───────────────
   有副作用的工具不参与折叠：改了什么文件、接了哪个活、问了什么。
   人不看就不知道发生了什么变化——折叠在这里是危险的。 */
.pinned-tools {
  list-style: none;
  margin: 0 0 2px;
  padding: 0;
}
.pinned-tool {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
  padding: 2px 0;
}
.pinned-badge {
  font-size: 10px;
  font-weight: 600;
  color: #8a5a00;
  flex: 0 0 auto;
}

/* ── 引用块 ─────────────────────────────────────
   一行定高。左侧一条竖线代替底色（与思考块同一套视觉语言）。 */
.quote-block {
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: 100%;
  max-width: 100%;
  padding: 2px 0 2px 8px;
  background: none;
  border: none;
  font: inherit;
  font-size: 12px;
  color: #6b7684;
  cursor: pointer;
  text-align: left;
  /* 单行不换行，超出省略——保证高度恒定 */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  border-left: 2px solid rgba(60, 68, 80, 0.14);
}
.quote-block:hover .quote-text {
  color: #3c4450;
}
.quote-bar { display: none; }
.quote-head {
  color: #5d7285;
  font-weight: 600;
  flex: 0 0 auto;
}
.quote-text {
  color: #8a94a0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.process-block { background: transparent; }
.process-head {
  display: flex; align-items: center; gap: 7px; width: 100%;
  padding: 4px 0; background: none; border: none;
  font-size: 12px; color: #6b7684; cursor: pointer; text-align: left;
}
.process-pulse { width: 6px; height: 6px; border-radius: 50%; background: #b9bec6; flex: 0 0 auto; }
.process-pulse.live { background: #2f6f9f; animation: pulse 1.4s ease-in-out infinite; }
@keyframes pulse {
  0%, 100% { opacity: 0.3; transform: scale(0.8); }
  50% { opacity: 1; transform: scale(1); }
}
.process-summary { color: #3c4450; font-variant-numeric: tabular-nums; }
.process-toggle { margin-left: auto; color: #2f6f9f; }
/* 收起时的实时提示：一行、浅色、斜体——不抢正文的位 */
.process-hint {
  padding: 0 0 4px 13px; font-size: 11px; font-style: italic;
  color: #8a94a0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.process-body { padding: 2px 0 8px 13px; border-left: 1px solid rgba(60, 68, 80, 0.1); }

/* 思考：小一号、斜体、浅色、行高松 */
.think-body {
  padding: 2px 0 8px; font-size: 12px; font-style: italic;
  line-height: 1.75; color: #8a94a0; white-space: pre-wrap; overflow-wrap: anywhere;
}
/* 生成中才限高（内容在长）；展开后完全展开 */
.think-body.is-live {
  max-height: min(26vh, 240px); overflow-y: auto; overscroll-behavior: contain;
  scrollbar-width: none;
}
.think-body.is-live::-webkit-scrollbar { display: none; }

.steps { list-style: none; margin: 0; padding: 0; }
.step { display: flex; flex-wrap: wrap; align-items: baseline; gap: 7px; padding: 3px 0; font-size: 11px; }
.step-kind { font-size: 11px; font-weight: 600; color: #6b7684; }
.step-kind.decided { color: #2f6f9f; }
.step-kind.invalid { color: #b3261e; }
.step-meta { font-size: 10px; color: #b9bec6; }
.tools { list-style: none; margin: 0; padding: 0 0 0 12px; width: 100%; }
.tool { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px; font-size: 11px; padding: 1px 0; }
.tool-cat { color: #8a94a0; flex: 0 0 auto; }
.tool-name { font-family: ui-monospace, SFMono-Regular, monospace; color: #2f6f9f; }
.tool-args { color: #8a8f98; font-family: ui-monospace, SFMono-Regular, monospace; }
.tool-mark { font-size: 11px; font-weight: 600; color: #6b7684; }
.tool-mark.ok { color: #107a57; }
.tool-mark.forbidden, .tool-mark.invalid, .tool-mark.output_invalid,
.tool-mark.unknown, .tool-mark.fail { color: #b3261e; }
.tool-digest { color: #3c4450; }
.tool-digest.is-clickable {
  background: none; border: none; padding: 0; font: inherit;
  color: #3c4450; cursor: pointer; text-align: left;
}
.tool-more { color: #2f6f9f; }
.tool-detail {
  width: 100%; max-height: 260px; overflow: auto; overscroll-behavior: contain;
  margin: 4px 0 6px; padding: 6px 0 6px 12px;
  border-left: 1px solid rgba(60, 68, 80, 0.12);
  font-size: 11px; line-height: 1.6; color: #5a6470; scrollbar-width: thin;
}
.detail-head { font-size: 11px; color: #3c4450; font-variant-numeric: tabular-nums; margin-bottom: 4px; }
.detail-matches, .detail-entries, .detail-lines { list-style: none; margin: 0; padding: 0; }
.detail-match, .detail-line, .detail-entry { display: flex; gap: 8px; padding: 1px 0; }
.m-loc, .l-no {
  font-family: ui-monospace, SFMono-Regular, monospace; color: #8a94a0;
  flex: 0 0 auto; font-variant-numeric: tabular-nums;
}
.l-no { min-width: 32px; text-align: right; }
.m-text, .l-text { color: #3c4450; white-space: pre-wrap; overflow-wrap: anywhere; }
.e-kind { color: #8a94a0; flex: 0 0 auto; }
.e-name { color: #3c4450; }
.detail-more { margin-top: 4px; font-size: 10px; color: #8a5a00; }

/* 扫描范围：让"扫了哪些文件"可核对 */
.detail-scanned { margin: 2px 0 6px; }
.detail-scanned-label { font-size: 10px; color: #8a94a0; }
.detail-scanned-list {
  list-style: none; margin: 2px 0 0; padding: 0 0 0 8px;
  font-family: ui-monospace, SFMono-Regular, monospace;
  font-size: 10px; color: #6b7684; overflow-wrap: anywhere;
}

/* 任务板列表 */
.detail-tasks { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.detail-task {
  padding: 6px 0 6px 8px;
  border-left: 1px solid rgba(60, 68, 80, 0.1);
}
.t-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; font-size: 10px; }
.t-id { font-family: ui-monospace, SFMono-Regular, monospace; color: #2f6f9f; }
.t-mode { font-weight: 600; }
.t-mode.solo { color: #8a5a00; }
.t-mode.coop { color: #107a57; }
.t-mode.compete { color: #b3261e; }
.t-state { color: #6b7684; }
.t-meta { color: #8a94a0; font-variant-numeric: tabular-nums; margin-left: auto; }
.t-subject { color: #3c4450; overflow-wrap: anywhere; }
.t-accepted { font-size: 10px; color: #107a57; }
.t-declined { font-size: 10px; color: #8a5a00; overflow-wrap: anywhere; }
.detail-text {
  margin: 0; font-family: ui-monospace, SFMono-Regular, monospace;
  white-space: pre-wrap; overflow-wrap: anywhere;
}
.step-error { width: 100%; margin: 2px 0 0 12px; font-size: 11px; color: #b3261e; }

/* ── 正文 ─────────────────────────────────────── */
.msg-text {
  white-space: pre-wrap; overflow-wrap: anywhere;
  font-size: 14px; line-height: 1.65; color: #2b3138;
}
.msg-text.is-streaming::after {
  content: ''; display: inline-block; width: 2px; height: 1em;
  margin-left: 2px; vertical-align: text-bottom; background: #2f6f9f;
  animation: caret 1s steps(2, start) infinite;
}
@keyframes caret { 0%, 50% { opacity: 1; } 50.01%, 100% { opacity: 0; } }
.msg-empty { margin: 0; font-size: 11px; color: #b9bec6; }

@media (prefers-reduced-motion: reduce) {
  .process-pulse.live, .msg-text.is-streaming::after { animation: none; }
}
</style>
