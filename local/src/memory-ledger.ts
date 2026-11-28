/**
 * 记忆账本（阶段 E1）。
 *
 * 依据：记忆设计 §1.2（字段）、§1.3（三条硬规则）、§1.4（增量巩固）、§1.5（资历）
 *
 * ── 三条硬规则（本文件的核心约束）────────────────────
 *
 * ① **`CANDIDATE` 永不进提示** —— 未经确认的记忆一旦注入，会自我强化成"事实"。
 *    所以 `loadForPrompt()` 只返回 ACTIVE，且这条必须被测试钉死。
 *
 * ② **`confidence` 只来自确认与结果** —— "出现次数多"不代表对。
 *    所以本文件**不提供**"按出现次数加分"的接口。想提高置信度，
 *    只能走 `confirm()`（人确认）或 `recordOutcome()`（结果验证）。
 *
 * ③ **`expiresAt` 到期自动 `EXPIRED`** —— 否则记忆只增不减。
 *    `expireDue()` 是唯一的到期处理入口，且必须幂等。
 *
 * ── 为什么账本和详情文件分开 ──────────────────────
 *
 * 账本是**索引 + 状态机**：一行一条，能被整体加载、判断、排序。
 * 详情文件（`rule/<key>.md` 等）是**正文**：靠 grep 按需读。
 * 混在一起会让"判断这条该不该进上下文"变成读全文，成本爆炸。
 */

import { join } from 'node:path';
import { ensureDir, readTextFile, writeFileAtomic, withLock } from './fsx.js';
import { agentPaths } from './agent-state.js';

// ── 类型 ────────────────────────────────────────────

/** 认知层（记忆 §1.2）。 */
export type MemoryLayer = 'EPISODIC' | 'SEMANTIC' | 'PROCEDURAL' | 'RELATION';

/**
 * 作用域（记忆 §1.2）。
 *
 * 〔为什么 SELF 和三分的 `person/` 不同〕
 *   SELF      = 关于我自己（"赶工时我容易漏检"）
 *   PERSON    = 关于某个人（"他要结论不要过程"）
 * 两者证据来源不同、失效条件不同，不能混。
 */
export type MemoryScope =
  | 'SELF'
  | 'CONVERSATION'
  | 'PERSON'
  | 'TEAM'
  | 'PROJECT'
  | 'PROJECT_USER';

/**
 * 状态（记忆 §1.2）。
 *
 * 注意是 `SUPERSEDED` 不是 `CONFLICT`——被新证据取代，不是"冲突待解"。
 * 冲突属于 `evidence` 里的事实，不是状态。
 */
export type MemoryStatus = 'CANDIDATE' | 'ACTIVE' | 'SUPERSEDED' | 'ARCHIVED' | 'EXPIRED';

/** 来源（记忆 §1.2 的 provenance）。 */
export interface MemoryProvenance {
  /** 从谁/哪来：agentId、actorId 或 'self'。 */
  from: string;
  /** 怎么来的。 */
  via: 'OBSERVED' | 'TRANSFER' | 'CONSOLIDATED' | 'USER_CONFIRMED';
  /** 生成时间。 */
  at: string;
  /** 来源自身的可信度。 */
  confidence: number;
}

/** 账本一行（记忆 §1.2）。 */
export interface MemoryEntry {
  key: string;
  layer: MemoryLayer;
  scope: MemoryScope;
  /** 作用域指向：如 `u-a:jl`、会话 id、人名。 */
  scopeRef: string;
  /** 规范表述——一句话，能被判真假。 */
  canonicalText: string;
  status: MemoryStatus;
  confidence: number;
  provenance: MemoryProvenance;
  /** 证据：用户原话 / 具体 seq / 任务号。 */
  evidence: string;
  /**
   * 证据内容的指纹集合（用于判定"同源"）。
   *
   * 〔为什么需要它与 evidence 并存〕`evidence` 是给人看的摘要；
   * 判定"这是不是同一批证据"需要机器可比的**内容身份集合**。
   * 用摘要比较会被措辞影响——同一份证据换个说法就成了"新的"。
   *
   * 〔为什么是数组而不是单个字符串〕集合语义，且可稳定比较。
   */
  evidenceKeys?: string[];
  /**
   * 独立复现次数（不含首次抽取）。
   *
   * 〔为什么不从 evidence 条目数推〕投递进来的接受若与原证据同源，
   * **不能算复现**。用条目数会把它算进去，于是 N=3 退化成
   * "三个同源附和"——那正是知识污染。
   */
  reproductionCount?: number;
  /** 被哪条取代（SUPERSEDED 时非空）。 */
  supersedesId: string | null;
  /** 到期时间；CANDIDATE 默认 +14 天。 */
  expiresAt: string | null;
  /** 重要性 1–5。 */
  importance: number;
  /** 遗忘曲线强度。被检索则增强。 */
  strength: number;
  /** 上次被检索的时间。 */
  lastRecalledAt: string | null;
}

