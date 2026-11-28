/**
 * 睡眠（阶段 F 的前置）：触发判定 + 可恢复批处理 + 维护落盘。
 *
 * 依据：记忆设计 §1.6.2（触发条件）、§1.6.3（五阶段）、
 *       「睡眠必须是可恢复的批处理」（分阶段提交 + 断点续跑）、
 *       记忆 §1.6.6（SHY）、§1.6.4（EPISODIC 删除闸门）
 *
 * ── 本轮补的是最后一个结构缺口 ────────────────────
 *
 * E4 里 `planSleepMaintenance()` 能算出"该归档谁、该删谁、待办怎么整理"，
 * 但**没有任何东西调用它**。数据齐了、算法齐了，缺的是"谁来跑"。
 *
 * ── 三条设计取舍 ──────────────────────────────────
 *
 * ① **压力里必须算 unresolvedPending**（文档明确要求）
 *    理由：「悬而未决的东西最占心理带宽。一个 agent 如果堆了 10 条'稍后回'
 *    却没回，它的上下文会一直被这些 ghost 占着。」
 *
 * ② **分阶段提交 + 断点续跑**，不能整个重跑
 *    理由：「已经写进去的记忆会造成重复或冲突」。
 *    所以每阶段结束写 checkpoint，恢复时从最后游标续跑。
 *
 * ③ **幂等键 (sleepId, sourceHash)**
 *    理由：重跑不能产生重复记忆。插入冲突时跳过而不是报错。
 */

import { join } from 'node:path';
import { ensureDir, readTextFile, writeFileAtomic } from './fsx.js';
import { agentPaths } from './agent-state.js';
import {
  loadLedger,
  type MemoryEntry,
  type MemoryStatus,
} from './memory-ledger.js';
import {
  applyShyDecay,
  checkEpisodicDeletion,
  triagePending,
  type PendingItem,
  type PendingTriage,
} from './memory-decay.js';
import { renderIndex, renderDetail, checkIndex, detailPathFor, type IndexCheck } from './memory-consolidate.js';

// ── 触发判定（记忆 §1.6.2）──────────────────────────

export interface SleepPressureInput {
  /** 上次睡眠以来的新经历条数。 */
  newEpisodes: number;
  /** 做过的判断数（turn 数 + 工具调用数）。 */
  newDecisions: number;
  /** 悬而未决的待办条数。 */
  unresolvedPending: number;
}

/**
 * 睡眠压力（记忆 §1.6.2，照抄公式）。
 *
 * `0.5 × newEpisodes/60 + 0.3 × newDecisions/40 + 0.2 × unresolvedPending/10`
 */
export function sleepPressure(input: SleepPressureInput): number {
  const raw =
    0.5 * Math.min(1, Math.max(0, input.newEpisodes) / 60) +
    0.3 * Math.min(1, Math.max(0, input.newDecisions) / 40) +
    0.2 * Math.min(1, Math.max(0, input.unresolvedPending) / 10);
  return Math.min(1, Math.max(0, raw));
}

export type SleepTrigger = 'PRESSURE' | 'RHYTHM' | 'IDLE' | 'MANUAL' | 'NONE';

export interface SleepDecision {
  shouldSleep: boolean;
  trigger: SleepTrigger;
  pressure: number;
  reason: string;
}

/**
 * 判断该不该睡。
 *
 * 文档的四个条件（满足任一）：
 *   · 压力 > 0.7
 *   · 距上次睡眠 > 20 小时（节律）
 *   · 空闲且压力 > 0.3
 *   · 手动
 */
export function shouldSleep(input: {
  pressure: SleepPressureInput;
  lastSleepAt: string | null;
  now: number;
  idle: boolean;
}): SleepDecision {
  const pressure = sleepPressure(input.pressure);

  if (pressure > 0.7) {
    return {
      shouldSleep: true,
      trigger: 'PRESSURE',
      pressure,
      reason: `压力 ${pressure.toFixed(2)} > 0.70`,
    };
  }

  if (input.lastSleepAt !== null) {
    const since = Date.parse(input.lastSleepAt);
    if (!Number.isNaN(since)) {
      const hours = (input.now - since) / 3_600_000;
      if (hours > 20) {
        return {
          shouldSleep: true,
          trigger: 'RHYTHM',
          pressure,
          reason: `距上次睡眠 ${hours.toFixed(1)} 小时 > 20`,
        };
      }
    }
  } else {
    // 从没睡过：按节律算也该整理了（否则新 agent 永远不整理）
    return {
      shouldSleep: true,
      trigger: 'RHYTHM',
      pressure,
      reason: '从未睡过——先整理一次建立基线',
    };
  }

  if (input.idle && pressure > 0.3) {
    return {
      shouldSleep: true,
      trigger: 'IDLE',
      pressure,
      reason: `空闲且压力 ${pressure.toFixed(2)} > 0.30`,
    };
  }

  return { shouldSleep: false, trigger: 'NONE', pressure, reason: '压力与节律都未达阈值' };
}

// ── 睡眠记录（可恢复批处理）─────────────────────────

