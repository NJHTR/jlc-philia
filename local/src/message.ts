/**
 * 会话消息流：append-only ndjson。
 *
 * 设计文档 §5 / §13.2：
 * - 一条消息一行，grep 天然可用，追加天然安全，损坏只损失一行
 * - seq 是会话内的全序（由单写者分配，见 §12）
 * - burst：一次发言的多条碎片，共享 burstId
 * - refs 只放引用，不放内容；附件按 sha256 内容寻址
 * - 没有"打断"语义，没有优先级：插话就是追加一条消息（§8.3）
 */

import { createHash } from 'node:crypto';
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { copyIntoContentAddressed, exists, withLock } from './fsx.js';
import { assertSafeId, conversationDir } from './paths.js';
import { ObservationClock, type TimeProvider } from './clock.js';

export const MESSAGES_FILENAME = 'messages.ndjson';
export const ATTACHMENT_DIRNAME = 'attachment';

export type MessageKind = 'text' | 'burst' | 'media' | 'system';

/**
 * 消息层的错误闭集。
 *
 * 〔为什么单独一个类〕调用方（HTTP 路由 / worker）需要区分"参数不合法"
 * 与"磁盘坏了"——前者返回 400，后者返回 500。混在 Error 里只能靠文案猜。
 */
export class MessageError extends Error {
  readonly code: MessageErrorCode;
  constructor(code: MessageErrorCode, message: string) {
    super(message);
    this.name = 'MessageError';
    this.code = code;
  }
}

export type MessageErrorCode =
  /** replyToSeq 指向未来、指向自己、或不存在。 */
  | 'INVALID_REPLY_TO'
  /** actorId / conversationId 不合规。 */
  | 'INVALID_ID'
  /** 文本为空或超长。 */
  | 'INVALID_TEXT';

export interface MessageRef {
  /** 内容哈希，去重与完整性校验的依据 */
  sha256: string;
  name?: string;
  mime?: string;
  size?: number;
  /** 会话内相对路径，形如 attachment/<sha256>-<name> */
  path?: string;
  durationMs?: number;
  width?: number;
  height?: number;
  lang?: string;
  /** 缩略图/预览帧的 sha256 */
  thumbSha256?: string;
}

export interface MessageRecord {
  seq: number;
  /** ISO 8601 */
  ts: string;
  actorId: string;
  kind: MessageKind;
  text?: string;
  /** 同一次发言的多条碎片共享 */
  burstId?: string;
  /** 显式引用它回的那条；不用"回复最后一条"（§5.6） */
  replyToSeq?: number;
  refs?: MessageRef[];
  meta?: Record<string, unknown>;
}

export type MessageDraft = Omit<MessageRecord, 'seq' | 'ts'> & { ts?: string };

/**
 * ★ 算出消息的 `ts`（A1-A6）。
 *
 * 优先级：
 *   ① 调用方显式给 draft.ts（最高，允许回溯导入）
 *   ② 单调分配器（可排序，推荐）
 *   ③ 墙上时钟（向后兼容）
 *
 * 〔为什么单调分配器优先于墙上时钟〕
 * 判据 6：日志要可重放。墙上时钟回拨会让「后写的消息 ts 更早」。
 */
function formatTs(options: {
  clock?: TimeProvider;
  observationClock?: ObservationClock;
}): string {
  const obs = options.observationClock;
  const clock = options.clock;
  if (obs !== undefined && clock !== undefined) {
    return new Date(obs.now(clock)).toISOString();
  }
  if (obs !== undefined) {
    /* 只给分配器：用它观察墙上时钟，仍能保证单调 */
    return new Date(obs.observe(Date.now())).toISOString();
  }
  return new Date().toISOString();
}

export interface ReadOptions {
  /** 只返回 seq > afterSeq 的消息 */
  afterSeq?: number;
  limit?: number;
}

export interface MalformedLine {
  lineNumber: number;
  raw: string;
  reason: string;
}