/** 账本文件整体。 */
export interface MemoryLedger {
  version: number;
  entries: MemoryEntry[];
}

export const LEDGER_VERSION = 1;

/** CANDIDATE 的默认存活期（记忆 §1.2）。 */
const CANDIDATE_TTL_DAYS = 14;

/** 记忆错误闭集。 */
export class MemoryError extends Error {
  readonly code: MemoryErrorCode;
  constructor(code: MemoryErrorCode, message: string) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
  }
}

export type MemoryErrorCode =
  /** key 已被占用（要改就得走 supersede）。 */
  | 'KEY_EXISTS'
  /** key 或字段不合规。 */
  | 'INVALID_ENTRY'
  /** 不允许的操作（如把 CANDIDATE 直接当 ACTIVE 注入）。 */
  | 'FORBIDDEN';

// ── 路径 ────────────────────────────────────────────

export function ledgerPath(root: string, agentId: string): string {
  return join(agentPaths(root, agentId).memory, 'ledger.json');
}

function ledgerLock(root: string, agentId: string): string {
  return join(agentPaths(root, agentId).memory, '.ledger.lock');
}

// ── 读写 ────────────────────────────────────────────

function emptyLedger(): MemoryLedger {
  return { version: LEDGER_VERSION, entries: [] };
}

/**
 * 校验一行记录。
 *
 * 〔为什么校验而不是信任〕记忆会被模型生成，也会被跨 agent 传递。
 * 坏数据一旦进账本，`consolidationLevel` 和检索都会算错，
 * 而错误会随时间自我强化（记忆 §1.6.5）。
 */
function validateEntry(entry: MemoryEntry): void {
  if (typeof entry.key !== 'string' || entry.key.trim() === '') {
    throw new MemoryError('INVALID_ENTRY', 'key 不能为空');
  }
  // key 形状：`<layer>:<scope>:<slug>` 或至少三段以外也能用，
  // 但必须是 ASCII 便于 grep。允许中文后面的部分。
  if (!/^[a-z]+:/.test(entry.key)) {
    throw new MemoryError('INVALID_ENTRY', `key 必须以小写层名开头，收到 ${entry.key}`);
  }
  if (typeof entry.canonicalText !== 'string' || entry.canonicalText.trim() === '') {
    throw new MemoryError('INVALID_ENTRY', 'canonicalText 不能为空');
  }
  if (!(entry.confidence >= 0 && entry.confidence <= 1)) {
    throw new MemoryError('INVALID_ENTRY', `confidence 必须在 0..1，收到 ${entry.confidence}`);
  }
  if (!Number.isInteger(entry.importance) || entry.importance < 1 || entry.importance > 5) {
    throw new MemoryError('INVALID_ENTRY', `importance 必须是 1..5 的整数，收到 ${entry.importance}`);
  }
  if (!(entry.strength >= 0 && entry.strength <= 1)) {
    throw new MemoryError('INVALID_ENTRY', `strength 必须在 0..1，收到 ${entry.strength}`);
  }
  // ★ 硬规则 ②：CANDIDATE 的置信度不能高。
  // 高置信度只能来自确认或结果，不能被"生成时就写 0.9"绕过。
  if (entry.status === 'CANDIDATE' && entry.confidence > 0.5) {
    throw new MemoryError(
      'FORBIDDEN',
      `CANDIDATE 的 confidence 不能超过 0.5（收到 ${entry.confidence}）——` +
        '置信度只来自确认与结果，不能靠生成时直接写高',
    );
  }
}

export async function loadLedger(root: string, agentId: string): Promise<MemoryLedger> {
  const text = await readTextFile(ledgerPath(root, agentId));
  if (text === null || text.trim() === '') return emptyLedger();
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed === null || typeof parsed !== 'object') return emptyLedger();
    const obj = parsed as { version?: unknown; entries?: unknown };
    const entries = Array.isArray(obj.entries)
      ? obj.entries.filter((e): e is MemoryEntry => e !== null && typeof e === 'object')
      : [];
    return {
      version: typeof obj.version === 'number' ? obj.version : LEDGER_VERSION,
      entries,
    };
  } catch {
    // 账本坏了：返回空而不是崩。
    // 〔为什么〕记忆坏了不该让 agent 停摆——它只是退化成"没有经验"。
    return emptyLedger();
  }
}