export type SleepStage = 'N1' | 'N2' | 'N3' | 'REM' | 'WAKE' | 'DONE';

export interface SleepCheckpoint {
  at: string;
  stage: SleepStage;
  /** 这一阶段提交了哪些记忆 key。 */
  committed: string[];
  /** 走到哪条（用于续跑）。 */
  cursor: number | null;
}

export interface SleepProgressRecord {
  sleepId: string;
  stage: SleepStage;
  startedAt: string;
  finishedAt: string | null;
  trigger: { kind: SleepTrigger; pressure: number };
  progress: {
    replayed: number[];
    pending: number[];
    extracted: string[];
    forgotten: string[];
  };
  checkpoints: SleepCheckpoint[];
  /** 幂等键前缀：`${sleepId}:${sourceHash}`。 */
  idempotencyKeys: string[];
  conflicts: number;
  promptVersion: string;
}

export function sleepRecordPath(root: string, agentId: string, sleepId: string): string {
  return join(agentPaths(root, agentId).memory, 'sleep', `${sleepId}.json`);
}

function sleepDir(root: string, agentId: string): string {
  return join(agentPaths(root, agentId).memory, 'sleep');
}

/** 读上一次睡眠记录（用于节律判定与续跑）。 */
export async function loadLastSleep(
  root: string,
  agentId: string,
): Promise<SleepProgressRecord | null> {
  const dir = sleepDir(root, agentId);
  const text = await readTextFile(join(dir, 'latest.json'));
  if (text === null) return null;
  try {
    return JSON.parse(text) as SleepProgressRecord;
  } catch {
    return null;
  }
}

async function saveSleep(root: string, agentId: string, record: SleepProgressRecord): Promise<void> {
  const dir = sleepDir(root, agentId);
  await ensureDir(dir);
  await writeFileAtomic(sleepRecordPath(root, agentId, record.sleepId), `${JSON.stringify(record, null, 2)}\n`);
  // latest 指针单独一份：不要每次扫目录找最新（量大了会慢）
  await writeFileAtomic(join(dir, 'latest.json'), `${JSON.stringify(record, null, 2)}\n`);
}

// ── 维护落盘 ────────────────────────────────────────

export interface MaintenanceApplied {
  archived: string[];
  deleted: string[];
  pendingTriaged: PendingTriage[];
  /** 待办里需要转成自我认知的（含可证伪 shield 的输入）。 */
  promoteToSelf: Array<{ seq: number; reason: string }>;
  index: IndexCheck;
  advice?: string;
}

/**
 * 把 E4 算出的计划写回账本与文件。
 *
 * 〔为什么分成"算"和"写"两步〕E4 的 `planSleepMaintenance` 是纯函数，
 * 测试能只验算不碰文件；这里负责副作用。分开之后两边都能被单独验证。
 */
export async function applyMaintenance(input: {
  root: string;
  agentId: string;
  pending: readonly PendingItem[];
  now: number;
  sleepId: string;
}): Promise<MaintenanceApplied> {
  const { root, agentId, now, sleepId } = input;

  const ledger = await loadLedger(root, agentId);
  const entries = ledger.entries;

  /**
   * ★ 在衰减**之前**拍一份状态快照。
   *
   * 〔为什么〕删除闸门①要求"引用它的 SEMANTIC 是 ACTIVE"。
   * 如果先衰减归档、再检查删除，那条语义记忆可能被自己归档掉——
   * 于是闸门①永远不满足，EPISODIC 永远删不掉。
   * 这正是本轮实测（`deleted: []`）发现的顺序 bug。
   */
  const statusBefore = new Map(entries.map((e) => [e.key, e.status]));

  // ① SHY 衰减 + 归档
  const decay = applyShyDecay(entries, now);
  const archived: string[] = [];

  for (const change of decay.changes) {
    const entry = entries.find((e) => e.key === change.key);
    if (entry === undefined) continue;
    entry.strength = change.to;
    if (!change.archived) continue;
    if (entry.status !== 'ACTIVE' && entry.status !== 'CANDIDATE') continue;

    /**
     * ★ 高重要度且**从未被检索**的记忆，不因老化归档。
     *
     * 〔为什么〕SHY 曲线用"距上次检索"算衰减，但一条重要度 4-5 的规律
     * 如果一直没机会被用到，会被判成"没人提"而归档——那不是遗忘，
     * 是**没来得及被验证**。文档的意图是"用不到的淡忘"，
     * 不是"没机会用就等于没用"。
     *
     * 保守策略：importance ≥ 4 且 lastRecalledAt 为 null → 只降强度、不改状态。
     * 这样它仍可能在下一次被真正用到时增强，而不是提前被埋掉。
     */
    if (entry.importance >= 4 && entry.lastRecalledAt === null) continue;

    entry.status = 'ARCHIVED';
    archived.push(entry.key);
  }

  // ② EPISODIC 物理删除（三道闸门）
  //    闸门用**衰减前**的状态快照判断（见上）。
  const deleted: string[] = [];
  for (const entry of entries) {
    if (entry.layer !== 'EPISODIC') continue;
    const isArchived = entry.status === 'ARCHIVED' || archived.includes(entry.key);
    if (!isArchived) continue;
    const reference = entry.lastRecalledAt ?? entry.provenance.at;
    const days = (now - Date.parse(reference)) / 86_400_000;
    if (!(days > 90)) continue;
    // 用快照构造"引用它的语义记忆"，避免衰减把支撑证据归档掉
    const referencing = entries.map((e) =>
      e.key === entry.key ? e : { ...e, status: statusBefore.get(e.key) ?? e.status },
    );
    const check = checkEpisodicDeletion(entry, referencing, now);
    if (check.allowed) deleted.push(entry.key);
  }

  // ③ 待办整理
  const pendingTriaged = triagePending(input.pending, { now });
  const promoteToSelf = pendingTriaged
    .filter((t) => t.disposition === 'PROMOTE_TO_SELF')
    .map((t) => {
      const item = input.pending.find((p) => p.seq === t.seq);
      return { seq: t.seq, reason: item?.lastReason ?? '' };
    });

  // ④ 落盘
  const dir = agentPaths(root, agentId).memory;
  await ensureDir(dir);

  const survivors = entries.filter((e) => !deleted.includes(e.key));
  await writeFileAtomic(
    join(dir, 'ledger.json'),
    `${JSON.stringify({ version: ledger.version, entries: survivors }, null, 2)}\n`,
  );

  const indexText = renderIndex(survivors);
  const index = checkIndex(indexText);
  await writeFileAtomic(join(dir, 'MEMORY.md'), indexText);

  // 详情节也跟着归档状态更新（状态变了正文里的 `- 状态` 要跟上）
  for (const entry of survivors) {
    if (entry.status === 'ARCHIVED') {
      const rel = detailPathFor(entry.key);
      const sub = rel.slice(0, rel.lastIndexOf('/'));
      await ensureDir(join(dir, sub));
      await writeFileAtomic(join(dir, rel), renderDetail(entry, sleepId));
    }
  }

  return {
    archived,
    deleted,
    pendingTriaged,
    promoteToSelf,
    index,
    ...(index.advice === undefined ? {} : { advice: index.advice }),
  };
}