export interface ReadResult {
  messages: MessageRecord[];
  malformed: MalformedLine[];
}

export function messagesPath(root: string, conversationId: string): string {
  return join(conversationDir(root, conversationId), MESSAGES_FILENAME);
}

export function attachmentDir(root: string, conversationId: string): string {
  return join(conversationDir(root, conversationId), ATTACHMENT_DIRNAME);
}

function lockPath(root: string, conversationId: string): string {
  return join(conversationDir(root, conversationId), '.messages.lock');
}

/**
 * 读取文件尾部若干字节，用于快速取最后一条的 seq。
 * 避免每次追加都全量读文件（消息多了会变慢）。
 */
async function readTail(filePath: string, bytes: number): Promise<string> {
  const info = await stat(filePath);
  const start = Math.max(0, info.size - bytes);
  const length = info.size - start;
  if (length <= 0) return '';
  const handle = await open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

/** 取当前最大 seq；空文件返回 0。 */
export async function lastSeq(root: string, conversationId: string): Promise<number> {
  const filePath = messagesPath(root, conversationId);
  if (!(await exists(filePath))) return 0;

  const tail = await readTail(filePath, 64 * 1024);
  const lines = tail.split('\n');
  // 尾部可能截断了最后一行，从后往前找第一个能解析出 seq 的
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const seq = parsed['seq'];
      if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 0) return seq;
    } catch {
      // 截断的残行，继续往前找
    }
  }
  return 0;
}

/**
 * 截断撕裂的物理尾部。
 *
 * 取自 DSH `persistence`：「读永不返回撕裂尾部」，而截断发生在写路径、
 * 下一次 append 之前。撕裂尾部指**文件末尾没有换行结尾的不完整碎片**——
 * 也就是一次从未完成的 append 留下的残行（换行是行内最后一个字节，
 * 所以「以换行结尾」等价于「这一行被完整写出」）。
 *
 * 边界很关键：
 * - **只截断没有换行结尾的末段**。以换行结尾但内容非法的行是**真损坏**，
 *   不是撕裂，不能静默丢弃（交给 readMessages 报告，让人看见）。
 * - 中间出现的坏行同样报告而不丢弃。
 *
 * @returns 是否发生了截断
 */
async function repairTornTail(filePath: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
  if (raw.length === 0) return false;

  // 以换行结尾 => 末行已完整写出；即使 JSON 非法也属真损坏，保持原样
  if (raw.endsWith('\n')) return false;

  // 找到最后一个完整行的边界，丢弃其后的残段
  const lastNewline = raw.lastIndexOf('\n');
  if (lastNewline < 0) {
    // 整个文件都是一段残片，没有任何完整记录
    await writeFile(filePath, '', 'utf8');
    return true;
  }

  const kept = raw.slice(0, lastNewline + 1);
  const tmp = `${filePath}.repair-${process.pid}-${Date.now()}`;
  await writeFile(tmp, kept, 'utf8');
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return true;
}

/**
 * 追加一条消息，返回落库后的完整记录（含分配的 seq）。
 *
 * 并发安全：单写者假设下用锁保护"读末尾 seq + 追加"，避免两条消息拿到同一 seq。
 * 跨机场景由服务端做唯一写者，本地镜像只追加服务端下发的 seq。
 *
 * 持久性分两级（取自 DSH `persistence` 的 append / flush 划分）：
 * - `append` 成功后消息已**可见**（同实例的读能看到）
 * - 只有 `durable: true`（默认）或显式 `flushConversation` 才保证**崩溃后仍在**
 *
 * 默认 durable=true，因为消息是真相源——"发出去了但崩溃后消失"比慢一点更糟。
 * 批量写入（如睡眠巩固、镜像同步）可传 durable=false 后统一 flush。
 */