async function saveLedger(root: string, agentId: string, ledger: MemoryLedger): Promise<void> {
  const dir = agentPaths(root, agentId).memory;
  await ensureDir(dir);
  await writeFileAtomic(ledgerPath(root, agentId), `${JSON.stringify(ledger, null, 2)}\n`);
}

/** 在账本锁内做一次读-改-写。 */
async function mutate(
  root: string,
  agentId: string,
  fn: (ledger: MemoryLedger) => void | Promise<void>,
): Promise<MemoryLedger> {
  const dir = agentPaths(root, agentId).memory;
  await ensureDir(dir);
  return withLock(ledgerLock(root, agentId), async () => {
    const ledger = await loadLedger(root, agentId);
    await fn(ledger);
    await saveLedger(root, agentId, ledger);
    return ledger;
  });
}

// ── 写入 ────────────────────────────────────────────

export interface AddMemoryInput {
  key: string;
  layer: MemoryLayer;
  scope: MemoryScope;
  scopeRef: string;
  canonicalText: string;
  provenance: MemoryProvenance;
  evidence: string;
  importance: number;
  /**
   * 初始状态。
   *
   * 〔为什么默认 CANDIDATE〕硬规则 ①：未经确认的记忆不能进提示。
   * 默认 ACTIVE 会让每一条新记忆立刻影响行为，等于自我强化。
   */
  status?: MemoryStatus;
  confidence?: number;
  expiresAt?: string | null;
  /**
   * 初始证据的内容指纹集合（同源判定用，§5.4）。
   *
   * 〔为什么必须能传入〕记忆诞生时就要记下"它基于哪几份证据"。
   * 否则后来有人拿着**同一批证据**来"确认"，系统会把它当成新观察。
   */
  evidenceKeys?: string[];
}

export async function addMemory(
  root: string,
  agentId: string,
  input: AddMemoryInput,
  now: number = Date.now(),
): Promise<MemoryEntry> {
  const status: MemoryStatus = input.status ?? 'CANDIDATE';
  const ttl =
    status === 'CANDIDATE'
      ? new Date(now + CANDIDATE_TTL_DAYS * 86_400_000).toISOString()
      : null;

  const entry: MemoryEntry = {
    key: input.key,
    layer: input.layer,
    scope: input.scope,
    scopeRef: input.scopeRef,
    canonicalText: input.canonicalText,
    status,
    // CANDIDATE 的初始置信度给一个低值：它就是"待验证"的意思
    confidence: input.confidence ?? (status === 'CANDIDATE' ? 0.3 : 0.8),
    provenance: input.provenance,
    evidence: input.evidence,
    // 〔为什么要在这里落 evidenceKeys〕同源判定（§5.4）比较的就是它。
    // 若不记录初始证据集合，第一次"投递"就会被误判成独立观察——
    // 那是把知识污染从后门放进来。
    ...(input.evidenceKeys === undefined ? {} : { evidenceKeys: [...input.evidenceKeys] }),
    reproductionCount: 0,
    supersedesId: null,
    expiresAt: input.expiresAt === undefined ? ttl : input.expiresAt,
    importance: input.importance,
    strength: 1,
    lastRecalledAt: null,
  };
  validateEntry(entry);

  await mutate(root, agentId, (ledger) => {
    if (ledger.entries.some((e) => e.key === entry.key)) {
      throw new MemoryError(
        'KEY_EXISTS',
        `记忆 key 已存在：${entry.key}（要替换请走 supersede）`,
      );
    }
    ledger.entries.push(entry);
  });

  return entry;
}

// ── 状态迁移 ────────────────────────────────────────

/**
 * 确认一条记忆（CANDIDATE → ACTIVE）。
 *
 * **这是提高置信度的唯一途径之一。**
 * 〔为什么需要显式的 confirm〕因为"出现次数多"不等于对（硬规则 ②）。
 * 确认必须来自人，或来自可验证的结果。
 */