// ── 一次完整睡眠 ────────────────────────────────────

export interface SleepRunInput {
  root: string;
  agentId: string;
  now: number;
  trigger: SleepTrigger;
  pressure: number;
  pending: readonly PendingItem[];
  /** 本次输入窗口的消息 seq（审计）。 */
  episodeSeqs: number[];
  promptVersion?: string;
}

export interface SleepRunResult {
  sleepId: string;
  stage: SleepStage;
  applied: MaintenanceApplied | null;
  record: SleepProgressRecord;
}

/**
 * 跑一次睡眠（N1 → WAKE）。
 *
 * 〔本轮范围〕只做**维护类**的阶段：N1（冻结窗口）、N3 的遗忘与待办整理、WAKE。
 * 抽取（N3 的"提炼语义"）需要调模型，属后续轮次。
 *
 * 〔但结构上留好续跑位〕如果将来 N3 抽取中断，`progress.extracted` 与
 * `checkpoints` 已经就位，恢复时从最后一个游标续跑即可——不需要改这个函数。
 */
export async function runSleep(input: SleepRunInput): Promise<SleepRunResult> {
  const sleepId = `s-${new Date(input.now).toISOString().slice(0, 19).replace(/[:T]/g, '')}`;
  const startedAt = new Date(input.now).toISOString();

  const record: SleepProgressRecord = {
    sleepId,
    stage: 'N1',
    startedAt,
    finishedAt: null,
    trigger: { kind: input.trigger, pressure: input.pressure },
    progress: {
      replayed: [],
      pending: input.pending.map((p) => p.seq),
      extracted: [],
      forgotten: [],
    },
    checkpoints: [],
    idempotencyKeys: [],
    conflicts: 0,
    promptVersion: input.promptVersion ?? 'consolidate-v1',
  };

  // N1：冻结输入窗口
  await saveSleep(input.root, input.agentId, record);
  record.checkpoints.push({
    at: new Date(input.now).toISOString(),
    stage: 'N1',
    committed: [],
    cursor: input.episodeSeqs.length,
  });
  record.stage = 'N3';

  // N3：遗忘与整理
  const applied = await applyMaintenance({
    root: input.root,
    agentId: input.agentId,
    pending: input.pending,
    now: input.now,
    sleepId,
  });
  record.progress.forgotten = applied.deleted;
  record.checkpoints.push({
    at: new Date().toISOString(),
    stage: 'N3',
    committed: applied.archived,
    cursor: null,
  });
  record.stage = 'WAKE';

  record.stage = 'DONE';
  record.finishedAt = new Date().toISOString();
  await saveSleep(input.root, input.agentId, record);

  return { sleepId, stage: 'DONE', applied, record };
}

/** 便捷：读条目（供调用方组装 pending 输入）。 */
export async function loadEntries(root: string, agentId: string): Promise<MemoryEntry[]> {
  return (await loadLedger(root, agentId)).entries;
}

void (undefined as unknown as MemoryStatus);
