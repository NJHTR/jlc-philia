/**
 * `jlc agent chat` —— 让一个 agent 真的跑一轮，全过程打在终端上。
 *
 * 这是"能试用"的最小入口：发一条消息 → 唤醒 → 装配 → 决策 → 说话，
 * 每一步都可见。没有它，前面 195 个测试只是测试。
 *
 * 刻意做成"一轮就退出"，而不是常驻进程——先让人看到它怎么想，
 * 再谈守护进程和事件循环。
 */

import { readTextFile, writeFileAtomic, ensureDir } from './fsx.js';
import { dirname, join } from 'node:path';
import { resolveHome } from './paths.js';
import { aggregateBoard, boardPathOf, type TaskAggregate } from './agent-taskboard.js';
import type { Segment } from './assemble.js';
import { assemble } from './assemble.js';
import { WakeQueue, createWakeLog, routeEvent, type ConversationRef } from './wake.js';
import { AgentRuntime } from './runtime.js';
import { decide } from './decide.js';
import { loadModelConfig, type ModelConfig } from './model.js';
import { readMessages } from './message.js';
import { loadCursor } from './conversation.js';
import { loadForPrompt } from './memory-ledger.js';
import type { TurnDrivers, TurnPermissions } from './turn.js';

export interface ChatOptions {
  agentId: string;
  conversationId: string;
  /** 人要发的这句话。 */
  text: string;
  /** 覆盖模型配置（测试用）。 */
  modelConfig?: ModelConfig;
  /** 打印函数，默认 process.stdout.write。 */
  write?: (line: string) => void;
}

export interface ChatOutcome {
  ok: boolean;
  wakeReason: string | null;
  contextSegments: number;
  contextTokens: number;
  label: string | null;
  spoken: string[];
  reasoning: string | null;
  usage: { promptTokens: number; completionTokens: number; reasoningTokens: number } | null;
  latencyMs: number | null;
  error: string | null;
}

/**
 * 跑一次完整链路。
 *
 * 会真的写一条消息进会话镜像——这是"它说出的话"。
 */
