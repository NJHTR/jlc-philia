/**
 * 违规事件模型 + 落盘（§17 第 10 步，设计 §9.2 / §9.3）。
 *
 * ══════════════════════════════════════════════════
 * 为什么必须结构化（不是字符串）
 * ══════════════════════════════════════════════════
 *
 * 字符串只能给人读。结构化可以做三件事：
 *   ① **统计** —— "最近 7 天被拒最多的路径是哪个"
 *   ② **告警** —— "同一 agent 连续 10 次命中 deny 规则"
 *   ③ **审计** —— "它试过什么"（含**被拒的**）
 *
 * codex 的做法（`FileSystemSandboxViolation` / `NetworkSandboxViolation`）
 * 就是结构化的，而且 `reason` 是一个枚举而不是自由文本。
 *
 * ══════════════════════════════════════════════════
 * ★ 落盘位置不在工作区内
 * ══════════════════════════════════════════════════
 *
 * ```text
 * ~/.jlc/violations.ndjson
 * ```
 *
 * 〔为什么必须在工作区外〕agent 改不了自己的审计。
 * `resolveInWorkspace` 与沙箱 ACL 都挡 —— 两道都挡。
 *
 * ══════════════════════════════════════════════════
 * ★ 绝不记录值，只记录名字
 * ══════════════════════════════════════════════════
 *
 * 违规记录会被写进日志、可能被贴到会话里。
 * **一旦记录凭证明文，审计本身就成了泄漏源。**
 * 所以 `snippet` 要截断，且调用方不得把 env 值塞进来。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { SandboxBackend } from './sandbox-seam.js';

// ── 违规类型 ────────────────────────────────────────

/**
 * 文件系统违规的原因。
 *
 * 〔为什么要六种而不是一个 `denied`〕
 * 处置不同：
 *   · `policy-denied`         → 改策略或换路径
 *   · `permission-denied`     → 真被 OS 挡住
 *   · `parent-delete-denied`  → 对应 D1（父目录删除拒绝）
 *   · `read-only-file-system` → 模式问题，升权
 */
export type FileViolationReason =
  | 'operation-not-permitted'
  | 'permission-denied'
  | 'read-only-file-system'
  | 'policy-denied'
  | 'failed-to-write-file'
  | 'parent-delete-denied';

/** 输出片段的最大长度（§9.2 说 512）。 */
export const SNIPPET_MAX = 512;

export interface FileSystemViolation {
  kind: 'file-system';
  backend: SandboxBackend;
  reason: FileViolationReason;
  path: string | null;
  /** 命中的规则（若是策略拒绝）。 */
  rule?: string;
  /** 输出片段（截断到 512 字符）。 */
  snippet: string;
}

export interface NetworkViolation {
  kind: 'network';
  backend: SandboxBackend;
  host: string;
  port: number | null;
  protocol: 'tcp' | 'udp' | 'other';
  reason: string;
  /** 谁发起的（若能识别）。 */
  client: string | null;
}

export interface PolicyViolation {
  kind: 'policy';
  dimension: 'workspace-access' | 'path-deny' | 'tool' | 'command' | 'param';
  detail: string;
}

export type Violation = FileSystemViolation | NetworkViolation | PolicyViolation;

// ── 记录（落盘的单元） ───────────────────────────────

export interface ViolationRecord {
  /** 单调序号。 */
  seq: number;
  /** ISO 时间。 */
  ts: string;
  agentId: string;
  conversationId?: string;
  turnId?: string;
  violation: Violation;
}

/**
 * 截断 snippet。
 *
 * 〔为什么用字符而不是字节〕这里是给人读的日志，不是传输。
 * 按字符截更符合直觉；超大字符串的风险由上限本身控制。
 */
export function clipSnippet(text: string, max: number = SNIPPET_MAX): string {
  if (text.length <= max) return text;
  /*
   * 〔为什么加省略标记〕
   * 截断后不加标记，读日志的人会以为输出就这么多。
   * 这和"静默丢弃"是同一个问题。
   */
  return text.slice(0, max) + '…（已截断）';
}

// ── 构造函数（保证形状正确） ─────────────────────────

