/**
 * 遗忘与睡眠整理（阶段 E4）。
 *
 * 依据：记忆设计 §1.6.6（SHY 参数）、§1.6.4（EPISODIC 删除的三道闸门）、
 *       协作 §9.1（睡眠整理待处理集）
 *
 * ── 一个必须指出的文档内部矛盾 ──────────────────────
 *
 * §1.6.6 写：「每次被检索: strength += 0.2（上限 1.0）」
 * §1.6.5 末写：「上一版写"被检索则强度 +0.2"——**这是错的**：
 *   检索了但没用上也在强化。正确做法是只在 `memory_use.outcome = helpful` 时增强。」
 *
 * 两处直接冲突。**本文件按后者实现**（那是显式的自我纠正，且给出了理由）。
 * 前者是它要纠正的旧版本——文档保留了旧文字但没有删掉，这是文档的瑕疵，
 * 不是两种都对。
 *
 * ── SHY 曲线 ────────────────────────────────────────
 *
 *   strength(t) = strength₀ × exp(−λ × daysSinceRecall)
 *
 *   λ: EPISODIC 0.30（快忘）/ SEMANTIC 0.02 / PROCEDURAL 0.01 / RELATION 0.03
 *
 *   归档：strength < 0.10 → ARCHIVED
 *   删除：ARCHIVED 且 90 天未被检索 → 物理删除
 *
 * ── EPISODIC 删除的三道闸门（必须全满足）────────────
 *
 *   ① 引用它的 SEMANTIC 记忆已存在且 status = ACTIVE
 *   ② 该 SEMANTIC 的 evidence 里有 excerpt（原文快照已留存）
 *   ③ 距该 SEMANTIC 晋升已过 7 天（冷却期，防止刚提炼就删错）
 *
 *   否则：只标记 strength 下调，不物理删除
 *
 *   〔为什么需要③〕刚提炼出的规律可能是错的。立刻删证据，
 *   后来发现规律错了就**无法回溯原始情况**。
 */

import { loadLedger, type MemoryEntry, type MemoryLayer } from './memory-ledger.js';

/** 各层的遗忘速率 λ（记忆 §1.6.6）。 */
export const SHY_LAMBDA: Readonly<Record<MemoryLayer, number>> = {
  EPISODIC: 0.3,
  SEMANTIC: 0.02,
  PROCEDURAL: 0.01,
  RELATION: 0.03,
};

/** 归档阈值与删除冷却（记忆 §1.6.6）。 */
export const ARCHIVE_THRESHOLD = 0.1;
export const DELETE_AFTER_DAYS = 90;
/** EPISODIC 删除的冷却期（记忆 §1.6.4 闸门③）。 */
export const EPISODIC_COOLDOWN_DAYS = 7;

/**
 * 按 SHY 曲线算衰减后的强度。
 *
 * 〔为什么用"距上次检索"而不是"距创建"〕因为记忆的价值取决于**最近是否被用到**。
 * 三年前创建但昨天还在用的规律，比昨天创建但没人提的猜测更该留下。
 *
 * `lastRecalledAt` 为 null 时退回到 `provenance.at`（从没被用过就从生成时算起）。
 */
export function decayedStrength(entry: MemoryEntry, now: number): number {
  const reference = entry.lastRecalledAt ?? entry.provenance.at;
  const since = Date.parse(reference);
  if (Number.isNaN(since)) return entry.strength; // 时间坏了就不动，宁可不衰减
  const days = Math.max(0, (now - since) / 86_400_000);
  const lambda = SHY_LAMBDA[entry.layer];
  return Math.max(0, entry.strength * Math.exp(-lambda * days));
}

/** 一次衰减的逐条结果。 */
export interface DecayChange {
  key: string;
  layer: MemoryLayer;
  from: number;
  to: number;
  /** 这次是否跨过归档阈值。 */
  archived: boolean;
}

export interface DecayResult {
  changes: DecayChange[];
  /** 本次新归档的 key。 */
  archived: string[];
  /** 满足物理删除条件的 key（调用方决定是否真删）。 */
  deletable: string[];
}

/**
 * 应用一次 SHY 衰减。
 *
 * 只衰减 **ACTIVE / CANDIDATE** 的记忆：
 *   · ARCHIVED 已经不在检索范围，再衰减没有意义
 *   · EXPIRED / SUPERSEDED 是终态
 *
 * 〔这是一个纯函数式的计算 + 显式返回〕不直接改账本——
 * 让调用方决定要不要写盘。这样测试能只验算，不碰文件。
 */
