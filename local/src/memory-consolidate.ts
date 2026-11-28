/**
 * Phase 2 巩固（阶段 E3）：候选 → 账本 + 索引 + 详情 + 审计记录。
 *
 * 依据：记忆设计 §1.6.7（产出与审计链）、§1.6.5（防护线②③）
 *
 * ── 这一步解决什么问题 ────────────────────────────
 *
 * E2 把候选审出来了，E1 有账本状态机，但两者没接上：
 * 候选进不了账本，`MEMORY.md` 也从没生成过。
 * 所以记忆至今**没有真正存在过**——装配里读不到任何东西。
 *
 * ── 三个必须做对的地方 ────────────────────────────
 *
 * ① **冲突不覆盖**（防护线②）
 *    新规律与已有 ACTIVE 记忆矛盾 → 不改已有记忆，写一条冲突记录，
 *    醒来后主动问人。理由：「"最新"不等于"最对"，可能昨天的样本就是个异常。」
 *
 * ② **索引 ≤ 200 行 / 25KB**（记忆 §13.3）
 *    超限**不拒绝写入**，而是要求"重写索引"——把整理责任交还给模型，
 *    但强制执行结果（下次加载会截断）。这是 Claude Code 的做法。
 *
 * ③ **审计链**（记忆 §1.6.7）
 *    信念 → 记忆 → 结构化证据 → sleepId → 模型 + prompt 版本。
 *    「没有这条链，记忆就不可审计，也就不可信任。」
 */

import { join } from 'node:path';
import { ensureDir, readTextFile, writeFileAtomic } from './fsx.js';
import { agentPaths } from './agent-state.js';
import {
  addMemory,
  loadLedger,
  expireDue,
  type MemoryEntry,
  type MemoryStatus,
} from './memory-ledger.js';
import { toLedgerInput, type MemoryCandidate } from './memory-extract.js';

// ── 冲突 ────────────────────────────────────────────

export interface ConflictRecord {
  /** 在这次巩固中被判为"与已有记忆矛盾"的候选。 */
  incoming: { key: string; claim: string };
  /** 已有的 ACTIVE 记忆。 */
  existing: { key: string; claim: string };
  /** 为什么判为冲突。 */
  reason: string;
}

/**
 * 判断两条表述是否矛盾。
 *
 * 〔为什么用保守的启发式而不是语义判断〕因为误判冲突的成本很高：
 * 会反复打扰人（"我原先记的是 X，昨天看到的是 Y，哪个对？"）。
 * 所以只在**明确的否定**上判冲突，其余一律当成"独立的两条"。
 *
 * 宁可漏判（两条共存、靠 confidence 与强度区分），
 * 也不要误判（频繁打扰 → 人开始无视提问）。
 */
