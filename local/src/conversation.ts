/**
 * 会话元数据与两个私有指针。
 *
 * 设计文档 §5.2 / §5.7：
 * - 只有一种会话模型：参与者集合 + 一条消息流
 * - 私聊/群聊/纯 Agent 群只是成员构成不同，**不是不同类型**
 * - 每个参与者有两个**不同**的指针：
 *     lastReadSeq  —— 我看到哪了（已读回执，别人可见）
 *     pendingSet   —— 我看到了但还没处理（私有待办）
 *   "已读 ≠ 已处理"，这是"稍后回复"能成立的前提
 */

import { join } from 'node:path';
import { readTextFile, writeFileAtomic, withLock } from './fsx.js';
import { assertSafeId, conversationDir, layout } from './paths.js';

export const CONVERSATION_META_VERSION = 1;

export type ParticipantKind = 'human' | 'agent';

export type ParticipantRole = 'owner' | 'member' | 'spectator';

export interface Participant {
  actorId: string;
  kind: ParticipantKind;
  role: ParticipantRole;
  joinedAt: string;
}

export interface ConversationMeta {
  version: number;
  id: string;
  /**
   * 会话形态只是提示信息，不影响存储结构。
   * 真正决定行为的是「有没有人类成员」。
   */
  name?: string;
  createdAt: string;
  participants: Participant[];
}

/**
 * 一条"看到了但还没处理"的消息。
 *
 * 〔为什么从 `number[]` 升级成条目〕阶段 B 只要"记得有这条"就够了，
 * 但阶段 E4 要判断"**反复搁置**"——那需要次数与原因。
 * 只有序号时，`triagePending` 没有数据来源，E4 的代码就是"算得对但没人调用"。
 *
 * 〔字段为什么是这几个〕
 *   `since`        —— 什么时候开始搁置（判断"过期"）
 *   `deferCount`   —— 搁置了几次（判断"反复"）
 *   `lastReason`   —— 最近一次为什么搁置（判断"是不是同一类事"）
 * 三个都来自"醒来后要不要回它"这个决定本身，不是额外的记账负担。
 */
export interface PendingEntry {
  seq: number;
  /** 首次被搁置的时间（ISO）。 */
  since: string;
  /** 被搁置的次数。每次 defer 递增。 */
  deferCount: number;
  /** 最近一次搁置时给的理由。空串表示没给。 */
  lastReason: string;
}

export interface Cursor {
  lastReadSeq: number;
  /** 已看到但尚未处理的消息 seq。允许为空。 */
  pendingSet: PendingEntry[];
  updatedAt: string;
}

/**
 * 把磁盘上的 `pendingSet` 归一化成条目数组。
 *
 * ★ **必须兼容旧格式**（`number[]`）。
 * 阶段 B 写进去的是纯序号；升级后如果直接当对象读，
 * 已有的待办会全部丢失——那正是"改了数据结构没处理历史数据"的老毛病
 * （第 35 轮 `detail` 格式变过时踩过一次）。
 *
 * 旧条目没有 `since`/`deferCount`/`lastReason`，按保守值补：
 *   since      = 纪元时间（视为很久以前，让整理逻辑能处理它）
 *   deferCount = 1（至少搁置过一次，这是事实）
 *   lastReason = ''（不知道原因，如实留空）
 */
export function normalizePending(raw: unknown): PendingEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PendingEntry[] = [];
  const seen = new Set<number>();

  for (const item of raw) {
    // 新格式：对象
    if (item !== null && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const seq = obj['seq'];
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq <= 0) continue;
      if (seen.has(seq)) continue;
      seen.add(seq);
      out.push({
        seq,
        since: typeof obj['since'] === 'string' ? obj['since'] : EPOCH,
        deferCount:
          typeof obj['deferCount'] === 'number' && obj['deferCount'] > 0
            ? Math.floor(obj['deferCount'])
            : 1,
        lastReason: typeof obj['lastReason'] === 'string' ? obj['lastReason'] : '',
      });
      continue;
    }
    // 旧格式：纯序号
    if (typeof item === 'number' && Number.isInteger(item) && item > 0) {
      if (seen.has(item)) continue;
      seen.add(item);
      out.push({ seq: item, since: EPOCH, deferCount: 1, lastReason: '' });
    }
  }

  return out.sort((a, b) => a.seq - b.seq);
}