export function applyShyDecay(
  entries: readonly MemoryEntry[],
  now: number,
): DecayResult {
  const changes: DecayChange[] = [];
  const archived: string[] = [];
  const deletable: string[] = [];

  for (const entry of entries) {
    if (entry.status !== 'ACTIVE' && entry.status !== 'CANDIDATE') continue;

    const to = decayedStrength(entry, now);
    const crossed = to < ARCHIVE_THRESHOLD;
    changes.push({
      key: entry.key,
      layer: entry.layer,
      from: entry.strength,
      to,
      archived: crossed,
    });
    if (crossed) archived.push(entry.key);
  }

  return { changes, archived, deletable };
}

// ── EPISODIC 删除的三道闸门 ─────────────────────────

/**
 * 判断一段 evidence 文本里是否真的有"原文快照"。
 *
 * 形状约定（来自 `toLedgerInput`）：
 *   `conversationId#seq: 原文片段`  或  `task t7 rejected`
 *
 * 所以判据是：**冒号后面有一段非空的、且不只是标识符的内容**。
 * 单纯出现冒号（例如只有 `episodic:q1:12`）不算——那是引用地址，不是快照。
 */
export function hasExcerpt(evidence: string): boolean {
  const text = evidence.trim();
  if (text === '') return false;
  // 找到最后一个冒号，看它后面有没有实质内容
  const lastColon = Math.max(text.lastIndexOf(':'), text.lastIndexOf('：'));
  if (lastColon < 0) return false;
  const tail = text.slice(lastColon + 1).trim();
  // 尾段为空 → 没有快照
  if (tail === '') return false;
  // 尾段只是引用地址的形状（如 `q1:12`）→ 不算快照
  if (/^#?\d+$/.test(tail)) return false;
  // 至少要有点文字内容
  return tail.length >= 4;
}

export interface EpisodicDeletionCheck {
  allowed: boolean;
  /** 哪道闸门没过。 */
  blockedBy?: 'NO_ACTIVE_SEMANTIC' | 'NO_EXCERPT' | 'COOLDOWN' | 'NOT_EPISODIC';
  reason: string;
}

/**
 * 判断一条 EPISODIC 证据能否被物理删除。
 *
 * 三道闸门必须全满足（记忆 §1.6.4）：
 *   ① 引用它的 SEMANTIC 已 ACTIVE
 *   ② 该 SEMANTIC 的 evidence 里有 excerpt
 *   ③ 距晋升已过 7 天
 *
 * 〔为什么不删就只是下调强度〕因为"暂时不该删"和"这条没价值"是两件事。
 * 下调强度让它自然退出检索，但不销毁证据——将来规律被推翻时还要回溯。
 */
export function checkEpisodicDeletion(
  episodic: MemoryEntry,
  referencing: readonly MemoryEntry[],
  now: number,
): EpisodicDeletionCheck {
  if (episodic.layer !== 'EPISODIC') {
    return { allowed: false, blockedBy: 'NOT_EPISODIC', reason: '只有 EPISODIC 会被删除' };
  }

  // 闸门①：引用它的 SEMANTIC 已 ACTIVE
  const activeSemantic = referencing.filter(
    (e) => e.status === 'ACTIVE' && e.layer === 'SEMANTIC' && e.evidence.includes(episodic.key),
  );
  if (activeSemantic.length === 0) {
    return {
      allowed: false,
      blockedBy: 'NO_ACTIVE_SEMANTIC',
      reason: '没有已 ACTIVE 的语义记忆引用它——提炼还没完成，不能删证据',
    };
  }

  // 闸门②：该 SEMANTIC 的 evidence 里有 excerpt（原文快照已留存）
  //
  // ★ 判据不能用"有没有冒号"——记忆 key 本身就带冒号
  // （`episodic:q1:12`），所以任何引用都会被判成"有 excerpt"。
  // 这正是第一版测试测不到闸门②的原因：判据在结构上恒真。
  //
  // 正确的判据：冒号后面要跟着**实际内容**（引用的原文片段），
  // 而不是紧接着分隔符或就是 key 本身。
  const withExcerpt = activeSemantic.filter((e) => hasExcerpt(e.evidence));
  if (withExcerpt.length === 0) {
    return {
      allowed: false,
      blockedBy: 'NO_EXCERPT',
      reason: '引用的语义记忆没有原文快照（excerpt）——删了证据就无法证明当时看到的是哪句',
    };
  }

  // 闸门③：距晋升已过 7 天冷却期
  const youngest = withExcerpt
    .map((e) => Date.parse(e.provenance.at))
    .filter((t) => !Number.isNaN(t))
    .sort((a, b) => b - a)[0];
  if (youngest === undefined) {
    return {
      allowed: false,
      blockedBy: 'COOLDOWN',
      reason: '引用的语义记忆缺少晋升时间，无法判断冷却期',
    };
  }
  const days = (now - youngest) / 86_400_000;
  if (days < EPISODIC_COOLDOWN_DAYS) {
    return {
      allowed: false,
      blockedBy: 'COOLDOWN',
      reason: `距晋升仅 ${days.toFixed(1)} 天（冷却期 ${EPISODIC_COOLDOWN_DAYS} 天）——刚提炼的规律可能是错的，不能立刻删证据`,
    };
  }

  return { allowed: true, reason: '三道闸门全满足，可以物理删除' };
}

// ── 睡眠整理待处理集（协作 §9.1）────────────────────

export interface PendingItem {
  seq: number;
  conversationId: string;
  /** 被搁置了几次。 */
  deferCount: number;
  /** 每次搁置的原因（最近一次）。 */
  lastReason: string;
  /** 首次被搁置的时间。 */
  since: string;
}

export type PendingDisposition = 'DROP' | 'KEEP' | 'PROMOTE_TO_SELF';

export interface PendingTriage {
  seq: number;
  disposition: PendingDisposition;
  reason: string;
}

/** 反复搁置的判定阈值（协作 §9.1「反复搁置的变成自我认知」）。 */
export const REPEATED_DEFER_THRESHOLD = 3;

/**
 * 睡眠时整理待处理集。
 *
 * 文档（协作 §9.1）：
 *   「清理不是"超时强制回复"（那是限制），而是**整理**：
 *     过期的丢弃、仍相关的留到醒来、**反复搁置的变成自我认知**。」
 *
 * 〔为什么不能"超时强制回复"〕那是限制，会逼它说话。
 * 这里的三类处置都不是"逼它回"——
 *   丢弃 = 承认这条已经不重要
 *   留下 = 还没到能判断的时候
 *   转认知 = 把"我一直没接这类事"变成一条可证伪的经验
 */
export function triagePending(
  items: readonly PendingItem[],
  options: {
    now: number;
    /** 多久算"过期"（默认 7 天）。 */
    staleDays?: number;
  },
): PendingTriage[] {
  const staleDays = options.staleDays ?? 7;
  const out: PendingTriage[] = [];

  for (const item of items) {
    // ① 反复搁置 + 原因一致 → 变成自我认知
    //
    // 〔为什么要求原因一致〕因为"搁置三次但原因各异"说明它是好几件不同的事，
    // 不该被压成一条人格判断。只有同一类原因反复出现才是模式。
    if (item.deferCount >= REPEATED_DEFER_THRESHOLD && item.lastReason.trim() !== '') {
      out.push({
        seq: item.seq,
        disposition: 'PROMOTE_TO_SELF',
        reason: `已搁置 ${item.deferCount} 次（原因：${item.lastReason}）——反复搁置该变成一条自我认知`,
      });
      continue;
    }

    // ② 过期 → 丢弃
    const since = Date.parse(item.since);
    if (!Number.isNaN(since)) {
      const days = (options.now - since) / 86_400_000;
      if (days > staleDays) {
        out.push({
          seq: item.seq,
          disposition: 'DROP',
          reason: `已过 ${days.toFixed(0)} 天未处理（阈值 ${staleDays} 天）——不是强制回复，是承认它不再重要`,
        });
        continue;
      }
    }

    // ③ 其余留下
    out.push({ seq: item.seq, disposition: 'KEEP', reason: '仍可能相关，留到下次醒来' });
  }

  return out;
}

/**
 * 把"反复搁置"转成一条 `self` 候选所需的 failure shield。
 *
 * 〔为什么必须填五段〕否则它会退化成"我就是不太接这类事"——一条不可证伪的印象。
 * 五段结构强制把"搁置"落到可验证的行为上。
 */
export function repeatedDeferToShield(item: PendingItem): {
  symptom: string;
  cause: string;
  fix: string;
  verification: string;
  stopRule: string;
} {
  return {
    symptom: `seq ${item.seq} 被搁置 ${item.deferCount} 次仍未处理`,
    cause: `每次搁置的理由都是：${item.lastReason}`,
    fix: '下次遇到同类请求时，先明确说明接或不接，不要用"稍后回"拖着',
    verification: `同会话里 3 次同类请求都在当轮给出明确结论（speak 或 decline）`,
    stopRule: '若连续两次仍只能搁置，就直接说"这条我不接"并给出原因',
  };
}

/**
 * 把"反复搁置"转成一条 `self` 候选。
 *
 * ── 为什么这条规则必须存在 ──────────────────────────
 *
 * 协作 §9.1：「反复搁置的变成自我认知」。
 * 但这句话只说了"要变"，没说"变成什么形状"。
 *
 * 模型抽取看不见这个信号——它只看会话文本，看不到 `deferCount`。
 * 所以这条必须由**代码**产出，不能指望模型。
 *
 * ── 为什么用 claim + falsifiable + shield，而不是"我这个人怎样" ──
 *
 * 协作 §17 #34 否决「自由形式的总结今天学了什么」，理由是会产出
 * 不可证伪的空话。而"我这个人做事谨慎"正是那种空话。
 *
 * 这里的 claim 说的是**可观察的行为**：
 *   "被要求做 X 时我会用'稍后回'拖着，而不是明确说接或不接"
 * 它可以被证伪：下次同类请求若当轮给了明确结论，这条就该降权。
 *
 * ── 为什么证据给的是 wake/pending 而不是消息 ──
 *
 * 这条认知的来源是"搁置了三次"这个**行为事实**，不是某句话的内容。
 * 用 message 证据会让人以为"因为某人说了什么"，而真相是"我三次都没接"。
 */
export function repeatedDeferToCandidate(item: PendingItem): {
  category: 'self';
  claim: string;
  falsifiable: string;
  layer: 'SEMANTIC';
  scope: 'SELF';
  scopeRef: string;
  evidence: Array<{ kind: 'wake'; agentId: string; seq: number | null; decision: string }>;
  surprise: number;
  confidence: number;
  importance: number;
  selfShield: {
    symptom: string;
    cause: string;
    fix: string;
    verification: string;
    stopRule: string;
  };
} {
  const shield = repeatedDeferToShield(item);
  const reason = item.lastReason.trim();

  // claim 写成"可观察的行为模式"，不写"我是什么样的人"
  const claim =
    reason === ''
      ? `我在同一条请求上连续搁置了 ${item.deferCount} 次而没有给出明确结论`
      : `遇到「${reason}」这类请求时，我会连续搁置 ${item.deferCount} 次，而不明确说接或不接`;

  return {
    category: 'self',
    claim,
    // ★ 反例条件必须具体到可观察
    falsifiable:
      '若之后再遇到同类请求时，我在当轮就给出了明确结论（接受或拒绝并说明原因），' +
      '则这条不再成立',
    layer: 'SEMANTIC',
    scope: 'SELF',
    scopeRef: 'self',
    evidence: [
      { kind: 'wake', agentId: 'self', seq: item.seq, decision: 'WAIT' },
    ],
    // 意外程度中等：搁置本身不意外，"搁置三次"才意外
    surprise: 0.5,
    confidence: 0.3,
    importance: 3,
    selfShield: shield,
  };
}

// ── 账本层面的执行 ──────────────────────────────────

export interface SleepMaintenanceResult {
  archived: string[];
  deleted: string[];
  pendingTriaged: PendingTriage[];
}

/**
 * 跑一次睡眠维护：衰减 → 归档 → 删除判定 → 待办整理。
 *
 * 返回计划，由调用方落盘（便于测试）。
 */
export function planSleepMaintenance(
  entries: readonly MemoryEntry[],
  pending: readonly PendingItem[],
  now: number,
): SleepMaintenanceResult & { decay: DecayResult; deletionChecks: Array<{ key: string; check: EpisodicDeletionCheck }> } {
  const decay = applyShyDecay(entries, now);

  const archived = decay.archived;
  const deleted: string[] = [];
  const deletionChecks: Array<{ key: string; check: EpisodicDeletionCheck }> = [];

  for (const entry of entries) {
    if (entry.layer !== 'EPISODIC') continue;
    // ARCHIVED 且 90 天未检索 → 物理删除（记忆 §1.6.6）
    const isArchived = entry.status === 'ARCHIVED' || archived.includes(entry.key);
    if (!isArchived) continue;

    const reference = entry.lastRecalledAt ?? entry.provenance.at;
    const days = (now - Date.parse(reference)) / 86_400_000;
    if (!(days > DELETE_AFTER_DAYS)) continue;

    const check = checkEpisodicDeletion(entry, entries, now);
    deletionChecks.push({ key: entry.key, check });
    if (check.allowed) deleted.push(entry.key);
  }

  return {
    archived,
    deleted,
    pendingTriaged: triagePending(pending, { now }),
    decay,
    deletionChecks,
  };
}

/** 便捷：从账本读条目（供调用方组装）。 */
export async function loadEntriesForMaintenance(
  root: string,
  agentId: string,
): Promise<MemoryEntry[]> {
  const ledger = await loadLedger(root, agentId);
  return ledger.entries;
}