export async function appendMessage(
  root: string,
  conversationId: string,
  draft: MessageDraft,
  options: {
    durable?: boolean;
    /**
     * ★ 时间来源（A1-A6）。
     *
     * 〔为什么放在这里〕消息的 `ts` 是**留痕的时间基准** ——
     * 判据 6 要求日志可重放，而重放依赖时间戳单调。
     * 墙上时钟可能回拨，所以走单调分配器。
     *
     * 〔不给时〕沿用 draft.ts ?? new Date() —— 向后兼容。
     */
    clock?: TimeProvider;
    /**
     * 单调分配器。跨消息共享才有意义 —— 调用方应持有同一个实例。
     *
     * 〔为什么不内部建〕每次新建都会从 undefined 开始，
     * 于是每条消息都用墙上时钟 —— 单调性就没了。
     * 这与第 13 轮「调用身份计数器」的坑是同一类错误。
     */
    observationClock?: ObservationClock;
  } = {},
): Promise<MessageRecord> {
  assertSafeId(conversationId, 'conversationId');
  if (!draft.actorId) throw new Error('actorId 不能为空');
  if (draft.kind === 'text' && !draft.text?.trim()) {
    throw new Error('text 类型消息的内容不能为空');
  }
  if (draft.text !== undefined) {
    const max = 64 * 1024;
    if (draft.text.length > max) {
      throw new Error(`单条消息超过 ${max} 字符上限`);
    }
  }

  // replyToSeq 的形状校验（与具体 seq 无关的部分）：
  // 必须是正整数。指向未来 / 指向自己 / 指向不存在，都要等分配 seq 后才知道。
  if (draft.replyToSeq !== undefined) {
    if (!Number.isInteger(draft.replyToSeq) || draft.replyToSeq < 1) {
      throw new MessageError('INVALID_REPLY_TO', `replyToSeq 必须是正整数，收到 ${draft.replyToSeq}`);
    }
  }

  const filePath = messagesPath(root, conversationId);
  const durable = options.durable ?? true;

  return withLock(lockPath(root, conversationId), async () => {
    // 写路径负责修复撕裂尾部：发生在首次 append 之前，读者永不见到残行
    await repairTornTail(filePath);

    const seq = (await lastSeq(root, conversationId)) + 1;

    // ★ replyToSeq 的语义校验必须在**拿到自己的 seq 之后**做：
    //   ① 不能指向未来（>= 自己）
    //   ② 不能指向自己（== 自己，已被①覆盖，但错误文案要分开）
    //   ③ 必须真实存在（否则前端引用块会指向空）
    //
    // 〔为什么③重要〕引用是**因果指针**。指向不存在的消息，
    // 语义上等于"回复了一条没发生过的话"——比不引用更糟。
    if (draft.replyToSeq !== undefined) {
      if (draft.replyToSeq >= seq) {
        throw new MessageError(
          'INVALID_REPLY_TO',
          `replyToSeq 不能指向未来或自己：目标 ${draft.replyToSeq}，本条 seq ${seq}`,
        );
      }
      // 只在非 durable 之外的正常路径才读文件；这里直接扫一遍已存在的 seq
      const existing = await readMessages(root, conversationId);
      if (!existing.messages.some((m) => m.seq === draft.replyToSeq)) {
        throw new MessageError(
          'INVALID_REPLY_TO',
          `replyToSeq 指向的消息不存在：seq ${draft.replyToSeq}`,
        );
      }
    }

    const record: MessageRecord = {
      ...draft,
      seq,
      ts: draft.ts ?? formatTs(options),
    } satisfies MessageRecord;

    const line = `${JSON.stringify(record)}\n`;
    const handle = await open(filePath, 'a');
    try {
      await handle.write(line);
      if (durable) await handle.sync();
    } finally {
      await handle.close();
    }
    return record;
  });
}

/**
 * 持久性屏障：确保该会话所有已确认的 append 落盘。
 * 对应 DSH 的 `SessionHandle.flush()` —— 唯一承诺"崩溃后仍在"的操作。
 */