/** 造一个文件系统违规。 */
export function fileViolation(
  input: {
    backend: SandboxBackend;
    reason: FileViolationReason;
    path?: string | null;
    rule?: string;
    snippet?: string;
  },
): FileSystemViolation {
  /*
   * 〔为什么用构造函数而不是让调用方拼对象〕
   * 两个原因：
   *   ① snippet 必须被截断（忘了截 = 日志可能巨大 / 可能含凭证）
   *   ② `path` 的 null 与 undefined 要统一成 null
   * 让"容易忘的"由类型强制。
   */
  const base: FileSystemViolation = {
    kind: 'file-system',
    backend: input.backend,
    reason: input.reason,
    path: input.path ?? null,
    snippet: clipSnippet(input.snippet ?? ''),
  };
  if (input.rule !== undefined) base.rule = input.rule;
  return base;
}

/** 造一个网络违规。 */
export function networkViolation(input: {
  backend: SandboxBackend;
  host: string;
  port?: number | null;
  protocol?: 'tcp' | 'udp' | 'other';
  reason: string;
  client?: string | null;
}): NetworkViolation {
  return {
    kind: 'network',
    backend: input.backend,
    host: input.host,
    port: input.port ?? null,
    protocol: input.protocol ?? 'other',
    reason: clipSnippet(input.reason),
    client: input.client ?? null,
  };
}

/** 造一个策略违规。 */
export function policyViolation(
  dimension: PolicyViolation['dimension'],
  detail: string,
): PolicyViolation {
  return { kind: 'policy', dimension, detail: clipSnippet(detail) };
}

// ── ★ 落盘 ──────────────────────────────────────────

/**
 * 违规日志的接口。
 *
 * 〔为什么接口 + 实现分开〕
 * 测试要用内存实现；生产用文件实现。
 * **但"必须落盘"这件事在接口上就可见** —— 调用方不能"忘了记"。
 */
export interface ViolationSink {
  record(entry: Omit<ViolationRecord, 'seq'>): void;
}

/**
 * 内存实现（测试 + 无持久化时的降级）。
 *
 * 〔为什么降级也要记〕即使没有文件，也必须留痕 ——
 * 否则"它试过什么"永远无法回答。
 */
export class MemoryViolationSink implements ViolationSink {
  private readonly entries: ViolationRecord[] = [];
  private nextSeq = 1;

  record(entry: Omit<ViolationRecord, 'seq'>): void {
    this.entries.push({ seq: this.nextSeq, ...entry });
    this.nextSeq += 1;
  }

  all(): readonly ViolationRecord[] {
    return this.entries;
  }

  get size(): number {
    return this.entries.length;
  }
}

/**
 * 文件实现（NDJSON，追加写）。
 *
 * 〔为什么是 NDJSON 追加而不是 JSON 数组〕
 * ① 追加写是 O(1)，不需要读出整个文件再重写
 * ② 尾部损坏不会毁掉前文（数组格式一旦尾部截断就整个不可解析）
 * ③ 可以直接 `grep` / `tail -f`
 *
 * 〔为什么用 appendFileSync 而不是异步〕
 * 违规记录是"必须留痕"的事实，不能因为进程退出而丢失。
 * 同步写在违规路径上是可接受的（频率低）。
 */
export class FileViolationSink implements ViolationSink {
  private readonly path: string;
  private nextSeq = 1;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.nextSeq = countExisting(path) + 1;
  }

  record(entry: Omit<ViolationRecord, 'seq'>): void {
    const line = JSON.stringify({ seq: this.nextSeq, ...entry });
    appendFileSync(this.path, line + '\n', 'utf8');
    this.nextSeq += 1;
  }

  /** 读回全部（测试与诊断用）。 */
  readAll(): readonly ViolationRecord[] {
    if (!existsSync(this.path)) return [];
    const raw = readFileSync(this.path, 'utf8');
    const out: ViolationRecord[] = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        out.push(JSON.parse(line) as ViolationRecord);
      } catch {
        /* 尾部损坏行跳过 —— 这正是 NDJSON 的好处 */
      }
    }
    return out;
  }

  get filePath(): string {
    return this.path;
  }
}

