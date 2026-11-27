/**
 * 压缩：视图操作，不是存储操作。
 *
 * **文档依据（逐条对齐，不自行发挥）：**
 *
 *   体系 §5.8「上下文压缩不是删除」
 *     · 真相与视图分离：`messages.ndjson` 是真相，`surface` 是喂给模型的视图
 *     · `shadowedSeqs` 是"被遮蔽的是哪些消息"的**权威地址表**
 *     · 四条推论：必须记 shadowedSeqs / 只在视图生效 / 压缩前必须 flush /
 *       `compaction/start` 无 `end` = 可检测的遗留锁
 *
 *   运行时 §5.4「压缩」
 *     · 触发：token 估算 > 窗口 × 0.75 / 一次请求真的溢出 / 空闲且历史长
 *     · 产出字段：kind, summary, shadowedSeqs, shadowedTokenCount, provider, model, createdAt
 *     · 三条硬要求：原文不动、先 flush 再压缩、shadowedSeqs 是**列表不是区间**
 *     · 回读工具：`readShadowed(conversationId, seqs) → 原文`
 *
 * 三层分离（照 codex `apply-patch` 的切分方式）：
 *   ① 事件写入（append-only 到 messages.ndjson 同目录的单独文件）
 *   ② 视图派生（从事件算出"当前模型该看到什么"）
 *   ③ 回读（按 seq 取原文）
 */

import { join } from 'node:path';
import { ensureDir, readTextFile, writeFileAtomic } from './fsx.js';
import { readMessages, appendMessage } from './message.js';
import { assertSafeId, conversationDir } from './paths.js';
import { estimateTokens } from './assemble.js';

// ── 事件（三项，都只写日志，绝不进 surface） ────────

export interface CompactionStart {
  kind: 'compaction/start';
  at: string;
  /** 本次压缩要覆盖的 seq 范围（含两端）。 */
  startSeq: number;
  endSeq: number;
}

export interface CompactionSummary {
  kind: 'compaction/summary';
  /** 字段名按运行时 §5.4：createdAt。 */
  createdAt: string;
  summary: string;
  /** ★ 权威地址表：列表，不是区间（一次压缩可能不连续）。 */
  shadowedSeqs: number[];
  shadowedTokenCount: number;
  provider: string;
  model: string;
}

export interface CompactionEnd {
  kind: 'compaction/end';
  at: string;
}

export type CompactionEvent = CompactionStart | CompactionSummary | CompactionEnd;

export interface CompactionState {
  /** 最近一次成功的摘要；从未压缩过为 null。 */
  summary: CompactionSummary | null;
  /** 所有历史摘要（多次压缩会累积）。 */
  allSummaries: CompactionSummary[];
  /** 被遮蔽的全部 seq（多个摘要合并去重）。 */
  shadowedSeqs: number[];
  /** 有一个 start 但没有配对的 end —— 上次压缩中途崩了。 */
  unresolvedStart: CompactionStart | null;
}

const EVENTS_FILE = 'compaction.ndjson';

function eventsPath(root: string, conversationId: string): string {
  assertSafeId(conversationId, 'conversationId');
  return join(conversationDir(root, conversationId), EVENTS_FILE);
}

// ── ① 事件读写 ──────────────────────────────────────

export async function readCompactionEvents(
  root: string,
  conversationId: string,
): Promise<CompactionEvent[]> {
  const text = await readTextFile(eventsPath(root, conversationId));
  if (text === null) return [];
  const out: CompactionEvent[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as CompactionEvent);
    } catch {
      // 坏行跳过：压缩事件不是真相源，真相是 messages.ndjson
    }
  }
  return out;
}

async function appendCompactionEvent(
  root: string,
  conversationId: string,
  event: CompactionEvent,
): Promise<void> {
  const p = eventsPath(root, conversationId);
  await ensureDir(join(conversationDir(root, conversationId)));
  const existing = (await readTextFile(p)) ?? '';
  await writeFileAtomic(p, `${existing}${JSON.stringify(event)}\n`);
}