export async function flushConversation(
  root: string,
  conversationId: string,
): Promise<void> {
  const filePath = messagesPath(root, conversationId);
  let handle;
  try {
    handle = await open(filePath, 'r+');
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
      return; // 还没有任何消息，无需 flush
    }
    throw error;
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * 读取消息。
 * 畸形行不抛出、不丢弃整文件，而是收集进 malformed 返回给调用方——
 * 一条坏行不该让整个会话不可读。
 */
export async function readMessages(
  root: string,
  conversationId: string,
  options: ReadOptions = {},
): Promise<ReadResult> {
  const filePath = messagesPath(root, conversationId);
  const messages: MalformedLine[] = [];
  const records: MessageRecord[] = [];

  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT') {
      return { messages: [], malformed: [] };
    }
    throw error;
  }

  const afterSeq = options.afterSeq ?? 0;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const record = toMessageRecord(parsed);
      if (record.seq > afterSeq) records.push(record);
    } catch (error) {
      messages.push({
        lineNumber: i + 1,
        raw: line,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  records.sort((a, b) => a.seq - b.seq);
  const limited = options.limit && options.limit > 0 ? records.slice(-options.limit) : records;
  return { messages: limited, malformed: messages };
}

function toMessageRecord(parsed: Record<string, unknown>): MessageRecord {
  const seq = parsed['seq'];
  const ts = parsed['ts'];
  const actorId = parsed['actorId'];
  const kind = parsed['kind'];
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) {
    throw new Error('seq 必须是正整数');
  }
  if (typeof ts !== 'string' || !ts) throw new Error('ts 缺失');
  if (typeof actorId !== 'string' || !actorId) throw new Error('actorId 缺失');
  if (kind !== 'text' && kind !== 'burst' && kind !== 'media' && kind !== 'system') {
    throw new Error(`kind 非法：${String(kind)}`);
  }

  const record: MessageRecord = { seq, ts, actorId, kind };
  if (typeof parsed['text'] === 'string') record.text = parsed['text'];
  if (typeof parsed['burstId'] === 'string') record.burstId = parsed['burstId'];
  if (typeof parsed['replyToSeq'] === 'number') record.replyToSeq = parsed['replyToSeq'];
  if (Array.isArray(parsed['refs'])) record.refs = parsed['refs'] as MessageRef[];
  if (typeof parsed['meta'] === 'object' && parsed['meta'] !== null) {
    record.meta = parsed['meta'] as Record<string, unknown>;
  }
  return record;
}

/**
 * 把外部文件复制进会话的附件区，返回引用（内容寻址、天然去重）。
 * 消息里只存 ref，不存内容（§5.5）。
 */
export async function addAttachment(
  root: string,
  conversationId: string,
  sourcePath: string,
  options: { mime?: string } = {},
): Promise<MessageRef> {
  const info = await stat(sourcePath).catch(() => null);
  if (!info || !info.isFile()) throw new Error(`附件不存在或不是文件：${sourcePath}`);

  const data = await readFile(sourcePath);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const original = basename(sourcePath);
  const safeName = original.replace(/[\\/:*?"<>|]/g, '_');
  const relative = `${ATTACHMENT_DIRNAME}/${sha256}-${safeName}`;
  const target = join(attachmentDir(root, conversationId), `${sha256}-${safeName}`);

  await copyIntoContentAddressed(sourcePath, target);

  const ref: MessageRef = { sha256, name: original, size: info.size, path: relative };
  if (options.mime) ref.mime = options.mime;
  return ref;
}

/** 校验附件是否与记录的哈希一致（防止镜像损坏）。 */
export async function verifyAttachment(
  root: string,
  conversationId: string,
  ref: MessageRef,
): Promise<boolean> {
  const target = join(attachmentDir(root, conversationId), ref.path?.replace(`${ATTACHMENT_DIRNAME}/`, '') ?? '');
  if (!ref.path) return false;
  try {
    const data = await readFile(target);
    return createHash('sha256').update(data).digest('hex') === ref.sha256;
  } catch {
    return false;
  }
}