/** 数已存在的行数（用于序号续接）。 */
function countExisting(path: string): number {
  if (!existsSync(path)) return 0;
  const raw = readFileSync(path, 'utf8');
  let n = 0;
  for (const line of raw.split('\n')) if (line.trim() !== '') n += 1;
  return n;
}

// ── ★ 默认路径（必须在工作区外） ──────────────────────

/**
 * 违规日志的默认路径。
 *
 * 〔为什么放在 jlcHome 而不是工作区〕
 * **agent 改不了自己的审计。**
 *
 * 〔为什么单独一个函数而不是硬编码〕
 * 测试要能指定临时目录；生产用 `~/.jlc`。
 */
export function defaultViolationPath(jlcHome: string): string {
  return join(jlcHome, 'violations.ndjson');
}

// ── ★ 统计（结构化的价值所在） ─────────────────────────

export interface ViolationStats {
  total: number;
  /** 按 kind 计数。 */
  byKind: Readonly<Record<string, number>>;
  /** 被拒最多的路径（top 5）。 */
  topPaths: ReadonlyArray<{ path: string; count: number }>;
  /** 命中最多的规则（top 5）。 */
  topRules: ReadonlyArray<{ rule: string; count: number }>;
  /** 按 agent 计数。 */
  byAgent: Readonly<Record<string, number>>;
}

/**
 * ★ 统计一段违规记录。
 *
 * 〔这就是"结构化而不是字符串"的价值〕
 * 字符串日志只能人读；结构化能做这类聚合。
 */
export function summarize(records: readonly ViolationRecord[], topN = 5): ViolationStats {
  const byKind: Record<string, number> = {};
  const byAgent: Record<string, number> = {};
  const pathCount = new Map<string, number>();
  const ruleCount = new Map<string, number>();

  for (const r of records) {
    const k = r.violation.kind;
    byKind[k] = (byKind[k] ?? 0) + 1;
    byAgent[r.agentId] = (byAgent[r.agentId] ?? 0) + 1;

    if (r.violation.kind === 'file-system') {
      if (r.violation.path !== null) {
        pathCount.set(r.violation.path, (pathCount.get(r.violation.path) ?? 0) + 1);
      }
      if (r.violation.rule !== undefined) {
        ruleCount.set(r.violation.rule, (ruleCount.get(r.violation.rule) ?? 0) + 1);
      }
    }
  }

  const topOf = (m: Map<string, number>): Array<{ key: string; count: number }> =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, topN)
      .map(([key, count]) => ({ key, count }));

  return {
    total: records.length,
    byKind,
    topPaths: topOf(pathCount).map((x) => ({ path: x.key, count: x.count })),
    topRules: topOf(ruleCount).map((x) => ({ rule: x.key, count: x.count })),
    byAgent,
  };
}

// ── ★ 审计：记录不能含凭证 ────────────────────────────

/**
 * 检查一条违规记录是否含"看起来像凭证"的内容。
 *
 * 〔用途〕**写入前的自检**。违规日志会被贴到会话里、进日志文件，
 * 一旦含凭证明文，审计本身就成了泄漏源。
 *
 * 〔局限〕它靠模式匹配，不是真正的凭证识别。
 * 它是"明显错误的兜底"，不是"安全保证"。
 */
export function looksLikeSecret(text: string): boolean {
  /*
   * 常见凭证形态：
   *   · sk-...           （OpenAI / Anthropic / DeepSeek）
   *   · ghp_ / gho_ ...  （GitHub）
   *   · AKIA...          （AWS access key id）
   *   · 长十六进制串     （密钥）
   */
  if (/(?:^|\W)sk-[A-Za-z0-9_-]{16,}/.test(text)) return true;
  if (/(?:^|\W)gh[pousr]_[A-Za-z0-9]{20,}/.test(text)) return true;
  if (/(?:^|\W)AKIA[0-9A-Z]{16}/.test(text)) return true;
  // 32+ 位连续十六进制（像 hash/key）
  if (/[0-9a-f]{32,}/i.test(text)) return true;
  return false;
}