export async function confirmMemory(
  root: string,
  agentId: string,
  key: string,
  options: { by: string; confidence?: number; now?: number; evidenceKeys?: string[] } = {
    by: 'human',
  },
): Promise<MemoryEntry> {
  const now = options.now ?? Date.now();
  const by = options.by ?? 'human';
  // 〔为什么用前缀判断而不是枚举〕by 是自由字符串（人可以是任意 id），
  // 而 agent 的 id 在不同部署里形态不同。约定 "agent:<id>" 前缀最简且可读。
  // 依据：docs/memory-share-design.md §5.3。
  const isAgent = by.startsWith('agent:');

  let updated: MemoryEntry | undefined;

  await mutate(root, agentId, (ledger) => {
    const entry = ledger.entries.find((e) => e.key === key);
    if (entry === undefined) {
      throw new MemoryError('INVALID_ENTRY', `找不到记忆：${key}`);
    }
    if (entry.status !== 'CANDIDATE') {
      throw new MemoryError(
        'FORBIDDEN',
        `只有 CANDIDATE 能被确认，${key} 当前是 ${entry.status}`,
      );
    }

    if (isAgent) {
      // ★ agent 的同意：只计复现，不给 ACTIVE。
      //
      // 依据（docs/memory-share-design.md §5.3）：
      //   · 记忆 §1.6.5 路径①的名字就是「人类确认」；
      //   · §1.6.5「confidence 只来自确认与结果」——agent 的同意
      //     既不是人的确认，也不是"结果"，它是**另一个样本**；
      //   · 协作 §18.2「知识污染」：A 猜的 → B 信了 → C 引用 → 变成事实。
      const incoming = options.evidenceKeys ?? [];
      const existing = new Set(entry.evidenceKeys ?? []);
      const fresh = incoming.filter((k) => !existing.has(k));

      if (fresh.length === 0) {
        // 同源附和：证据没有任何新东西 —— 不计复现。
        // 〔为什么要留痕〕说明"它看过并同意"是有信息量的；
        // 但"看同一批证据"不等于"独立观察到"。§5.4。
        entry.evidence = appendEvidence(
          entry.evidence,
          `${by} 同源附和（证据与已有重复，不计复现）`,
        );
        entry.provenance = { ...entry.provenance, at: new Date(now).toISOString() };
        updated = entry;
        return;
      }

      entry.evidenceKeys = [...existing, ...fresh];
      entry.reproductionCount = (entry.reproductionCount ?? 0) + 1;
      entry.evidence = appendEvidence(
        entry.evidence,
        `${by} 独立复现 #${entry.reproductionCount}（新增证据 ${fresh.length} 条）`,
      );
      // confidence 不动 —— 依据 §1.6.5「只来自确认与结果」
      entry.provenance = { ...entry.provenance, at: new Date(now).toISOString() };

      if (entry.reproductionCount >= REPRODUCTION_THRESHOLD) {
        entry.status = 'ACTIVE';
        // 复现出来的置信度低于人类确认——它是统计证据，不是断言
        entry.confidence = Math.max(entry.confidence, 0.7);
        entry.expiresAt = null;
      }
      updated = entry;
      return;
    }

    // ── 人确认：直接 ACTIVE（记忆 §1.6.5 路径①）────────
    entry.status = 'ACTIVE';
    entry.confidence = options.confidence ?? 0.8;
    entry.expiresAt = null;
    entry.provenance = {
      ...entry.provenance,
      via: 'USER_CONFIRMED',
      at: new Date(now).toISOString(),
      confidence: entry.confidence,
    };
    updated = entry;
  });

  if (updated === undefined) throw new MemoryError('INVALID_ENTRY', `找不到记忆：${key}`);
  return updated;
}

/** 追加一条证据，用固定分隔符（与既有格式一致）。 */
function appendEvidence(existing: string, addition: string): string {
  if (existing.trim() === '') return addition;
  return `${existing} | ${addition}`;
}

// ── 晋升路径（解决"候选永不进提示"的死锁）────────────

/**
 * ★ 文档在这里指出过一个真实的死锁，本文件必须避开它。
 *
 * 记忆 §1.6.5：
 *   「规则 A：CANDIDATE 永不进提示；规则 B：成功使用后晋升为 ACTIVE。
 *    如果 CANDIDATE 永不进提示，它就永远没有机会被"使用"，于是永远不能晋升。
 *    **这是一个逻辑死锁。**」
 *
 * 文档给的解法：**验证不必通过日常使用**。三条独立路径：
 *
 *   ① 人类确认        —— 人看独立的待审列表（不是对话上下文）→ confirmMemory
 *   ② 独立复现 N=3    —— 睡眠时在**新的** episode 上再观察到一致结论 → 本函数
 *   ③ 受控试验        —— 显式用于一次隔离可回滚的验证任务，带"待验证"标记
 *
 * 〔本函数实现的是路径②〕因为路径①已经由 confirmMemory 覆盖，
 * 路径③需要一套受控试验的基础设施（沙箱、回滚、验收），属于更后面的阶段。
 *
 * 〔为什么 N=3 而不是 N=2〕文档写的就是 N=3。两次可能是巧合，
 * 三次一致才有统计意义——这与"confidence 只来自确认与结果"是同一种谨慎。
 */
