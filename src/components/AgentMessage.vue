<script setup lang="ts">
/**
 * 一条 agent 的回复（含流式状态与过程轨迹）。
 *
 * ── 设计决定（为什么是这个样子）────────────────────────
 *
 * 1. **信息层级：先结果，后过程。**
 *    人打开会话是为了读它说了什么。所以正文永远在上，过程（思考 / 工具）
 *    折叠在下面。展开是可选动作，不是默认阅读路径。
 *
 * 2. **思考块：生成时可见，结束后自动收起。**
 *    生成中显示"正在思考…"和实时文字（有节制的滚动，不抢视焦）；
 *    一旦正文开始，思考块**自动折叠成一行**，因为此刻人想看的是答案。
 *    折叠不改变高度以外的布局——所以不会"页面跳一下"。
 *
 * 3. **工具轨迹：夹在思考与正文之间，一条一行。**
 *    和 Claude Code 一样：`read_file path=... ✓ 第 1-20 行 / 共 246 行`。
 *    不展示文件内容（那是第二次读代码），只给指针。
 *
 * 4. **流式时的稳定性：**
 *    · 消息占位**先用固定最小高度**，避免"空 → 满"的塌陷跳动
 *    · 光标用 CSS 伪元素，不改 DOM 结构
 *    · 增量只 append 到同一个节点，不重新渲染整条消息
 *    · 完成后不再有任何高度突变（思考块收起的高度上限固定为一行）
 *
 * 5. **不展示原始 CoT 作为"证据"。**
 *    思考块是**过程展示**，用词是"思考"不是"推理依据"；真正的依据是
 *    工具轨迹里的指针（读了第几行、搜到了几条）。
 */
import { computed, nextTick, ref, watch } from 'vue';
import type { ChatMessage } from '../types/chat';
import { avatarForId } from '../utils/avatar';

const props = defineProps<{
  message: ChatMessage;
  /** 正在流式生成中。 */
  streaming?: boolean;
  /** 流式中的思考文本（只在 streaming 时有意义）。 */
  liveReasoning?: string;
  /** 流式中的实时工具调用（只在 streaming 时有意义）。 */
  liveTools?: Array<{ name: string; args: string; ok: boolean; digest?: string }>;
}>();

/** 思考块展开状态。生成中自动展开，结束后自动收起。 */
const reasoningOpen = ref(false);
/** 轨迹展开状态。默认收起——先读它说的话。 */
const traceOpen = ref(false);

/**
 * 哪些工具结果被展开。
 *
 * **为什么单独一层**：轨迹展开只是"看过程"，而工具结果展开是
 * "核对证据"——比如摘要说"6 条命中，涉及 3 个文件"，
 * 想核对就得看具体是哪几行。codex / Claude Code / DSH 都是两层。
 */
const expandedTools = ref(new Set<string>());

/**
 * 把任意 detail 安全地降级成文本。
 *
 * 这是一个**防御性出口**：detail 的格式变过一次，
 * 未来还会再变。任何认不出的形状都应该显示出内容，
 * 而不是渲染成空白让人以为"没数据"。
 */
function detailText(detail: unknown): string {
  if (detail === null || detail === undefined) return '';
  if (typeof detail === 'string') return detail;
  const maybe = detail as { kind?: unknown; text?: unknown };
  if (typeof maybe.text === 'string') return maybe.text;
  try {
    return JSON.stringify(detail, null, 2);
  } catch {
    return String(detail);
  }
}

function toggleTool(key: string): void {
  const next = new Set(expandedTools.value);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  expandedTools.value = next;
}

/** 优先用实时增量；没有则用消息里落盘的。刷新页面后就靠后者。 */
const reasoningText = computed(() => {
  const liveText = props.liveReasoning ?? '';
  if (liveText !== '') return liveText;
  return props.message.reasoning ?? '';
});
const hasReasoning = computed(() => reasoningText.value.length > 0);
const traceSteps = computed(() => props.message.trace ?? []);
const hasTrace = computed(() => traceSteps.value.length > 0 || (props.liveTools?.length ?? 0) > 0);

/** 折叠时的摘要：让收起状态下也知道"发生过什么"。 */
const traceSummary = computed(() => {
  const steps = traceSteps.value;
  const tools = steps.reduce((n, s) => n + (s.tools?.length ?? 0), 0);
  const total = steps.reduce((n, s) => n + s.latencyMs, 0);
  if (tools === 0) return '看过程';
  return `看过程 · ${tools} 次工具 · ${fmtMs(total)}`;
});

