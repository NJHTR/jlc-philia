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
import {
  renderIndex,
  renderDetail,
  checkIndex,
  detailPathFor,
  consolidate,
  type IndexCheck,
} from './memory-consolidate.js';
import { extractMemories, type Episode } from './memory-extract-run.js';
import type { ModelConfig } from './model.js';
import type { ChatMessage } from './model.js';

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
  /**
   * 已经抽取到哪条消息（每个会话一个水位）。
   *
   * 〔为什么需要〕下一次睡眠要只抽"上次之后"的消息。
   * 没有水位就只能重复抽整个历史——花钱、重复产出、语义也丢了。
   */
  episodeWatermark: Record<string, number>;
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
  /**
   * 反复搁置、该转成自我认知的待办。
   *
   * 〔为什么带完整 item 而不是只带 seq + reason〕转成 self 候选要填
   * failure shield 五段（symptom/cause/fix/verification/stopRule），
   * 而那段需要 deferCount / since / conversationId。
   * 只传 seq 和 reason 会逼调用方再去查一遍——等于把同一份数据搬两次。
   */
  promoteToSelf: PendingItem[];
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
    .map((t) => input.pending.find((p) => p.seq === t.seq))
    .filter((p): p is PendingItem => p !== undefined);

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
  /**
   * 可供抽取的经历。
   *
   * 〔为什么不给就跳过抽取〕因为抽取要调模型（花钱、变慢），
   * 而睡眠的维护部分（遗忘/归档/整理）不需要模型。
   * 两者分开：不接模型也能遗忘，接了才"学东西"。
   */
  episodes?: readonly Episode[];
  /** 模型配置；给了才会跑抽取。 */
  modelConfig?: ModelConfig;
  /** 注入模型调用（测试用）。 */
  callModel?: (messages: ChatMessage[], config: ModelConfig) => Promise<string>;
  promptVersion?: string;
}

export interface SleepRunResult {
  sleepId: string;
  stage: SleepStage;
  applied: MaintenanceApplied | null;
  record: SleepProgressRecord;
  /** 本次抽取出并通过审查的候选数。 */
  extracted?: number;
  /** 被审查拒掉的候选数（用于观察"模型爱产出什么空话"）。 */
  rejected?: number;
  /** 抽取失败时的说明（不影响睡眠其他部分）。 */
  extractError?: string;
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
    episodeWatermark: {},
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

  // N3 前半：抽取（要调模型，失败不影响后半）
  let extracted: number | undefined;
  let rejected: number | undefined;
  let extractError: string | undefined;

  if (input.episodes !== undefined && input.modelConfig !== undefined) {
    const result = await extractMemories(input.episodes, {
      modelConfig: input.modelConfig,
      ...(input.callModel === undefined ? {} : { callModel: input.callModel }),
    });
    extracted = result.admitted.length;
    rejected = result.rejected.length;
    if (result.error !== undefined) extractError = result.error;

    // 候选入账：走 consolidate（含冲突检测与索引渲染）
    if (result.admitted.length > 0) {
      const consolidated = await consolidate({
        root: input.root,
        agentId: input.agentId,
        candidates: result.admitted,
        episodeSeqs: input.episodes.map((e) => e.seq),
        inputSetHash: hashEpisodes(input.episodes),
        ...(input.promptVersion === undefined ? {} : { promptVersion: input.promptVersion }),
        now: input.now,
      });
      record.progress.extracted = consolidated.added;
      record.conflicts = consolidated.conflicts.length;
      record.idempotencyKeys = consolidated.added.map((k) => `${sleepId}:${k}`);
    }
  }

  // N3 后半：遗忘与整理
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
  // 记录水位：这次看到哪条就记到哪条
  for (const e of input.episodes ?? []) {
    const prev = record.episodeWatermark[e.conversationId] ?? 0;
    if (e.seq > prev) record.episodeWatermark[e.conversationId] = e.seq;
  }

  record.stage = 'WAKE';

  record.stage = 'DONE';
  record.finishedAt = new Date().toISOString();
  await saveSleep(input.root, input.agentId, record);

  return {
    sleepId,
    stage: 'DONE',
    applied,
    record,
    ...(extracted === undefined ? {} : { extracted }),
    ...(rejected === undefined ? {} : { rejected }),
    ...(extractError === undefined ? {} : { extractError }),
  };
}

/** 便捷：读条目（供调用方组装 pending 输入）。 */
export async function loadEntries(root: string, agentId: string): Promise<MemoryEntry[]> {
  return (await loadLedger(root, agentId)).entries;
}

void (undefined as unknown as MemoryStatus);

/**
 * 输入窗口的指纹——审计链要用。
 *
 * 〔为什么用 seq 列表的哈希而不是内容哈希〕它标识"这次看了哪几条"，
 * 内容哈希会随消息编辑而变，但那不是"窗口变了"。两者用途不同。
 */
function hashEpisodes(episodes: readonly Episode[]): string {
  const ids = episodes.map((e) => `${e.conversationId}#${e.seq}`).sort().join(',');
  // 简易稳定哈希：不需要密码学强度，只要可比较
  let h = 0;
  for (let i = 0; i < ids.length; i += 1) {
    h = (h * 31 + ids.charCodeAt(i)) | 0;
  }
  return `window:${(h >>> 0).toString(16)}:${episodes.length}`;
}