export const REPRODUCTION_THRESHOLD = 3;

/**
 * 记录一次独立复现：在**新的** episode 上观察到一致结论。
 *
 * 〔"新的"是关键〕同一条消息不能算两次复现——
 * 那会让"复现"退化成"我自己又看了一遍自己的证据"。
 * 所以调用方必须传入新的 evidence，且函数会拒绝重复的证据。
 *
 * 达到阈值 → 自动晋升 ACTIVE（这条路径**不需要**进提示）。
 */
export async function recordReproduction(
  root: string,
  agentId: string,
  key: string,
  evidence: string,
  now: number = Date.now(),
): Promise<{ entry: MemoryEntry; promoted: boolean } | null> {
  let result: { entry: MemoryEntry; promoted: boolean } | null = null;

  await mutate(root, agentId, (ledger) => {
    const entry = ledger.entries.find((e) => e.key === key);
    if (entry === undefined) return;
    if (entry.status !== 'CANDIDATE') return;

    // 复现证据追加到 evidence（用分隔符隔开，便于人读）
    const seen = entry.evidence.split(' | ');
    if (seen.includes(evidence)) {
      // 同一条证据不能算两次——否则"复现"变成"重读自己"
      result = { entry, promoted: false };
      return;
    }
    entry.evidence = [...seen, evidence].join(' | ');
    const count = entry.evidence.split(' | ').length;
    // 首条证据是抽取时的原始证据，复现次数 = 证据数 - 1
    const reproductions = count - 1;

    if (reproductions >= REPRODUCTION_THRESHOLD) {
      entry.status = 'ACTIVE';
      // 复现出来的置信度低于人类确认——它是统计证据，不是断言
      entry.confidence = Math.max(entry.confidence, 0.7);
      entry.expiresAt = null;
      entry.provenance = {
        ...entry.provenance,
        at: new Date(now).toISOString(),
        confidence: entry.confidence,
      };
      result = { entry, promoted: true };
    } else {
      result = { entry, promoted: false };
    }
  });

  return result;
}

/**
 * 用新证据取代旧记忆（旧 → SUPERSEDED，新 → 指定状态）。
 *
 * 〔为什么要保留旧的〕文档 §13.3 / 记忆 §1.6.5：
 * 只有原始证据能推翻原始证据。删掉旧的会让"为什么以前这么认为"变成不可追溯。
 */
export async function supersedeMemory(
  root: string,
  agentId: string,
  oldKey: string,
  replacement: AddMemoryInput,
  now: number = Date.now(),
): Promise<{ superseded: MemoryEntry; replacement: MemoryEntry }> {
  const entry: MemoryEntry = {
    key: replacement.key,
    layer: replacement.layer,
    scope: replacement.scope,
    scopeRef: replacement.scopeRef,
    canonicalText: replacement.canonicalText,
    status: replacement.status ?? 'CANDIDATE',
    confidence: replacement.confidence ?? 0.3,
    provenance: replacement.provenance,
    evidence: replacement.evidence,
    supersedesId: oldKey,
    expiresAt:
      replacement.expiresAt === undefined
        ? new Date(now + CANDIDATE_TTL_DAYS * 86_400_000).toISOString()
        : replacement.expiresAt,
    importance: replacement.importance,
    strength: 1,
    lastRecalledAt: null,
  };
  validateEntry(entry);

  let superseded: MemoryEntry | undefined;
  await mutate(root, agentId, (ledger) => {
    const old = ledger.entries.find((e) => e.key === oldKey);
    if (old === undefined) throw new MemoryError('INVALID_ENTRY', `找不到记忆：${oldKey}`);
    if (ledger.entries.some((e) => e.key === entry.key)) {
      throw new MemoryError('KEY_EXISTS', `替代项的 key 已存在：${entry.key}`);
    }
    old.status = 'SUPERSEDED';
    ledger.entries.push(entry);
    superseded = old;
  });

  if (superseded === undefined) throw new MemoryError('INVALID_ENTRY', `找不到记忆：${oldKey}`);
  return { superseded, replacement: entry };
}