export function looksConflicting(a: string, b: string): boolean {
  // 做了归一：去掉空白与标点，便于比较
  const norm = (s: string): string => s.replace(/[\s，。、；：「」"'`（）()]/g, '');
  const na = norm(a);
  const nb = norm(b);
  if (na === nb) return false; // 完全相同不算冲突

  // ① 显式否定词差异：一条说"是/必须/能"，另一条说"不是/不必/不能"
  const negations = ['不', '没', '勿', '禁止', '别'];
  const hasNeg = (s: string): boolean => negations.some((n) => s.includes(n));
  if (hasNeg(na) !== hasNeg(nb)) {
    // 只有在"主干相同"时才算冲突，否则是两件不同的事
    const common = longestCommonSubstring(na, nb);
    if (common.length >= 6) return true;
  }

  // ② 同一对象 + 相反数值
  const numbers = (s: string): string[] => s.match(/\d+/g) ?? [];
  const na2 = numbers(na);
  const nb2 = numbers(nb);
  if (na2.length > 0 && nb2.length > 0 && na2.join(',') !== nb2.join(',')) {
    const strippedA = na.replace(/\d+/g, '#');
    const strippedB = nb.replace(/\d+/g, '#');
    if (strippedA === strippedB) return true; // 只有数字不同，其余完全相同
  }

  return false;
}

function longestCommonSubstring(a: string, b: string): string {
  if (a === '' || b === '') return '';
  let best = '';
  for (let i = 0; i < a.length; i += 1) {
    for (let len = 1; i + len <= a.length; len += 1) {
      const sub = a.slice(i, i + len);
      if (sub.length <= best.length) continue;
      if (b.includes(sub)) best = sub;
    }
  }
  return best;
}

// ── 索引渲染 ────────────────────────────────────────

export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25 * 1024;

/**
 * 目录 → 详情文件路径的映射。
 *
 * 〔为什么按层分目录而不是全放 rule/〕因为三分法的证据规则不同，
 * 人按目录翻的时候，目录名本身就说明了这条记忆的可信程度来自哪里。
 */
function detailDirOf(category: MemoryCandidate['category']): string {
  if (category === 'preference') return 'person';
  if (category === 'self') return 'self';
  return 'rule';
}

/** 渲染 `MEMORY.md` 索引（记忆 §13.3 的形状）。 */
export function renderIndex(entries: readonly MemoryEntry[]): string {
  const lines = ['# Memory Index', ''];
  // 排序：重要性降序 → 强度降序。索引要"先看最该看的"。
  const sorted = [...entries].sort((a, b) => {
    if (b.importance !== a.importance) return b.importance - a.importance;
    return b.strength - a.strength;
  });
  for (const e of sorted) {
    lines.push(`- [${e.key}](${detailPathFor(e.key)}) — ${e.canonicalText}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 从 key 推详情文件路径。 */
export function detailPathFor(key: string): string {
  // key 形如 semantic:rule:xxx 或 relation:self:xxx
  const parts = key.split(':');
  const category = parts[1] ?? 'rule';
  const dir = category === 'preference' ? 'person' : category === 'self' ? 'self' : 'rule';
  return `${dir}/${parts.slice(2).join('-') || 'entry'}.md`;
}

export interface IndexCheck {
  ok: boolean;
  lines: number;
  bytes: number;
  /** 超限时的处置说明（记忆 §1.4：不拒绝写入，返回提示要求重写）。 */
  advice?: string;
}

/** 检查索引是否超限。**不抛错**——按文档，超限要给提示而不是拒绝。 */
export function checkIndex(text: string): IndexCheck {
  const lines = text.split('\n').length;
  const bytes = Buffer.byteLength(text, 'utf8');
  const tooManyLines = lines > INDEX_MAX_LINES;
  const tooManyBytes = bytes > INDEX_MAX_BYTES;
  if (!tooManyLines && !tooManyBytes) return { ok: true, lines, bytes };
  return {
    ok: false,
    lines,
    bytes,
    advice:
      `索引超限（${lines} 行 / ${bytes} 字节，上限 ${INDEX_MAX_LINES} 行 / ${INDEX_MAX_BYTES} 字节）。` +
      '请重写索引：合并同类项、把细节挪到详情文件，只保留一行一条的指针。',
  };
}

/** 渲染一条记忆的详情正文（供 `rule/<key>.md` 等）。 */
export function renderDetail(entry: MemoryEntry, sleepId: string): string {
  return [
    `# ${entry.key}`,
    '',
    `- 状态：${entry.status}`,
    `- 置信度：${entry.confidence}`,
    `- 层：${entry.layer}`,
    `- 作用域：${entry.scope} / ${entry.scopeRef}`,
    `- 重要性：${entry.importance}`,
    `- 强度：${entry.strength}`,
    '',
    '## 表述',
    '',
    entry.canonicalText,
    '',
    '## 证据',
    '',
    entry.evidence,
    '',
    '## 审计',
    '',
    `- 来源：${entry.provenance.from} / ${entry.provenance.via}`,
    `- 生成于：${entry.provenance.at}`,
    `- sleepId：${sleepId}`,
    ...(entry.supersedesId === null ? [] : [`- 取代了：${entry.supersedesId}`]),
    '',
  ].join('\n');
}

// ── 睡眠记录 ────────────────────────────────────────

export interface SleepRecord {
  sleepId: string;
  startedAt: string;
  finishedAt: string;
  inputSet: { episodeSeqs: number[]; hash: string };
  replaySet: number[];
  extracted: Array<{ key: string; claim: string; status: MemoryStatus }>;
  forgotten: string[];
  conflicts: ConflictRecord[];
  hypotheses: string[];
  promptVersion: string;
}

// ── 巩固主流程 ──────────────────────────────────────

export interface ConsolidateInput {
  root: string;
  agentId: string;
  candidates: readonly MemoryCandidate[];
  /** 本次输入窗口的消息 seq（审计用）。 */
  episodeSeqs: number[];
  /** 输入窗口指纹（审计用）。 */
  inputSetHash: string;
  promptVersion?: string;
  now?: number;
}

export interface ConsolidateResult {
  sleepId: string;
  added: string[];
  conflicts: ConflictRecord[];
  expired: string[];
  index: IndexCheck;
  /** 索引超限时的提示（要交还给调用方去让人/模型重写）。 */
  advice?: string;
}

/**
 * 跑一次巩固。
 *
 * **允许空手而归**：candidates 为空时照样记一次睡眠（证明"看过了，没学到什么"）。
 */
export async function consolidate(input: ConsolidateInput): Promise<ConsolidateResult> {
  const now = input.now ?? Date.now();
  const sleepId = `s-${new Date(now).toISOString().slice(0, 19).replace(/[:T]/g, '')}`;
  const startedAt = new Date(now).toISOString();

  const dir = agentPaths(input.root, input.agentId).memory;
  await ensureDir(dir);

  // ① 先处理到期（硬规则③）
  const expired = await expireDue(input.root, input.agentId, now);

  const ledger = await loadLedger(input.root, input.agentId);
  const active = ledger.entries.filter((e) => e.status === 'ACTIVE');

  const added: string[] = [];
  const conflicts: ConflictRecord[] = [];
  const extracted: SleepRecord['extracted'] = [];

  for (const candidate of input.candidates) {
    const input0 = toLedgerInput(candidate);

    // ② 冲突检测（防护线②）：与已有 ACTIVE 记忆矛盾 → 不覆盖，记冲突
    const clash = active.find((e) => looksConflicting(e.canonicalText, candidate.claim));
    if (clash !== undefined) {
      conflicts.push({
        incoming: { key: input0.key, claim: candidate.claim },
        existing: { key: clash.key, claim: clash.canonicalText },
        reason: '新表述与已有 ACTIVE 记忆矛盾；按 §1.6.5 不覆盖，留待询问人',
      });
      extracted.push({ key: input0.key, claim: candidate.claim, status: 'CANDIDATE' });
      continue; // 不入账本——它还没被确认
    }

    // ③ 入账本（默认 CANDIDATE，硬规则①）
    try {
      const entry = await addMemory(
        input.root,
        input.agentId,
        {
          ...input0,
          provenance: {
            from: candidate.evidence[0]?.kind === 'message' ? 'conversation' : 'self',
            via: 'CONSOLIDATED',
            at: startedAt,
            confidence: input0.confidence,
          },
        },
        now,
      );
      added.push(entry.key);
      extracted.push({ key: entry.key, claim: entry.canonicalText, status: entry.status });
    } catch {
      // key 已存在：跳过（重复抽取不该让整次巩固失败）
    }
  }

  // ④ 写详情文件
  const after = await loadLedger(input.root, input.agentId);
  for (const key of added) {
    const entry = after.entries.find((e) => e.key === key);
    if (entry === undefined) continue;
    // ★ 用相对路径先算目录，不要对绝对路径 split('/')。
    // Windows 上绝对路径含盘符（C:），split 出来是 "C:" —
    // 结果 join(dir, 'C:') 变成一个不存在的位置，mkdir 直接失败。
    const relative = detailPathFor(key);
    const subdir = relative.slice(0, relative.lastIndexOf('/'));
    const path = join(dir, relative);
    await ensureDir(join(dir, subdir));
    await writeFileAtomic(path, renderDetail(entry, sleepId));
  }

  // ⑤ 渲染索引
  const indexText = renderIndex(after.entries);
  const index = checkIndex(indexText);
  await writeFileAtomic(join(dir, 'MEMORY.md'), indexText);

  // ⑥ 睡眠记录（审计链）
  const record: SleepRecord = {
    sleepId,
    startedAt,
    finishedAt: new Date(Date.now()).toISOString(),
    inputSet: { episodeSeqs: [...input.episodeSeqs], hash: input.inputSetHash },
    replaySet: [...input.episodeSeqs],
    extracted,
    forgotten: expired,
    conflicts,
    hypotheses: [],
    promptVersion: input.promptVersion ?? 'consolidate-v1',
  };
  await ensureDir(join(dir, 'sleep'));
  await writeFileAtomic(join(dir, 'sleep', `${sleepId}.json`), `${JSON.stringify(record, null, 2)}\n`);

  return {
    sleepId,
    added,
    conflicts,
    expired,
    index,
    ...(index.advice === undefined ? {} : { advice: index.advice }),
  };
}

/** 读最近的索引文本（装配用）。 */
export async function readMemoryIndex(root: string, agentId: string): Promise<string | null> {
  return readTextFile(join(agentPaths(root, agentId).memory, 'MEMORY.md'));
}