export async function chat(options: ChatOptions): Promise<ChatOutcome> {
  const out = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const root = resolveHome();
  const conversationId = options.conversationId;

  // ① 读会话成员，确认 agent 在里面
  const metaPath = join(root, 'mirror', conversationId, 'meta.json');
  const metaText = await readTextFile(metaPath);
  if (metaText === null) {
    return fail(out, `会话不存在：${conversationId}（先 jlc conv create）`);
  }
  const meta = JSON.parse(metaText) as { participants?: Array<{ actorId: string; kind?: string }> };
  const participants = meta.participants ?? [];
  const agentIds = participants
    .filter((p) => p.actorId.startsWith('a-') || p.kind === 'agent')
    .map((p) => p.actorId);
  const humanIds = participants
    .filter((p) => !(p.actorId.startsWith('a-') || p.kind === 'agent'))
    .map((p) => p.actorId);

  if (!participants.some((p) => p.actorId === options.agentId)) {
    return fail(out, `agent ${options.agentId} 不在会话 ${conversationId} 里`);
  }

  // ② 先把人的话写进去（这样才能算出 seq）
  const lastSeq = await lastSeqOf(root, conversationId);
  const humanSeq = lastSeq + 1;
  await appendToMirror(root, conversationId, {
    seq: humanSeq,
    ts: new Date().toISOString(),
    actorId: humanIds[0] ?? 'u-1',
    kind: 'text',
    text: options.text,
  });

  // ③ 路由唤醒
  const conv: ConversationRef = {
    conversationId,
    memberIds: participants.map((p) => p.actorId),
    agentIds,
    isDirect: participants.length === 2,
  };
  const wakes = routeEvent({
    kind: 'message',
    conversation: conv,
    seq: humanSeq,
    actorId: humanIds[0] ?? 'u-1',
    text: options.text,
    mentions: options.text.includes(`@${options.agentId}`) ? [options.agentId] : [],
  });

  const myWake = wakes.find((w) => w.agentId === options.agentId);
  if (!myWake) {
    out(`（没有唤醒 ${options.agentId}——群聊里没点名它）`);
    return {
      ok: true,
      wakeReason: null,
      contextSegments: 0,
      contextTokens: 0,
      label: null,
      spoken: [],
      reasoning: null,
      usage: null,
      latencyMs: null,
      error: null,
    };
  }

  out(`→ 唤醒：${myWake.reason}（seq ${myWake.seq}）`);

  // ④ 装配
  const segments = await collectSegments(root, conversationId, myWake, options.agentId);
  const context = assemble({
    segments,
    windowTokens: 32_000,
    contextWatermark: myWake.seq ?? 0,
  });
  out(
    `→ 装配：${context.kept.length} 段，${context.tokensUsed}/${context.budget} token` +
      (context.evicted.length ? `（驱逐 ${context.evicted.length} 段）` : ''),
  );
  if (!context.ok) {
    return fail(out, `装配失败：${context.reason}`);
  }

  // ⑤ 决策
  const modelConfig = options.modelConfig ?? (await loadModelConfig());
  out(`→ 决策：调 ${modelConfig.model}…`);

  let decided;
  try {
    decided = await decide(context, myWake, {
      modelConfig,
      persona: {
        name: options.agentId,
        description: '一个本地 agent，和其他参与者一起在一个协作会话里工作。',
        abilities: ['读会话里的消息', '说话', '认领任务板上的任务', '改工作区里的文件'],
        boundaries: ['不能替别人做决定', '不能改别人的工作区', '不确定的时候可以只说一句确认'],
      },
    });
  } catch (e) {
    out(`✗ 决策失败：${e instanceof Error ? e.message : String(e)}`);
    return {
      ok: false,
      wakeReason: myWake.reason,
      contextSegments: context.kept.length,
      contextTokens: context.tokensUsed,
      label: null,
      spoken: [],
      reasoning: null,
      usage: null,
      latencyMs: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  const r = decided.model;
  out(`  usage: prompt ${r.usage.promptTokens} / completion ${r.usage.completionTokens}` +
      `（其中思考 ${r.usage.reasoningTokens}）/ ${r.latencyMs}ms`);
  if (r.reasoning) {
    out(`  思考：${r.reasoning.replace(/\s+/g, ' ').slice(0, 200)}`);
  }
  out(`  决定：${decided.decision.reason || '（未给理由）'}`);

  // ⑥ 跑 turn（真写消息）
  const queue = new WakeQueue();
  const log = createWakeLog();
  queue.enqueue(myWake);

  const spoken: string[] = [];
  const drivers: TurnDrivers = {
    async appendMessages(segmentsToWrite) {
      const seqs: number[] = [];
      let seq = await lastSeqOf(root, conversationId);
      for (const text of segmentsToWrite) {
        seq += 1;
        await appendToMirror(root, conversationId, {
          seq,
          ts: new Date().toISOString(),
          actorId: options.agentId,
          kind: segmentsToWrite.length > 1 ? 'burst' : 'text',
          text,
        });
        spoken.push(text);
        seqs.push(seq);
      }
      return seqs;
    },
    applyCursorOps: async () => {},
    async applyTaskOps() {
      // chat 命令不碰任务板；任务板操作留给 agent run
    },
  };

  const runtime = new AgentRuntime({
    agentId: options.agentId,
    conversationId,
    wakeQueue: queue,
    wakeLog: log,
    windowTokens: 32_000,
    collectSegments: () => segments,
    decide: () => decided.decision,
    drivers,
    permissions: () => {
      const permissions: TurnPermissions = {
        isConversationMember: true,
        canWriteTasks: false,
        reachableAgents: [],
      };
      return permissions;
    },
  });

  const step = await runtime.step();
  if (step.trace?.state !== 'DONE') {
    out(`✗ turn ${step.trace?.state ?? '未执行'}：${step.error ?? step.trace?.issues.map((i) => i.code).join(',') ?? ''}`);
    return {
      ok: false,
      wakeReason: myWake.reason,
      contextSegments: context.kept.length,
      contextTokens: context.tokensUsed,
      label: step.trace?.label ?? null,
      spoken,
      reasoning: r.reasoning,
      usage: {
        promptTokens: r.usage.promptTokens,
        completionTokens: r.usage.completionTokens,
        reasoningTokens: r.usage.reasoningTokens,
      },
      latencyMs: r.latencyMs,
      error: step.error,
    };
  }

  out(`\n${options.agentId}：`);
  if (spoken.length === 0) {
    out('  （没说话）');
  } else {
    for (const s of spoken) out(`  ${s}`);
  }

  return {
    ok: true,
    wakeReason: myWake.reason,
    contextSegments: context.kept.length,
    contextTokens: context.tokensUsed,
    label: step.trace.label,
    spoken,
    reasoning: r.reasoning,
    usage: {
      promptTokens: r.usage.promptTokens,
      completionTokens: r.usage.completionTokens,
      reasoningTokens: r.usage.reasoningTokens,
    },
    latencyMs: r.latencyMs,
    error: null,
  };
}

function fail(out: (line: string) => void, message: string): ChatOutcome {
  out(`✗ ${message}`);
  return {
    ok: false,
    wakeReason: null,
    contextSegments: 0,
    contextTokens: 0,
    label: null,
    spoken: [],
    reasoning: null,
    usage: null,
    latencyMs: null,
    error: message,
  };
}

export async function lastSeqOf(root: string, conversationId: string): Promise<number> {
  const { messages } = await readMessages(root, conversationId);
  return messages.length === 0 ? 0 : (messages[messages.length - 1]?.seq ?? 0);
}

export interface MirrorMessage {
  seq: number;
  ts: string;
  actorId: string;
  kind: string;
  text: string;
  /**
   * 这条消息的附加信息。
   *
   * 现在放的是**这一轮的工具轨迹**（`{ trace }`）——让界面能在 agent 那条
   * 消息下面展开"它是怎么得出这句话的"，就像 codex / Claude Code / DSH。
   *
   * 用 meta 而不是新增顶层字段：消息结构是 append-only 的共享真相，
   * meta 已经是"附加信息"的既定位置，加字段会动到读侧所有代码。
   */
  meta?: Record<string, unknown>;
}

export async function appendToMirror(
  root: string,
  conversationId: string,
  message: MirrorMessage,
): Promise<void> {
  const dir = join(root, 'mirror', conversationId);
  await ensureDir(dir);
  const path = join(dir, 'messages.ndjson');
  const existing = (await readTextFile(path)) ?? '';
  const line = `${JSON.stringify(message)}\n`;
  await writeFileAtomic(path, existing + line);
}

/** 装配段：身份 + 最近消息 + 点名我的那条。 */
export async function collectSegments(
  root: string,
  conversationId: string,
  wake: {
    seq: number | null;
    source: string;
    /** 同一次路由里还有谁被叫醒（阶段 C）。 */
    alsoWoken?: readonly string[];
  },
  agentId: string,
  /**
   * 还有谁**正在处理**这条（动态事实）。
   *
   * 〔为什么单独传而不是从 wake 里拿〕它不属于"这次唤醒是怎么来的"，
   * 而是"此刻别人在干什么"。放进 wake 会让唤醒变成装得下一切的袋子。
   */
  othersInFlight: readonly string[] = [],
): Promise<Segment[]> {
  const { messages } = await readMessages(root, conversationId);

  /**
   * 可见截止（watermark）。
   *
   * 〔为什么心跳不能用 0〕心跳的 `seq` 是 null（运行时 §3.1）。如果直接
   * `wake.seq ?? 0`，`visible` 就是空数组——**主动巡视的 agent 什么都看不到**，
   * 醒一次白跑一次模型调用。
   *
   * 心跳的正确截止是**消息流末尾**：它要"看看有没有积压的活"，
   * 那就得能看到最新的那些。而"我读到哪了"由 `lastReadSeq` 单独表达，
   * 装配里会把未读的标出来。
   *
   * 〔为什么不给心跳也塞一个真实 seq〕那会污染唤醒留痕——
   * 心跳不是被某条消息触发的，写个假的 seq 会让人误读因果。
   */
  const watermark =
    wake.seq ?? (messages.length > 0 ? (messages[messages.length - 1]?.seq ?? 0) : 0);
  const visible = messages.filter((m) => m.seq <= watermark);

  const recent = visible.slice(-10);
  const recentText = recent
    .map((m) => `${m.actorId}: ${m.text}`)
    .join('\n');

  // 触发消息是否真的点名了我——决定 trigger 段的标签，也决定 presence 段的第一句。
  const triggerMsg = visible[visible.length - 1];
  const triggerMentionsMe =
    wake.source === 'MENTION' || (triggerMsg?.text ?? '').includes(`@${agentId}`);

  const segments: Segment[] = [
    {
      id: 'identity',
      kind: 'identity',
      retention: { kind: 'Required' },
      text: `你是 ${agentId}。这是一个协作会话，参与者可能有人也有 agent。`,
    },
    {
      id: `trigger-${watermark}`,
      /**
       * 〔为什么这里按是否点名分两种 kind〕
       * 原来固定用 'mentioned'，渲染成「## 点名我的消息」——
       * 但群聊里大多数消息**根本没点名任何人**。
       * 那等于告诉模型"这条是点你的"，是最直接的误导：
       * 它会觉得自己被指名，当然必须回。这正是"全员抢答"的一个隐藏成因。
       *
       * 标签是给模型的分段信号，必须与事实一致。
       */
      kind: 'trigger',
      retention: { kind: 'Required' },
      text: visible[visible.length - 1]
        ? `${visible[visible.length - 1]?.actorId}: ${visible[visible.length - 1]?.text}`
        : '',
      seq: watermark,
    },
  ];

  // ★ 记忆索引（阶段 E3）：让 agent 真的"记得"东西。
  //
  // 〔为什么给索引而不是全部记忆〕记忆 §1.3 / §13.3：
  //   索引是**唯一自动进上下文**的东西，上限 200 行 / 25KB。
  //   详情靠 grep 按需读——这正是"指针 + grep"（主设计 §9.5）。
  //
  // 〔为什么只给 ACTIVE〕这是硬规则①的唯一闸门在前端的延续：
  //   `loadForPrompt` 已经过滤，这里再数一次是为了"没有记忆就不给空段"。
  // 〔为什么直接查账本而不是读 MEMORY.md〕
  // 第一版要求"索引文件存在"才给记忆段，结果刚 confirm 的记忆进不了上下文——
  // 因为 MEMORY.md 只在巩固（consolidate）时渲染，而确认是随时发生的。
  // **一个刚被确认的事实应该立刻可用**，不该等下一次睡眠。
  // 索引文件仍然有用（人要看、grep 要看），但它不该是装配的前置条件。
  const activeEntries = await loadForPrompt(root, agentId, { limit: 20 }).catch(() => []);
  if (activeEntries.length > 0) {
    segments.push({
      id: 'memory',
      kind: 'pointer',
      // 记忆是「旁注」档：它影响判断，但不是本轮必须的事实
      retention: { kind: 'Optional', priority: 'Commentary' },
      text:
        `以下是你已确认的经验（${activeEntries.length} 条，详情可 grep memory/ 目录）：\n` +
        activeEntries.map((e) => `- [${e.key}] ${e.canonicalText}`).join('\n'),
      age: 0,
    });
  }

  // ★ 阶段 C：把"在场事实"放进上下文，让沉默成为理性选择。
  //
  // 〔依据〕运行时 §3.2 的唤醒记录样例里，`skippedReason` 写的是
  // **"别人在对话，与我无关"** —— 设计预期 agent 会因"别人在场"而沉默。
  // 但要做出这个判断，它得先知道别人在场。改之前它什么都不知道，
  // 于是"不回"不是选项，必然全员抢答。
  //
  // 〔注意：这是事实，不是规则〕
  // 全部写成陈述句，不含"你应该""如果你是第二个""最多一人回复"这类指令。
  // 写规则就成了被否决的中央调度器（§17 #1：那是机器模型）。
  const presence: string[] = [];

  // ① 这条消息对着谁
  const trigger = triggerMsg;
  if (trigger !== undefined) {
    if (triggerMentionsMe) {
      presence.push('这条消息点名了你。');
    } else if (wake.source === 'DELEGATION') {
      presence.push('这条是委派给你的。');
    } else {
      presence.push('这条消息没有点名任何人——它是对整个会话说的。');
    }
    presence.push(`说话的人是 ${trigger.actorId}。`);
  }

  // ② 还有谁也被叫醒了
  const others = wake.alsoWoken ?? [];
  if (others.length > 0) {
    presence.push(
      `同一条消息也唤醒了：${others.join('、')}。他们和你一样收到了这条，也可能回应。`,
    );
  } else if (wake.source === 'MESSAGE') {
    presence.push('这条消息只唤醒了你。');
  }

  // ②' 此刻谁**正在处理**这条（动态事实，比"在场"更有用）
  //
  // 〔为什么这条比"还有谁被叫醒"有用〕"被叫醒"是静态的——它不随时间变化，
  // 无法回答"该不该现在说"。而"有人正在处理"意味着：如果我等一等，
  // 可能就不用说了。这正是人类群聊里"看到对方正在输入"的作用。
  if (othersInFlight.length > 0) {
    presence.push(
      `此刻还有 ${othersInFlight.join('、')} 正在处理这条消息（他们也在读同样的内容）。`,
    );
  }

  // ③ 刚才谁说过话（除了触发的那条）
  const beforeTrigger = visible.slice(0, -1).slice(-6);
  if (beforeTrigger.length > 0) {
    const lines = beforeTrigger.map(
      (m) => `- ${m.actorId}（${humanAge(m.ts)}）：${(m.text ?? '').replace(/\s+/g, ' ').slice(0, 60)}`,
    );
    presence.push('这条之前最近的几条：', ...lines);
  }

  if (presence.length > 0) {
    segments.push({
      id: 'presence',
      kind: 'presence',
      // 属于「旁注」档：比工具结果值钱，但不如历史消息必留
      retention: { kind: 'Optional', priority: 'Commentary' },
      text: presence.join('\n'),
      age: 0,
    });
  }

  if (recentText !== '') {
    segments.push({
      id: 'recent',
      kind: 'recent',
      retention: { kind: 'Historical' },
      text: recentText,
      age: 1,
    });
  }

  // ★ 任务板：这个 agent 能看到的活。
  //
  // 〔为什么必须给〕不给的话，agent 根本不知道有任务存在——
  // 那"四种参与方式"就只是数据结构的可能性，不是真实行为。
  //
  // 〔为什么是 Required〕"当前任务"属于 Required（运行时 §5.2）。
  // 但如果板太大，全量塞进去会撑爆窗口——所以只给**还没满、还没做完**的那些。
  const openTasks = await loadOpenTasks(root, agentId).catch(() => []);
  if (openTasks.length > 0) {
    segments.push({
      id: 'taskboard',
      kind: 'pending',
      retention: { kind: 'Required' },
      text: renderTaskboard(openTasks, agentId),
    });
  }

  // 游标里的待办（如果存在）
  //
  // ★ 这里必须给**实质内容**，不能只给 seq 列表。
  //
  // 〔为什么〕协作 §5.2 说 pendingSet 支撑"稍后回"：
  //    t1 忙完 / 下次醒来 → 从 pendingSet 挑一条 → 回复 or 放弃
  // 要"挑一条"，agent 得知道：谁说的、说了什么、多久以前、之前为什么没回。
  // 只给 `seq 47, 88` 它无从判断，只能再花一次工具调用去读——
  // 而"挑哪条"本来可以零成本决定。
  const cursor = await loadCursor(root, conversationId, agentId).catch(() => null);
  if (cursor && cursor.pendingSet.length > 0) {
    const lines: string[] = [];
    // 最多列 10 条：再多也不会逐条处理，而全量列会把窗口吃掉。
    const MAX_PENDING_LINES = 10;
    const shown = cursor.pendingSet.slice(0, MAX_PENDING_LINES);
    for (const item of shown) {
      const m = messages.find((x) => x.seq === item.seq);
      // 搁置次数要显示出来——它是"反复搁置"的唯一可见信号，
      // 也是 agent 判断"这条我是不是一直在躲"的依据。
      const times = item.deferCount > 1 ? `（已搁置 ${item.deferCount} 次）` : '';
      if (m === undefined) {
        // 消息可能被清理过——如实说，不要假装它还在
        lines.push(`- seq ${item.seq}${times}（原文已不可见）`);
        continue;
      }
      const ago = humanAge(m.ts);
      const flat = (m.text ?? '').replace(/\s+/g, ' ').trim();
      const excerpt = flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
      const why = item.lastReason === '' ? '' : `｜上次搁置理由：${item.lastReason}`;
      lines.push(`- seq ${item.seq}${times} · ${m.actorId} · ${ago}：${excerpt}${why}`);
    }
    if (cursor.pendingSet.length > shown.length) {
      lines.push(`- …另有 ${cursor.pendingSet.length - shown.length} 条`);
    }
    segments.push({
      id: 'pending',
      kind: 'pending',
      // 待办属于「旁注」档：比工具结果更值钱，但不如历史消息必留
      retention: { kind: 'Optional', priority: 'Commentary' },
      text: [
        `你有 ${cursor.pendingSet.length} 条还没处理的消息（你之前选择稍后回）：`,
        ...lines,
        '',
        '你可以现在回其中一条（speak 时用 replyToSeq 指回去），也可以继续放着。',
        '不处理也是合法选择——不需要为了清空而回复。',
      ].join('\n'),
    });
  }

  return segments;
}

/**
 * 读出这个 agent 能看到的需求：还没满、还没做完、且它在候选里（或没指定候选）。
 *
 * **过滤掉已满的**——否则满板会挤占窗口，而它根本接不了。
 */
async function loadOpenTasks(root: string, agentId: string): Promise<TaskAggregate[]> {
  const all = await aggregateBoard(boardPathOf(root));
  return all.filter((t) => {
    if (t.state === 'completed' || t.state === 'stalled') return false;
    if (t.remaining <= 0) return false;
    // 指定了候选：只给候选；没指定：都能看到
    if (t.candidates.length > 0 && !t.candidates.includes(agentId)) return false;
    // 已经接了的不用再提示
    if (t.accepted.includes(agentId)) return false;
    return true;
  });
}

/**
 * 把任务渲染成一段可读文本。
 *
 * **只给"接不接"需要的信息**：标题、模式、空位、验收标准。
 * 不给完整描述——那是接之后才需要读的（按需读，反模式 #8）。
 */
function renderTaskboard(tasks: readonly TaskAggregate[], agentId: string): string {
  const lines = [
    '任务板上有这些还没人接的活。',
    '',
    '**板的用途是让所有人知道谁在做**——它不是待办清单，是共享状态。',
    '所以「做完了但没在板上认领」这种情况下，别人看到的是一个没人接的活：',
    '可能有人重复做一遍，也可能人以为没人管而自己去接手。',
    '',
    'claim 需要带 expectedRevision（就是下面每个任务标的 revision），',
    '这是为了防止你基于过时信息做决定——如果那时被别人改了，claim 会被拒，',
    '你应该重读任务再决定。',
    '',
    '不想接就 decline，并给出具体原因。原因会聚合：如果所有人都拒绝，',
    '人能看到「大家拒绝的理由是同一个」，那通常说明派活的人没写清楚，',
    '而不是所有 agent 都有问题。',
    '',
    '**硬接比不接更糟**：做坏之后要返工，而且人以为你接了。',
    '',
  ];
  for (const t of tasks) {
    const modeLabel =
      t.mode === 'solo'
        ? '单接（只有一个人做）'
        : t.mode === 'coop'
          ? '协作（多人各做一片）'
          : '竞争（多人各做一份，最后选最好的）';
    lines.push(`· ${t.taskId}：${t.subject}`);
    lines.push(`  ${modeLabel}，还有 ${t.remaining} 个空位，revision=${t.revision}`);
    if (t.declined.length > 0) {
      lines.push(
        `  已有 ${t.declined.length} 人拒绝：${t.declined.map((d) => `${d.agentId}（${d.reason}）`).join('、')}`,
      );
    }
    lines.push('');
  }
  void agentId;
  return lines.join('\n');
}

/**
 * 把时间戳变成"多久以前"。
 *
 * 〔为什么要人话〕`2026-11-27T16:44:04.109Z` 对判断"该不该现在回"没有帮助。
 * "3 小时前"才有。
 */
export function humanAge(iso: string, now: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return '时间未知';
  const diff = Math.max(0, now - then);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return '刚刚';
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}