/**
 * 人拒绝一条候选：CANDIDATE → EXPIRED。
 *
 * 〔为什么不直接删掉〕因为"这条被否决"本身是信息：
 *   · 审计链要能回答"为什么我记得/不记得这件事"
 *   · 同一件事再次被抽出来时，能看出它反复被否（说明抽取规则有问题）
 *
 * 〔为什么用 EXPIRED 而不是新增 REJECTED 状态〕
 * 文档的 status 闭集只有 CANDIDATE | ACTIVE | SUPERSEDED | ARCHIVED | EXPIRED
 * （记忆 §1.2）。擅自加状态会让所有状态判断的地方都要跟着改。
 * "被人否决"的语义放进 evidence —— 它是一条事实，不是一个状态机分支。
 */
export async function rejectMemory(
  root: string,
  agentId: string,
  key: string,
  options: { reason?: string; now?: number } = {},
): Promise<MemoryEntry> {
  const now = options.now ?? Date.now();
  let updated: MemoryEntry | undefined;

  await mutate(root, agentId, (ledger) => {
    const entry = ledger.entries.find((e) => e.key === key);
    if (entry === undefined) {
      throw new MemoryError('INVALID_ENTRY', `找不到记忆：${key}`);
    }
    if (entry.status !== 'CANDIDATE') {
      throw new MemoryError(
        'FORBIDDEN',
        `只有 CANDIDATE 能被否决，${key} 当前是 ${entry.status}`,
      );
    }
    entry.status = 'EXPIRED';
    // 强度归零：它不再有任何影响
    entry.strength = 0;
    // 否决理由追加到证据里，保留原文与原因
    const note = options.reason === undefined || options.reason === ''
      ? '（人未给理由）'
      : options.reason;
    entry.evidence = `${entry.evidence} | 人否决：${note}`;
    entry.provenance = {
      ...entry.provenance,
      at: new Date(now).toISOString(),
    };
    updated = entry;
  });

  if (updated === undefined) throw new MemoryError('INVALID_ENTRY', `找不到记忆：${key}`);
  return updated;
}

/**
 * 记录一次"记忆被用上了"。
 *
 * ★ **只在 outcome = helpful 时增强强度。**
 *
 * 〔文档明确纠正过这一点〕记忆 §1.6.5 末：
 *   「〔强度只在 helpful 时增强〕上一版写"被检索则强度 +0.2"——这是错的：
 *    **检索了但没用上也在强化**。正确做法是只在 `memory_use.outcome = helpful` 时增强。」
 *
 * 〔为什么这个区别重要〕如果"被读进上下文"就算强化，那么一条**每次都被读、
 * 每次都被忽略**的错误记忆会越来越强，永远不会衰减——那正是"记忆自我增殖"
 * 的另一种形式，只是通过了检索这条路径。
 *
 * 所以这里分两件事：
 *   · `lastRecalledAt` —— 它被读过（只用于观察，不影响强度）
 *   · `strength` —— 它被证明有用（只由 helpful 触发）
 */
export async function recordMemoryUse(
  root: string,
  agentId: string,
  key: string,
  outcome: 'helpful' | 'neutral' | 'harmful',
  now: number = Date.now(),
): Promise<MemoryEntry | null> {
  let updated: MemoryEntry | null = null;
  await mutate(root, agentId, (ledger) => {
    const entry = ledger.entries.find((e) => e.key === key);
    if (entry === undefined) return;
    entry.lastRecalledAt = new Date(now).toISOString();
    if (outcome === 'helpful') {
      entry.strength = Math.min(1, entry.strength + 0.2);
    } else if (outcome === 'harmful') {
      // 用错了要降权——否则错误记忆只要"被用一次"就能硬起来
      entry.strength = Math.max(0, entry.strength - 0.3);
    }
    // neutral：只记检索时间，不动强度
    updated = entry;
  });
  return updated;
}

/**
 * 记录一次"只是被读过"（没有判定有用与否）。
 *
 * **不动 strength**——只更新 `lastRecalledAt`，供观察与老化判断。
 */
export async function markRecalled(
  root: string,
  agentId: string,
  key: string,
  now: number = Date.now(),
): Promise<void> {
  await mutate(root, agentId, (ledger) => {
    const entry = ledger.entries.find((e) => e.key === key);
    if (entry === undefined) return;
    entry.lastRecalledAt = new Date(now).toISOString();
  });
}

/**
 * 到期处理：`expiresAt` 已过 → `EXPIRED`（硬规则 ③）。
 *
 * 幂等：重复调用不会把已 EXPIRED 的再改一遍。
 */