/** 旧格式没有起始时间时用的保守值：视为很久以前。 */
const EPOCH = '1970-01-01T00:00:00.000Z';

function emptyCursor(): Cursor {
  return { lastReadSeq: 0, pendingSet: [], updatedAt: new Date(0).toISOString() };
}

function metaPath(root: string, conversationId: string): string {
  return join(conversationDir(root, conversationId), 'meta.json');
}

function metaLockPath(root: string, conversationId: string): string {
  return join(conversationDir(root, conversationId), '.meta.lock');
}

function cursorPath(root: string, conversationId: string, actorId: string): string {
  return join(conversationDir(root, conversationId), 'cursors', `${actorId}.json`);
}

/**
 * 游标的锁文件必须与游标文件**分开**。
 * 早期版本把锁建在 cursorPath 上，锁文件内容（pid + 时间戳）会被当成游标读进去，
 * 表现为"游标文件损坏"。锁与数据永不共用路径。
 */
function cursorLockPath(root: string, conversationId: string, actorId: string): string {
  return join(conversationDir(root, conversationId), 'cursors', `.${actorId}.lock`);
}

export async function loadMeta(
  root: string,
  conversationId: string,
): Promise<ConversationMeta | null> {
  const raw = await readTextFile(metaPath(root, conversationId));
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`会话 meta 不是合法 JSON：${conversationId}`);
  }
  return normalizeMeta(parsed, conversationId);
}

function normalizeMeta(parsed: unknown, conversationId: string): ConversationMeta {
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`会话 meta 结构非法：${conversationId}`);
  }
  const record = parsed as Record<string, unknown>;
  const participantsRaw = record['participants'];
  if (!Array.isArray(participantsRaw)) {
    throw new Error(`会话 meta 缺少 participants：${conversationId}`);
  }
  const participants: Participant[] = participantsRaw.map((item, index) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`participants[${index}] 不是对象：${conversationId}`);
    }
    const p = item as Record<string, unknown>;
    const actorId = p['actorId'];
    const kind = p['kind'];
    const role = p['role'];
    if (typeof actorId !== 'string' || !actorId) {
      throw new Error(`participants[${index}].actorId 缺失：${conversationId}`);
    }
    if (kind !== 'human' && kind !== 'agent') {
      throw new Error(`participants[${index}].kind 非法：${conversationId}`);
    }
    if (role !== 'owner' && role !== 'member' && role !== 'spectator') {
      throw new Error(`participants[${index}].role 非法：${conversationId}`);
    }
    return {
      actorId,
      kind,
      role,
      joinedAt: typeof p['joinedAt'] === 'string' ? p['joinedAt'] : new Date(0).toISOString(),
    };
  });

  const meta: ConversationMeta = {
    version:
      typeof record['version'] === 'number'
        ? (record['version'] as number)
        : CONVERSATION_META_VERSION,
    id: conversationId,
    createdAt:
      typeof record['createdAt'] === 'string' ? record['createdAt'] : new Date().toISOString(),
    participants,
  };
  if (typeof record['name'] === 'string') meta.name = record['name'];
  return meta;
}

/**
 * 创建会话。
 * 参与者可含人和 Agent，结构完全相同（§4.1）。
 * 唯一约束：至少一个成员；actorId 不允许重复。
 */