/** 思考块折叠后的那一行。 */
const reasoningSummary = computed(() => {
  const chars = reasoningText.value.length;
  if (chars === 0) return '思考过程';
  return `思考过程 · ${chars} 字`;
});

function fmtMs(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

// 生成中：思考块展开；正文开始出现后自动收起一次。
watch(
  () => props.streaming,
  (now) => {
    if (now === true) reasoningOpen.value = true;
  },
  { immediate: true },
);

/**
 * 流式过程中**不自动收起思考块**。
 *
 * 〔为什么〕原来"正文一出现就收起"，会把思考区突然压成一行，
 * 高度瞬间变化，读起来像"思考消失了"。而且它只收一次，
 * 之后又因为新一步的增量重新出现——前后不一致。
 *
 * 现在的规则简单可预测：
 *   流式中 —— 一直展开（内容在增长，收起没有意义）
 *   流结束后 —— 默认收起成一行（这时才有"回头看"的需要）
 */
watch(
  () => props.streaming,
  (now, before) => {
    if (before === true && now === false) {
      // 一轮结束：收起思考，让正文成为主角
      reasoningOpen.value = false;
    }
  },
);

/**
 * 生成中让思考区自动跟到底部。
 *
 * 〔为什么〕思考是**边写边看的**——固定高度时如果不跟着滚，
 * 人只能看到开头，而结尾才是"它现在想到哪了"。
 *
 * 只用 scrollTop 赋值，不用 smooth，避免和追加内容打架。
 */
const thinkBody = ref<HTMLElement | null>(null);
watch(
  () => reasoningText.value,
  async () => {
    if (props.streaming !== true) return;
    await nextTick();
    const el = thinkBody.value;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
  },
);

function toggleReasoning(): void {
  // 生成中不允许收起（否则看不到实时思考），结束后可自由切换。
  if (props.streaming === true) return;
  reasoningOpen.value = !reasoningOpen.value;
}

</script>

<template>
  <div class="bubble agent-bubble" :class="{ streaming }">
    <!-- 抬头：头像 + 昵称 + 细线。线把"谁说的"和"说了什么"分开。 -->
    <div class="msg-head">
      <img class="msg-avatar" :src="avatarForId(message.senderId)" alt="" loading="lazy" />
      <span class="msg-sender">{{ message.senderName }}</span>
      <hr class="msg-rule" />
    </div>
    <!-- 思考：生成中可见，之后折叠成一行 -->
    <div v-if="hasReasoning" class="think-wrap" :class="{ open: reasoningOpen }">
      <button
        type="button"
        class="think-head"
        :aria-expanded="reasoningOpen"
        :disabled="streaming"
        @click="toggleReasoning"
      >
        <span class="think-pulse" :class="{ live: streaming }" aria-hidden="true" />
        <span class="think-label">
          {{ streaming ? '正在思考' : reasoningSummary }}
        </span>
        <span v-if="!streaming" class="think-toggle">{{ reasoningOpen ? '收起' : '展开' }}</span>
      </button>
      <div
        v-if="reasoningOpen"
        ref="thinkBody"
        class="think-body"
        :class="{ 'is-live': streaming, 'is-full': !streaming }"
      >{{ reasoningText }}</div>
    </div>

    <!-- 工具轨迹：夹在思考与正文之间，一条一行 -->
    <div v-if="hasTrace" class="trace-block">
      <ol v-if="liveTools?.length" class="live-tools">
        <li v-for="(tool, i) in liveTools" :key="i" class="live-tool">
          <code class="tool-name">{{ tool.name }}</code>
          <span class="tool-args">{{ tool.args }}</span>
          <span class="tool-mark" :class="tool.ok ? 'ok' : 'fail'">{{ tool.ok ? '✓' : '✗' }}</span>
          <span v-if="tool.digest" class="tool-digest">{{ tool.digest }}</span>
        </li>
      </ol>

      <button
        v-if="!liveTools?.length || !streaming"
        type="button"
        class="trace-head"
        :aria-expanded="traceOpen"
        @click="traceOpen = !traceOpen"
      >
        <span class="trace-label">{{ traceSummary }}</span>
        <span class="trace-toggle">{{ traceOpen ? '收起' : '展开' }}</span>
      </button>

      <ol v-if="traceOpen" class="trace-steps">
        <li v-for="step in traceSteps" :key="step.step" class="trace-step">
          <span class="trace-kind-text" :class="step.kind">
            {{ step.kind === 'tool' ? '调工具' : step.kind === 'decided' ? '得出答案' : '出错' }}
          </span>
          <span class="trace-meta">{{ step.outputTokens }} tok · {{ fmtMs(step.latencyMs) }}</span>
          <ul v-if="step.tools?.length" class="trace-tools">
            <li v-for="(tool, ti) in step.tools" :key="ti" class="trace-tool">
              <code class="tool-name">{{ tool.name }}</code>
              <span class="tool-args">{{ tool.args }}</span>
              <span class="tool-mark" :class="tool.ok ? 'ok' : (tool.code || 'fail')">
                {{ tool.ok ? '成功' : (tool.code || '失败') }}
              </span>
              <button
                v-if="tool.detail"
                type="button"
                class="tool-digest is-clickable"
                :aria-expanded="expandedTools.has(step.step + '-' + ti)"
                @click="toggleTool(step.step + '-' + ti)"
              >
                {{ tool.digest }}<span class="tool-more">{{ expandedTools.has(step.step + '-' + ti) ? ' 收起' : ' 展开' }}</span>
              </button>
              <span v-else class="tool-digest">{{ tool.digest }}</span>

              <!-- 展开的详情：按类型渲染成可读的样子，不摊 JSON -->
              <div
                v-if="tool.detail && expandedTools.has(step.step + '-' + ti)"
                class="tool-detail"
              >
                <!-- grep：按文件分组，显示 行号 + 命中文本 -->
                <template v-if="tool.detail.kind === 'matches'">
                  <div class="detail-head">
                    {{ tool.detail.total }} 条命中 · 涉及 {{ tool.detail.files }} 个文件 · 扫了 {{ tool.detail.scannedFiles }} 个文件
                  </div>
                  <ul class="detail-matches">
                    <li v-for="(m, mi) in tool.detail.items" :key="mi" class="detail-match">
                      <span class="m-loc">{{ m.path }}:{{ m.line }}</span>
                      <span class="m-text">{{ m.text }}</span>
                    </li>
                  </ul>
                  <div v-if="tool.detail.truncated" class="detail-more">
                    还有 {{ tool.detail.total - tool.detail.items.length }} 条未显示
                  </div>
                </template>

                <!-- read_file：带行号 -->
                <template v-else-if="tool.detail.kind === 'lines'">
                  <div class="detail-head">
                    {{ tool.detail.path }} · 第 {{ tool.detail.offset }}-{{ tool.detail.offset + tool.detail.lines.length - 1 }} 行 / 共 {{ tool.detail.totalLines }} 行
                  </div>
                  <ol class="detail-lines">
                    <li v-for="(line, li) in tool.detail.lines" :key="li" class="detail-line">
                      <span class="l-no">{{ tool.detail.offset + li }}</span>
                      <span class="l-text">{{ line }}</span>
                    </li>
                  </ol>
                  <div v-if="tool.detail.hasMore" class="detail-more">文件还有更多行</div>
                </template>

                <!-- list：条目 -->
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

                <!--
                  兜底：任何认不出的形状都当文本显示。
                  〔为什么〕第一版这里写的是 {{ tool.detail.text }}——
                  旧格式（字符串）没有 .text，渲染成空白，
                  用户看到"展开是空的"却不知道为什么。
                  宁可显示原始内容，也不要有空白块。
                -->
                <pre v-else class="detail-text">{{ detailText(tool.detail) }}</pre>
              </div>
            </li>
          </ul>
          <p v-if="step.error" class="trace-error">{{ step.error }}</p>
        </li>
      </ol>
    </div>

    <!-- 正文：永远在最后，也是最重要的一块 -->
    <div class="msg-text" :class="{ 'is-streaming': streaming }">{{ message.content }}</div>

    <p v-if="!streaming && message.content === '' && !hasReasoning" class="msg-empty">
      （这一轮没有输出）
    </p>
  </div>
</template>

<style scoped>
.agent-bubble {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
/* 头像：24px 圆，和抬头同一行。比姓名行更高一级的识别信号——
   群聊里先认脸再读字。 */
.msg-avatar {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  object-fit: cover;
  flex: 0 0 auto;
  /* 极淡的一圈描边，让头像在浅背景上不飘 */
  box-shadow: 0 0 0 1px rgba(60, 68, 80, 0.06);
}

/* ── 思考块 ─────────────────────────────────
   不用底色区分，靠**字体**：
   · 更小（11px vs 正文 14px）
   · 更轻的字重
   · 斜体——像旁白/心里话，而不是说出来的话
   · 行高略松，读起来不压迫
   底色会把思考变成"另一个盒子"，而它其实是正文的前奏。 */
.think-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 0;
  background: none;
  border: none;
  font-size: 12px;
  font-style: italic;
  color: #8a94a0;
  cursor: pointer;
  text-align: left;
}
.think-head:disabled {
  cursor: default;
}
.think-pulse {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #b9bec6;
  flex: 0 0 auto;
}
.think-pulse.live {
  background: #2f6f9f;
  animation: think-breathe 1.4s ease-in-out infinite;
}
@keyframes think-breathe {
  0%, 100% { opacity: 0.35; transform: scale(0.8); }
  50% { opacity: 1; transform: scale(1); }
}
.think-label {
  color: #7a8591;
  font-style: italic;
}
.think-toggle {
  margin-left: auto;
  color: #2f6f9f;
}
/* 思考正文。
   纯字体区分：小一号、斜体、色浅、行高松。
   左侧 1px 极淡竖线代替底板——不形成"盒子"。 */
.think-body {
  padding: 4px 0 10px 20px;
  font-size: 12px;
  font-style: italic;
  line-height: 1.75;
  color: #8a94a0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  border-left: 1px solid rgba(60, 68, 80, 0.1);
}

/* ── 展开后的高度：不定死 ────────────────────────────
   〔为什么〕固定高度 + 内部滚动是个嵌套滚动框：又矮、又要滚两次，
   长思考还会被截断。展开就该**完全展开**，让页面自然地滚。 */
.think-body.is-full {
  max-height: none;
  overflow: visible;
}

/* ── 生成中才限制高度 ────────────────────────────────
   因为这时内容在增长，不限高会把正文越推越远。
   用视口相对高度而不是死像素：屏幕高时多看一点，矮屏时不至于只剩两行。 */
.think-body.is-live {
  max-height: min(26vh, 240px);
  overflow-y: auto;
  overscroll-behavior: contain;
  /* 内部滚动条**隐藏**：两个滚动条叠在一起是最难受的观感。
     内容会自动跟到底部，所以不需要人来滚。 */
  scrollbar-width: none;
}
.think-body.is-live::-webkit-scrollbar {
  display: none;
}
/* 〔不做底部渐隐〕试过 mask——它会把**正在写的那一行**也淡掉，
   而那正是人此刻要看的东西。宁可用硬边，也不要遮住正在生成的内容。 */

/* ── 工具轨迹 ─────────────────────────────── */
.trace-block {
  /* 同样不用底色——靠排版分组 */
  background: transparent;
}
.trace-head {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 4px 0;
  background: none;
  border: none;
  font-size: 11px;
  color: #6b7684;
  cursor: pointer;
  text-align: left;
}
.trace-label {
  color: #3c4450;
}
.trace-toggle {
  margin-left: auto;
  color: #2f6f9f;
}
.live-tools,
.trace-tools {
  list-style: none;
  margin: 0;
  padding: 0;
}
.live-tools {
  padding: 4px 0 6px 20px;
  border-left: 1px solid rgba(60, 68, 80, 0.1);
}
.live-tool,
.trace-tool {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-size: 11px;
  padding: 2px 0;
}
.trace-steps {
  list-style: none;
  margin: 0;
  padding: 4px 0 8px 20px;
  /* 左侧一条 1px 极淡竖线代替底板，和思考块一致 */
  border-left: 1px solid rgba(60, 68, 80, 0.1);
}
.trace-step {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  padding: 3px 0;
  font-size: 11px;
}
/* 步骤类型：不用胶囊，而是**彩色小字**。
   胶囊的问题是横向占位大、颜色块抢注意力；
   而这里只是"这一步在干什么"的注脚，字色足够区分。 */
.trace-kind-text {
  font-size: 11px;
  font-weight: 600;
  color: #6b7684;
}
.trace-kind-text.decided {
  color: #2f6f9f;
}
.trace-kind-text.invalid {
  color: #b3261e;
}
.trace-meta {
  font-size: 10px;
  color: #b9bec6;
}
.trace-tools {
  width: 100%;
  padding-left: 12px;
}
.tool-name {
  font-family: ui-monospace, SFMono-Regular, monospace;
  color: #2f6f9f;
}
.tool-args {
  color: #8a8f98;
  font-family: ui-monospace, SFMono-Regular, monospace;
}
/* 工具状态同样是彩色字，不是胶囊。 */
.tool-mark {
  font-size: 11px;
  font-weight: 600;
  color: #6b7684;
}
.tool-mark.ok {
  color: #107a57;
}
.tool-mark.forbidden,
.tool-mark.invalid,
.tool-mark.output_invalid,
.tool-mark.unknown,
.tool-mark.fail {
  color: #b3261e;
}
.tool-digest {
  color: #3c4450;
}
/* 可展开的摘要：整段是按钮，但看起来仍是文字——只加一个"展开"提示，
   不加背景、不加边框，避免变成一堆小卡片。 */
.tool-digest.is-clickable {
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  color: #3c4450;
  cursor: pointer;
  text-align: left;
}
.tool-digest.is-clickable:hover .tool-more {
  text-decoration: underline;
}
.tool-more {
  color: #2f6f9f;
}
/* 展开后的详情。
   不是一段 JSON，而是**按类型渲染的证据**：
     grep      → 行号 + 命中文本
     read_file → 带行号的代码
     list      → 条目清单
   限高可滚：这是"核对证据"，二次滚动可接受。 */
.tool-detail {
  width: 100%;
  max-height: 260px;
  overflow: auto;
  overscroll-behavior: contain;
  margin: 4px 0 6px;
  padding: 6px 0 6px 12px;
  border-left: 1px solid rgba(60, 68, 80, 0.12);
  font-size: 11px;
  line-height: 1.6;
  color: #5a6470;
  scrollbar-width: thin;
}
/* 详情头：把"多少条、几个文件"这类**聚合事实**显眼放出来，
   因为摘要里那句话人一眼要能对上。 */
.detail-head {
  font-size: 11px;
  color: #3c4450;
  font-variant-numeric: tabular-nums;
  margin-bottom: 4px;
}
.detail-matches,
.detail-entries,
.detail-lines {
  list-style: none;
  margin: 0;
  padding: 0;
}
.detail-match,
.detail-line,
.detail-entry {
  display: flex;
  gap: 8px;
  padding: 1px 0;
}
/* 位置用等宽字体，文本用正文字体——一眼分清"在哪"和"是什么" */
.m-loc,
.l-no {
  font-family: ui-monospace, SFMono-Regular, monospace;
  color: #8a94a0;
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}
.l-no {
  min-width: 32px;
  text-align: right;
}
.m-text,
.l-text {
  color: #3c4450;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.e-kind {
  color: #8a94a0;
  flex: 0 0 auto;
}
.e-name {
  color: #3c4450;
}
.detail-more {
  margin-top: 4px;
  font-size: 10px;
  color: #8a5a00;
}
.detail-text {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, monospace;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.trace-error {
  width: 100%;
  margin: 2px 0 0;
  font-size: 11px;
  color: #b3261e;
}

/* ── 正文 ───────────────────────────────────
   与思考块的对比是**刻意设计**的：
   正文 14px 正体深色 / 思考 12px 斜体浅色。
   这样一眼能分出"这是它想的过程"和"这是它说的话"，不需要底色。 */
.msg-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 14px;
  line-height: 1.65;
  color: #2b3138;
}
/* 流式光标：伪元素，不改 DOM 结构，所以不会引起重排抖动 */
.msg-text.is-streaming::after {
  content: '';
  display: inline-block;
  width: 2px;
  height: 1em;
  margin-left: 2px;
  vertical-align: text-bottom;
  background: #2f6f9f;
  animation: caret-blink 1s steps(2, start) infinite;
}
@keyframes caret-blink {
  0%, 50% { opacity: 1; }
  50.01%, 100% { opacity: 0; }
}
.msg-empty {
  margin: 0;
  font-size: 11px;
  color: #b9bec6;
}
</style>