export async function expireDue(
  root: string,
  agentId: string,
  now: number = Date.now(),
): Promise<string[]> {
  const expired: string[] = [];
  await mutate(root, agentId, (ledger) => {
    for (const entry of ledger.entries) {
      if (entry.status !== 'CANDIDATE') continue;
      if (entry.expiresAt === null) continue;
      if (Date.parse(entry.expiresAt) > now) continue;
      entry.status = 'EXPIRED';
      expired.push(entry.key);
    }
  });
  return expired;
}

// ── 读取（进提示的唯一入口）─────────────────────────

/**
 * 取"能进提示"的记忆。
 *
 * ★ **这是硬规则 ① 的唯一闸门**：只返回 `ACTIVE`。
 *
 * 〔为什么集中在一个函数里〕如果各处自己 `filter(status === 'ACTIVE')`，
 * 迟早有人漏写一次，让 CANDIDATE 混进上下文。集中在一处，测试也只需盯一处。
 *
 * 〔排序〕importance 降序 → strength 降序 → 最近检索优先。
 * 因为提示预算有限，先给最该看的。
 */
export async function loadForPrompt(
  root: string,
  agentId: string,
  options: { limit?: number } = {},
): Promise<MemoryEntry[]> {
  const ledger = await loadLedger(root, agentId);
  const active = ledger.entries.filter((e) => e.status === 'ACTIVE');
  active.sort((a, b) => {
    if (b.importance !== a.importance) return b.importance - a.importance;
    if (b.strength !== a.strength) return b.strength - a.strength;
    const at = a.lastRecalledAt === null ? 0 : Date.parse(a.lastRecalledAt);
    const bt = b.lastRecalledAt === null ? 0 : Date.parse(b.lastRecalledAt);
    return bt - at;
  });
  return options.limit === undefined ? active : active.slice(0, options.limit);
}

// ── 资历（记忆 §1.5）────────────────────────────────

export interface ConsolidationLevel {
  level: number;
  band: '新人' | '普通' | '老员工';
  semanticCount: number;
  proceduralCount: number;
  relationCount: number;
  activeDays: number;
}

/**
 * 资历是**算出来的**，不存储（主设计 §9.8.1）。
 *
 * 〔为什么只数 ACTIVE〕CANDIDATE / EXPIRED / SUPERSEDED 不代表当前能力。
 * 把 CANDIDATE 算进去会让"刚生成的猜测"立刻抬高资历——
 * 那正是硬规则 ① 要防的自我强化。
 */
export function computeConsolidationLevel(
  ledger: MemoryLedger,
  options: { activeDays: number },
): ConsolidationLevel {
  const countActive = (layer: MemoryLayer): number =>
    ledger.entries.filter((e) => e.status === 'ACTIVE' && e.layer === layer).length;

  const semanticCount = countActive('SEMANTIC');
  const proceduralCount = countActive('PROCEDURAL');
  const relationCount = countActive('RELATION');
  const activeDays = Math.max(0, options.activeDays);

  const level =
    0.4 * Math.min(1, semanticCount / 200) +
    0.3 * Math.min(1, proceduralCount / 50) +
    0.2 * Math.min(1, relationCount / 30) +
    0.1 * Math.min(1, activeDays / 60);

  const clamped = Math.min(1, Math.max(0, level));
  const band: ConsolidationLevel['band'] =
    clamped < 0.15 ? '新人' : clamped > 0.6 ? '老员工' : '普通';

  return { level: clamped, band, semanticCount, proceduralCount, relationCount, activeDays };
}

// ── 对外视图（供界面与 API）────────────────────────

/**
 * 一条记忆的展示视图。
 *
 * 〔为什么要单独一个形状而不是直接返回账本条目〕因为界面要显示的东西
 * 与账本要存的东西不同：
 *   · 界面要"状态的中文说法""证据是否还能核对"
 *   · 账本要机器可读的原始字段
 * 混在一起会让界面层开始"解释"状态值，那是重复的业务逻辑。
 *
 * 〔为什么带 evidenceState〕文档 §1.6.4：证据有 LIVE / EXCERPT_ONLY / BROKEN
 * 三态，而 BROKEN 应该是零——把它暴露出来，人才能发现删除闸门出了 bug。
 */
