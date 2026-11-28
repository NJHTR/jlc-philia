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
  options: { by: string; confidence?: number; now?: number } = { by: 'human' },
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
        `只有 CANDIDATE 能被确认，${key} 当前是 ${entry.status}`,
      );
    }
    entry.status = 'ACTIVE';
    entry.confidence = options.confidence ?? 0.8;
    entry.expiresAt = null;
    entry.provenance = {
      ...entry.provenance,
      via: options.by === 'human' ? 'USER_CONFIRMED' : entry.provenance.via,
      at: new Date(now).toISOString(),
      confidence: entry.confidence,
    };
    updated = entry;
  });

  if (updated === undefined) throw new MemoryError('INVALID_ENTRY', `找不到记忆：${key}`);
  return updated;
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
 * 把一个记忆标记为"被检索过"——按 SHY 曲线增强强度。
 *
 * 〔为什么检索就增强〕记忆 §1.6.6：`每次被检索: strength += 0.2（上限 1.0）`。
 * 反复被用到的东西活下来，没人提的自然衰减。
 */
export async function touchMemory(
  root: string,
  agentId: string,
  key: string,
  now: number = Date.now(),
): Promise<MemoryEntry | null> {
  let updated: MemoryEntry | null = null;
  await mutate(root, agentId, (ledger) => {
    const entry = ledger.entries.find((e) => e.key === key);
    if (entry === undefined) return;
    entry.strength = Math.min(1, entry.strength + 0.2);
    entry.lastRecalledAt = new Date(now).toISOString();
    updated = entry;
  });
  return updated;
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