/** 从事件流算出当前状态（含"上次压缩崩了"的检测）。 */
export function deriveState(events: readonly CompactionEvent[]): CompactionState {
  const summaries: CompactionSummary[] = [];
  let pending: CompactionStart | null = null;

  for (const e of events) {
    if (e.kind === 'compaction/start') {
      // 新的 start 覆盖未完成的旧 start（同一段被重试压缩）
      pending = e;
    } else if (e.kind === 'compaction/summary') {
      summaries.push(e);
    } else if (e.kind === 'compaction/end') {
      pending = null;
    }
  }

  const shadowed = new Set<number>();
  for (const s of summaries) for (const seq of s.shadowedSeqs) shadowed.add(seq);

  return {
    summary: summaries.length === 0 ? null : (summaries[summaries.length - 1] ?? null),
    allSummaries: summaries,
    shadowedSeqs: [...shadowed].sort((a, b) => a - b),
    unresolvedStart: pending,
  };
}

// ── ② 压缩执行 ──────────────────────────────────────

export interface CompactOptions {
  /** 要遮蔽哪些 seq。必须按升序、且都真实存在。 */
  shadowedSeqs: number[];
  /** 摘要文本。 */
  summary: string;
  provider: string;
  model: string;
  /** 时钟，便于测试。 */
  now?: () => number;
}

export interface CompactResult {
  summary: CompactionSummary;
  /** 遮蔽前后的 token 估算对比。 */
  tokensBefore: number;
  tokensAfter: number;
}

/**
 * 执行一次压缩。
 *
 * 三条硬要求逐一落实：
 *   1. **原文不动** —— 只写 `compaction.ndjson`，从不碰 `messages.ndjson`
 *   2. **先 flush 再压缩** —— 调用方必须先把待遮蔽内容落盘（本函数校验它们存在）
 *   3. **shadowedSeqs 是列表不是区间** —— 参数就是列表，原样存储
 */
export async function compact(
  root: string,
  conversationId: string,
  options: CompactOptions,
): Promise<CompactResult> {
  const now = options.now ?? Date.now;
  const seqs = [...options.shadowedSeqs].sort((a, b) => a - b);

  if (seqs.length === 0) {
    throw new Error('压缩必须遮蔽至少一条消息');
  }

  // 硬要求 2 的落地：被遮蔽的消息必须真实存在（即已 flush 落盘）。
  // 如果摘要引用的原文不存在，崩溃后这个摘要就指向虚空。
  const { messages } = await readMessages(root, conversationId);
  const existing = new Set(messages.map((m) => m.seq));
  const missing = seqs.filter((s) => !existing.has(s));
  if (missing.length > 0) {
    throw new Error(
      `被遮蔽的消息不存在（未落盘？）：${missing.join(', ')}。压缩前必须先 flush。`,
    );
  }

  const shadowed = messages.filter((m) => seqs.includes(m.seq));
  const tokensBefore = shadowed.reduce((n, m) => n + estimateTokens(m.text ?? ''), 0);
  const tokensAfter = estimateTokens(options.summary);

  const at = new Date(now()).toISOString();
  const startSeq = seqs[0] ?? 0;
  const endSeq = seqs[seqs.length - 1] ?? 0;

  // ① start：崩溃检测点
  await appendCompactionEvent(root, conversationId, {
    kind: 'compaction/start',
    at,
    startSeq,
    endSeq,
  });

  // ② summary：摘要 + 权威地址表
  const summary: CompactionSummary = {
    kind: 'compaction/summary',
    createdAt: at,
    summary: options.summary,
    shadowedSeqs: seqs,
    shadowedTokenCount: tokensBefore,
    provider: options.provider,
    model: options.model,
  };
  await appendCompactionEvent(root, conversationId, summary);

  // ③ end：解除"崩了"的标记
  await appendCompactionEvent(root, conversationId, { kind: 'compaction/end', at });

  return { summary, tokensBefore, tokensAfter };
}

// ── ③ 视图派生 ──────────────────────────────────────