export interface MemoryView {
  key: string;
  /** 三分法归类：偏好 / 知识 / 自我认知。 */
  category: 'preference' | 'rule' | 'self';
  layer: MemoryLayer;
  scope: MemoryScope;
  scopeRef: string;
  text: string;
  status: MemoryStatus;
  /** 状态的中文说法（界面直接用，不再自己 if/else）。 */
  statusLabel: string;
  confidence: number;
  importance: number;
  strength: number;
  evidence: string;
  /** 证据现在还能不能核对。 */
  evidenceState: 'LIVE' | 'EXCERPT_ONLY' | 'BROKEN';
  /** 能进提示吗（= ACTIVE）。界面据此显示"是否影响行为"。 */
  inPrompt: boolean;
  createdAt: string;
  expiresAt: string | null;
  supersedesId: string | null;
  /** 审计：这条是哪来的。 */
  provenance: MemoryProvenance;
}

const STATUS_LABEL: Record<MemoryStatus, string> = {
  CANDIDATE: '待确认',
  ACTIVE: '已生效',
  SUPERSEDED: '已被取代',
  ARCHIVED: '已归档',
  EXPIRED: '已过期',
};

/** 从 layer + scope 推三分法归类（与目录约定一致）。 */
export function categoryOf(entry: MemoryEntry): MemoryView['category'] {
  if (entry.scope === 'SELF') return 'self';
  if (entry.layer === 'RELATION' || entry.scope === 'PERSON' || entry.scope === 'PROJECT_USER') {
    return 'preference';
  }
  return 'rule';
}

/**
 * 把账本条目转成展示视图。
 *
 * 〔evidenceState 为什么默认 LIVE〕这里没有消息原文可查（那是会话层的知识）。
 * 保守地标 LIVE，由调用方按需覆盖——**宁可显示"可核对"也不要误报"原文已清理"**，
 * 后者会让人以为记忆不可信。
 */
export function toMemoryView(entry: MemoryEntry): MemoryView {
  return {
    key: entry.key,
    category: categoryOf(entry),
    layer: entry.layer,
    scope: entry.scope,
    scopeRef: entry.scopeRef,
    text: entry.canonicalText,
    status: entry.status,
    statusLabel: STATUS_LABEL[entry.status],
    confidence: entry.confidence,
    importance: entry.importance,
    strength: entry.strength,
    evidence: entry.evidence,
    evidenceState: entry.evidence.trim() === '' ? 'BROKEN' : 'LIVE',
    inPrompt: entry.status === 'ACTIVE',
    createdAt: entry.provenance.at,
    expiresAt: entry.expiresAt,
    supersedesId: entry.supersedesId,
    provenance: entry.provenance,
  };
}

/** 记忆总览：给人看"这个 agent 学到了什么"。 */
export interface MemoryOverview {
  agentId: string;
  /** 按三分法分组。 */
  groups: Array<{ category: MemoryView['category']; label: string; items: MemoryView[] }>;
  counts: {
    total: number;
    active: number;
    candidate: number;
    archived: number;
    expired: number;
    superseded: number;
  };
  /** 资历（记忆 §1.5）。 */
  level: { level: number; band: string };
  /** 有没有异常证据（BROKEN 应该为零）。 */
  brokenEvidence: number;
}

const CATEGORY_LABEL: Record<MemoryView['category'], string> = {
  preference: '关于人的偏好',
  rule: '关于项目的事实',
  self: '关于我的认知',
};

/**
 * 生成记忆总览。
 *
 * 〔为什么先分组再排序〕因为人看记忆时的第一个问题是"它知道什么类型的"，
 * 第二个才是"具体哪条"。按三分法分组直接回答第一个问题。
 */
export function memoryOverview(
  agentId: string,
  ledger: MemoryLedger,
  level: { level: number; band: string },
): MemoryOverview {
  const views = ledger.entries.map(toMemoryView);
  const groups = (['preference', 'rule', 'self'] as const).map((category) => ({
    category,
    label: CATEGORY_LABEL[category],
    items: views
      .filter((v) => v.category === category)
      // 已生效的排前面：它们是真正影响行为的那部分
      .sort((a, b) => {
        if (a.inPrompt !== b.inPrompt) return a.inPrompt ? -1 : 1;
        if (b.importance !== a.importance) return b.importance - a.importance;
        return b.strength - a.strength;
      }),
  }));

  return {
    agentId,
    groups,
    counts: {
      total: views.length,
      active: views.filter((v) => v.status === 'ACTIVE').length,
      candidate: views.filter((v) => v.status === 'CANDIDATE').length,
      archived: views.filter((v) => v.status === 'ARCHIVED').length,
      expired: views.filter((v) => v.status === 'EXPIRED').length,
      superseded: views.filter((v) => v.status === 'SUPERSEDED').length,
    },
    level,
    brokenEvidence: views.filter((v) => v.evidenceState === 'BROKEN').length,
  };
}