export async function createConversation(
  root: string,
  conversationId: string,
  participants: Omit<Participant, 'joinedAt'>[],
  options: { name?: string } = {},
): Promise<ConversationMeta> {
  assertSafeId(conversationId, 'conversationId');
  if (participants.length === 0) throw new Error('会话至少要有一个参与者');

  const seen = new Set<string>();
  for (const p of participants) {
    assertSafeId(p.actorId, 'actorId');
    if (seen.has(p.actorId)) throw new Error(`参与者重复：${p.actorId}`);
    seen.add(p.actorId);
  }

  return withLock(metaLockPath(root, conversationId), async () => {
    const existing = await loadMeta(root, conversationId);
    if (existing) throw new Error(`会话已存在：${conversationId}`);
    const now = new Date().toISOString();
    const meta: ConversationMeta = {
      version: CONVERSATION_META_VERSION,
      id: conversationId,
      createdAt: now,
      participants: participants.map((p) => ({ ...p, joinedAt: now })),
    };
    if (options.name !== undefined) meta.name = options.name;
    await writeFileAtomic(metaPath(root, conversationId), `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  });
}

/** 加入参与者（幂等：已存在则忽略）。 */
export async function addParticipant(
  root: string,
  conversationId: string,
  participant: Omit<Participant, 'joinedAt'>,
): Promise<ConversationMeta> {
  assertSafeId(participant.actorId, 'actorId');
  return withLock(metaLockPath(root, conversationId), async () => {
    const meta = await loadMeta(root, conversationId);
    if (!meta) throw new Error(`会话不存在：${conversationId}`);
    if (meta.participants.some((p) => p.actorId === participant.actorId)) return meta;
    meta.participants.push({ ...participant, joinedAt: new Date().toISOString() });
    await writeFileAtomic(metaPath(root, conversationId), `${JSON.stringify(meta, null, 2)}\n`);
    return meta;
  });
}

/**
 * 会话里是否有人类成员。
 * 这是唯一需要判断"会话形态"的地方（§4.1）：有 → 按人类参与的群处理通知与已读。
 */
export function hasHuman(meta: ConversationMeta): boolean {
  return meta.participants.some((p) => p.kind === 'human');
}

export async function loadCursor(
  root: string,
  conversationId: string,
  actorId: string,
): Promise<Cursor> {
  assertSafeId(actorId, 'actorId');
  const raw = await readTextFile(cursorPath(root, conversationId, actorId));
  if (raw === null) return emptyCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`游标文件损坏：${conversationId}/${actorId}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`游标结构非法：${conversationId}/${actorId}`);
  }
  const record = parsed as Record<string, unknown>;
  const lastReadSeq = typeof record['lastReadSeq'] === 'number' ? record['lastReadSeq'] : 0;
  const pendingRaw = record['pendingSet'];
  const pendingSet = normalizePending(pendingRaw);
  return {
    lastReadSeq,
    pendingSet,
    updatedAt:
      typeof record['updatedAt'] === 'string' ? record['updatedAt'] : new Date(0).toISOString(),
  };
}

async function saveCursor(
  root: string,
  conversationId: string,
  actorId: string,
  cursor: Cursor,
): Promise<void> {
  await writeFileAtomic(
    cursorPath(root, conversationId, actorId),
    `${JSON.stringify(cursor, null, 2)}\n`,
  );
}

/**
 * 标记已读到某条。
 *
 * 两条规则：
 * 1. 只前进不后退（消息流 append-only，回退会让已读状态倒流）
 * 2. **不清空 pendingSet**。读到第 N 条不代表处理了第 N-1 条——
 *    这正是"已读 ≠ 已处理"（§5.2）。待办只能被 settle 或睡眠清算移除。
 */
export async function markRead(
  root: string,
  conversationId: string,
  actorId: string,
  seq: number,
): Promise<Cursor> {
  return withLock(cursorLockPath(root, conversationId, actorId), async () => {
    const cursor = await loadCursor(root, conversationId, actorId);
    cursor.lastReadSeq = Math.max(cursor.lastReadSeq, seq);
    cursor.updatedAt = new Date().toISOString();
    await saveCursor(root, conversationId, actorId, cursor);
    return cursor;
  });
}

/**
 * 把消息放入待处理集合——这就是"稍后回复"的落地方式：
 * 我看到了（lastReadSeq 前进），但先不回（pendingSet 保留）。
 */
export async function defer(
  root: string,
  conversationId: string,
  actorId: string,
  seq: number,
  options: { reason?: string; now?: number } = {},
): Promise<Cursor> {
  return withLock(cursorLockPath(root, conversationId, actorId), async () => {
    const cursor = await loadCursor(root, conversationId, actorId);
    const now = new Date(options.now ?? Date.now()).toISOString();
    const existing = cursor.pendingSet.find((e) => e.seq === seq);

    if (existing === undefined) {
      // 第一次搁置：记下起始时间与次数
      cursor.pendingSet.push({
        seq,
        since: now,
        deferCount: 1,
        lastReason: options.reason ?? '',
      });
    } else {
      // 再次搁置：累计次数，刷新原因
      //
      // 〔为什么要累计〕阶段 E4 的"反复搁置变成自我认知"需要这个数字。
      // 只记"在不在待办里"，永远不知道它被放了几次。
      existing.deferCount += 1;
      if (options.reason !== undefined && options.reason !== '') {
        existing.lastReason = options.reason;
      }
    }
    cursor.pendingSet.sort((a, b) => a.seq - b.seq);
    cursor.lastReadSeq = Math.max(cursor.lastReadSeq, seq);
    cursor.updatedAt = now;
    await saveCursor(root, conversationId, actorId, cursor);
    return cursor;
  });
}


/** 从待处理集合移除（回复完或决定不回了）。 */
export async function settle(
  root: string,
  conversationId: string,
  actorId: string,
  seq: number,
): Promise<Cursor> {
  return withLock(cursorLockPath(root, conversationId, actorId), async () => {
    const cursor = await loadCursor(root, conversationId, actorId);
    cursor.pendingSet = cursor.pendingSet.filter((e) => e.seq !== seq);
    cursor.updatedAt = new Date().toISOString();
    await saveCursor(root, conversationId, actorId, cursor);
    return cursor;
  });
}


/**
 * 未读消息数：基于 lastReadSeq，由消息流本身推断，不额外存计数。
 * 这与"未读数是计算值而非冗余字段"的取舍一致。
 */
export function unreadCount(cursor: Cursor, currentLastSeq: number): number {
  return Math.max(0, currentLastSeq - cursor.lastReadSeq);
}

/**
 * 列出某个 actor 参与的所有会话。
 *
 * 〔为什么需要〕PROACTIVE（阶段 F）要求 agent 能**自己醒来**去找事做——
 * 那就得知道"我在哪些会话里"。之前 `worker` 的 `conversations()` 恒为 `[]`，
 * 于是心跳唤醒的 conversationId 是空串，装配直接返回空上下文，
 * 醒了等于没醒。
 *
 * 〔为什么扫目录而不是维护一张索引〕会话量级是几十到几百，扫一遍
 * mirror 下每个会话的 meta.json 是毫秒级；而维护索引会引入"索引与实际不一致"
 * 这类只有出问题时才发现的缺陷。文件系统本身就是权威。
 */
export async function listConversationsFor(
  root: string,
  actorId: string,
): Promise<Array<{ conversationId: string; meta: ConversationMeta }>> {
  const { readdir } = await import('node:fs/promises');
  const base = layout(root).mirrorDir;
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }

  const out: Array<{ conversationId: string; meta: ConversationMeta }> = [];
  for (const name of names) {
    // 只在 meta.json 存在时才算会话（cursors/ 之类的目录不算）
    const meta = await loadMeta(root, name).catch(() => null);
    if (meta === null) continue;
    if (!meta.participants.some((p) => p.actorId === actorId)) continue;
    out.push({ conversationId: name, meta });
  }
  // 稳定顺序：心跳按字母序前进，避免每次从同一个会话开始
  out.sort((a, b) => a.conversationId.localeCompare(b.conversationId));
  return out;
}