export interface Surface {
  /** 摘要（未压缩过为 null）。 */
  summary: string | null;
  /** 喂给模型的消息：已排除被遮蔽的。 */
  visible: Awaited<ReturnType<typeof readMessages>>['messages'];
  /** 被遮蔽的 seq（模型可以据此要求回读）。 */
  shadowedSeqs: number[];
}

/**
 * 算出"当前模型该看到什么"。
 *
 * **压缩只在这里生效**——`messages.ndjson` 从不减少。
 */
export async function deriveSurface(
  root: string,
  conversationId: string,
  options: { limit?: number } = {},
): Promise<Surface> {
  const state = deriveState(await readCompactionEvents(root, conversationId));
  const shadowedSet = new Set(state.shadowedSeqs);
  const { messages } = await readMessages(root, conversationId);

  const visible = messages.filter((m) => !shadowedSet.has(m.seq));
  const limit = options.limit ?? visible.length;

  return {
    summary: state.summary?.summary ?? null,
    visible: visible.slice(-limit),
    shadowedSeqs: state.shadowedSeqs,
  };
}

// ── ④ 回读 ──────────────────────────────────────────

export interface ShadowedReadResult {
  /** 按请求顺序找到的消息。 */
  found: Array<{ seq: number; actorId: string; text: string; ts: string }>;
  /** 请求了但不存在的 seq。 */
  missing: number[];
}

/**
 * 按 seq 回读被遮蔽的原文。
 *
 * **这是"三天前的任务怎么继续"的最后一道保险**（体系 §5.8）：
 * 模型可以主动说"我看一下当时那段原文"，运行时按 seq 取回来。
 *
 * 注意：它读的是**真相**（messages.ndjson），不是视图。所以被遮蔽也能读。
 */
export async function readShadowed(
  root: string,
  conversationId: string,
  seqs: readonly number[],
): Promise<ShadowedReadResult> {
  const { messages } = await readMessages(root, conversationId);
  const bySeq = new Map(messages.map((m) => [m.seq, m]));

  const found: ShadowedReadResult['found'] = [];
  const missing: number[] = [];
  for (const seq of seqs) {
    const m = bySeq.get(seq);
    if (m === undefined) {
      missing.push(seq);
      continue;
    }
    found.push({
      seq: m.seq,
      actorId: m.actorId,
      text: m.text ?? '',
      ts: m.ts,
    });
  }
  return { found, missing };
}

// ── ⑤ 触发判断 ──────────────────────────────────────

export type CompactTrigger = 'PRESSURE' | 'OVERFLOW' | 'IDLE' | null;

export interface ShouldCompactInput {
  /** 当前未遮蔽内容的 token 估算。 */
  estimatedTokens: number;
  windowTokens: number;
  /** 上一次请求是否真的溢出了。 */
  overflowed?: boolean;
  /** 是否处于空闲（心跳）。 */
  idle?: boolean;
  /** 未遮蔽消息条数——历史太短不值得压缩。 */
  visibleCount: number;
  /** 压缩的最小消息条数，默认 10。 */
  minMessages?: number;
}

/**
 * 判断要不要压缩。
 *
 * 文档给的三个条件（运行时 §5.4），**优先级：溢出 > 压力 > 空闲**。
 */
export function shouldCompact(input: ShouldCompactInput): CompactTrigger {
  const minMessages = input.minMessages ?? 10;
  if (input.visibleCount < minMessages) return null;

  if (input.overflowed === true) return 'OVERFLOW';
  if (input.estimatedTokens > input.windowTokens * 0.75) return 'PRESSURE';
  if (input.idle === true) return 'IDLE';
  return null;
}

/** 便利：把一段消息拼成摘要的原料（真正的摘要由模型生成，这里只做格式）。 */
export function renderForSummary(
  messages: ReadonlyArray<{ seq: number; actorId: string; text: string }>,
): string {
  return messages.map((m) => `${m.seq} ${m.actorId}: ${m.text}`).join('\n');
}

void appendMessage;
