/**
 * 记忆管道的两个阶段：脱敏 → 巩固。
 *
 * 〔为什么需要它 —— 与既有 6 个 memory 模块的关系〕
 * 我方已有 memory-ledger / extract / consolidate / decay / sleep / extract-run
 * （合计约 2,479 行）。本轮**不重写**它们，只补两件缺的事：
 *
 *   ① **脱敏**（A31）：写入记忆前过滤敏感内容。
 *      既有 ledger 直接接受 canonicalText，没有脱敏环节。
 *
 *   ② **产物校验**（A33）：巩固后的记忆要满足什么形状。
 *      既有 consolidate 会写，但没有「写完校验」。
 *
 * 〔A30 引用溯源：如实说明〕
 * 实测既有 `MemoryProvenance`（memory-ledger.ts:59）已经有
 * `from` / `via` / `at` / `confidence`，`MemoryEntry` 还有
 * `evidence` / `evidenceKeys` / `reproductionCount`（:82-101）。
 * **溯源基础已具备** —— 本轮不重做，只是在新管道里**要求**它们非空。
 *
 * 〔源码依据〕
 *   codex:codex-rs/memories/write/src/phase1.rs:1
 *     阶段一：从 rollout 读历史 + `sanitize_response_item_for_memories`（脱敏）
 *     + `output_schema`（结构化输出校验）。
 *
 *   codex:codex-rs/memories/write/src/phase2.rs:1
 *     阶段二：`SpawnedConsolidationAgent`（巩固 Agent）+ `MemoryWorkspaceLock`
 *     + `validate_consolidation_artifacts_for_version`（产物校验）+ workspace diff。
 *
 *   codex:codex-rs/memories/read/src/citations.rs:1
 *     记忆引用/溯源。
 */

import type { MemoryEntry, MemoryLayer, MemoryProvenance } from './memory-ledger.js';

// ── A31 脱敏 ──────────────────────────────────────

/** 脱敏规则。 */
export interface RedactionRule {
  /** 规则名（留痕用：要知道是什么被脱掉了）。 */
  name: string;
  /** 匹配什么。 */
  pattern: RegExp;
  /** 替换成什么（默认 `[已脱敏:名字]`）。 */
  replacement?: string;
}

/**
 * 默认脱敏规则集。
 *
 * 〔为什么是这几类〕
 * 记忆会长期保存并进入模型上下文 —— 一旦写进去就很难彻底清除
 * （判据 6 要求留痕，删除会破坏留痕）。所以**写入时**就要挡住这些。
 *
 * 〔为什么用正则而不是结构化识别〕
 * 记忆文本是自然语言。结构化识别做不到，正则是能落地的最优解。
 * 代价是可能误伤 —— 所以每条规则的名字会记进留痕，误伤可追。
 */
export const DEFAULT_REDACTION_RULES: readonly RedactionRule[] = [
  {
    /* 常见密钥前缀：sk- / ghp_ / AKIA / xoxb- 等 */
    name: 'api-key',
    pattern: /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
  },
  {
    /* Bearer / Basic 之后的凭证 */
    name: 'auth-header',
    pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  },
  {
    /* 邮箱 */
    name: 'email',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    /* 中国大陆手机号 */
    name: 'phone-cn',
    pattern: /\b1[3-9]\d{9}\b/g,
  },
  {
    /*
     * 长数字串（银行卡 / 身份证）。
     *
     * 〔为什么是 16-19 位〕银行卡 16-19 位，身份证 18 位。
     * 少于 16 位会误伤订单号、时间戳。
     */
    name: 'long-number',
    pattern: /\b\d{16,19}\b/g,
  },
  {
    /* 形如 password=xxx / token: xxx 的键值 */
    name: 'secret-assignment',
    pattern: /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*[^\s,;]{6,}/gi,
  },
];

/** 一次脱敏的结果。 */
export interface RedactionResult {
  /** 脱敏后的文本。 */
  text: string;
  /** 命中的规则名（去重，按出现顺序）。 */
  hits: readonly string[];
}

/**
 * 脱敏。
 *
 * 〔为什么返回命中的规则名而不是布尔〕
 * 判据 6：要知道**什么被脱掉了**。只说「脱敏过了」无法回答
 * 「我的记忆为什么少了这段」。规则名让这件事可追。
 *
 * @param rules 规则集；不给用默认集。
 */
export function redact(
  text: string,
  rules: readonly RedactionRule[] = DEFAULT_REDACTION_RULES,
): RedactionResult {
  let out = text;
  const hits: string[] = [];

  for (const rule of rules) {
    /*
     * 〔为什么要重置 lastIndex〕规则里的正则带 `g` 标志，
     * 复用同一个 RegExp 对象时 lastIndex 会残留 —— 这是经典陷阱。
     * 用 test 探测，再 replace。
     */
    rule.pattern.lastIndex = 0;
    if (!rule.pattern.test(out)) continue;
    hits.push(rule.name);
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, rule.replacement ?? `[已脱敏:${rule.name}]`);
  }

  return { text: out, hits };
}

// ── 阶段一：抽取 ──────────────────────────────────

/** 阶段一的输入项（一条待处理的原始记录）。 */
export interface StageOneItem {
  /** 原始文本。 */
  text: string;
  /** 来源身份（agentId / actorId / 'self'）。 */
  from: string;
  /** 来源里的消息 seq（用于溯源）。 */
  seq?: number;
  /** 来源可信度（0-1）。 */
  confidence?: number;
}

/** 阶段一的产出项（结构化的候选记忆）。 */
export interface StageOneOutput {
  /** 规范表述。 */
  canonicalText: string;
  /** 归类。 */
  layer: MemoryLayer;
  /** 来源（已脱敏后仍保留来源身份）。 */
  provenance: MemoryProvenance;
  /** 证据摘要（含 seq）。 */
  evidence: string;
  /** 脱敏命中的规则（留痕）。 */
  redactionHits: readonly string[];
}

/**
 * ★ A28 阶段一：脱敏 + 结构化。
 *
 * 〔为什么脱敏在这一阶段而不是写入时〕
 * 阶段一是「原始记录 → 结构化候选」的转换点。
 * 在转换前脱敏，后续所有环节（巩固、入库、上上下文）都不会碰到明文。
 * 若在写入时才脱敏，巩固阶段就已经把明文读进来了。
 *
 * 〔为什么 stage-one 不调模型〕
 * codex 的阶段一会调模型生成摘要。我方保持**纯函数** ——
 * 分类与结构化由规则决定，模型调用留给阶段二（巩固）。
 *
 * 理由：纯函数可测、可重放（判据 8）。模型调用放进阶段二，
 * 那里本来就需要独立 Agent。
 *
 * @returns 产出项；空文本或脱敏后为空时返回 undefined（跳过）。
 */
export function stageOne(
  item: StageOneItem,
  options: { rules?: readonly RedactionRule[]; at?: string } = {},
): StageOneOutput | undefined {
  const raw = item.text.trim();
  if (raw === '') return undefined;

  const redacted = redact(raw, options.rules ?? DEFAULT_REDACTION_RULES);
  if (redacted.text.trim() === '') {
    /* 整条都是敏感内容 —— 跳过，但命中规则要能被查到 */
    return undefined;
  }

  return {
    canonicalText: redacted.text,
    layer: classify(redacted.text),
    provenance: {
      from: item.from,
      via: 'OBSERVED',
      at: options.at ?? new Date(0).toISOString(),
      confidence: item.confidence ?? 0.5,
    },
    evidence: item.seq === undefined
      ? `来自 ${item.from}`
      : `来自 ${item.from} 的 seq=${item.seq}`,
    redactionHits: redacted.hits,
  };
}

/**
 * 归类（规则，不调模型）。
 *
 * 〔为什么用规则而不是模型〕
 * 见 stageOne 的注释：纯函数可测可重放。归类错了可以改规则，
 * 而模型归类错了无法复现。
 *
 * 规则按「最具体的优先」排列。
 */
export function classify(text: string): MemoryLayer {
  /* 程序性：「怎么做」 */
  if (/(?:步骤|先.+再|流程|命令是|做法是|run\b|npm\b|git\b)/i.test(text)) {
    return 'PROCEDURAL';
  }
  /* 关系性：「谁和谁」 */
  if (/(?:负责|属于|合作|队友|owner|由.+做)/i.test(text)) {
    return 'RELATION';
  }
  /* 语义性：「是什么」—— 判定句 */
  if (/(?:是|为|等于|意味着|定义)/.test(text)) {
    return 'SEMANTIC';
  }
  /* 其余当情景 */
  return 'EPISODIC';
}

// ── 阶段二：巩固 + 产物校验 ────────────────────────

/**
 * ★ A33 巩固产物的约束。
 *
 * 〔为什么要有这一步〕
 * codex 用 `validate_consolidation_artifacts_for_version`。
 * 巩固由一个独立 Agent 完成 —— **它可能产出不合要求的记忆**
 * （空文本、缺溯源、置信度越界）。若不校验就入库，
 * 脏数据会永久留在账本里（判据 6 让删除很贵）。
 */
export interface ConsolidationViolation {
  /** 违反的规则名。 */
  rule: string;
  /** 哪条记忆。 */
  index: number;
  /** 说明。 */
  detail: string;
}

/**
 * 校验巩固产物。
 *
 * 四条规则：
 *   ① `canonicalText` 非空 —— 空的记忆没有意义
 *   ② `provenance.from` 非空 —— 不知道从哪来就无法追溯（A30）
 *   ③ `provenance.at` 是合法时间 —— 否则排序错乱
 *   ④ `confidence` 在 [0,1] —— 否则后续加权会失控
 *
 * @returns 违规列表；空表示通过。
 */
export function validateConsolidation(
  entries: readonly MemoryEntry[],
): readonly ConsolidationViolation[] {
  const out: ConsolidationViolation[] = [];

  entries.forEach((e, index) => {
    if (e.canonicalText.trim() === '') {
      out.push({ rule: 'empty-text', index, detail: '规范表述为空' });
    }
    if (e.provenance.from.trim() === '') {
      out.push({ rule: 'missing-provenance', index, detail: '缺来源（from 为空）' });
    }
    if (Number.isNaN(Date.parse(e.provenance.at))) {
      out.push({ rule: 'invalid-time', index, detail: `来源时间不是合法时间：${e.provenance.at}` });
    }
    if (!(e.confidence >= 0 && e.confidence <= 1)) {
      out.push({ rule: 'confidence-out-of-range', index, detail: `置信度越界：${e.confidence}` });
    }
  });

  return out;
}

/**
 * 巩固工作区的锁。
 *
 * 〔为什么单进程也需要锁〕
 * codex 用 `MemoryWorkspaceLock` 保护「巩固 Agent 独立工作区」。
 * 我方是单进程，但巩固可能是**异步的**（睡眠时跑）——
 * 两个巩固同时跑会互相覆盖彼此的工作区。
 *
 * 〔为什么是「拿不到就失败」而不是等待〕
 * 巩固不是紧急操作。拿不到锁说明已经有一次在跑 ——
 * 这一次直接跳过比排队更合理（下次睡眠还会跑）。
 */
export class ConsolidationLock {
  private held = false;
  private holder: string | undefined;

  /**
   * 尝试获取。
   * @returns 是否成功；失败时 `holder` 说明谁在持有。
   */
  tryAcquire(owner: string): { ok: true } | { ok: false; holder: string } {
    if (this.held) return { ok: false, holder: this.holder ?? '(未知)' };
    this.held = true;
    this.holder = owner;
    return { ok: true };
  }

  /** 释放（只有持有者能释放）。 */
  release(owner: string): boolean {
    if (!this.held || this.holder !== owner) return false;
    this.held = false;
    this.holder = undefined;
    return true;
  }

  /** 当前持有者（没有则 undefined）。 */
  current(): string | undefined {
    return this.holder;
  }
}

/**
 * 巩固的完整流程（拿锁 → 校验 → 释放）。
 *
 * 〔为什么用一个函数包住〕
 * 让「锁一定要释放」变成结构保证而不是调用方自觉。
 * 这正是 codex 用 RAII（`MemoryWorkspaceLock` 的 Drop）做的事。
 *
 * @param entries 巩固后的记忆
 * @param owner 本次巩固的身份
 * @param lock 锁
 * @returns 校验结果；拿不到锁时 `skipped: true`
 */
export function runConsolidationCheck(
  entries: readonly MemoryEntry[],
  owner: string,
  lock: ConsolidationLock,
): { skipped: false; violations: readonly ConsolidationViolation[] } | { skipped: true; holder: string } {
  const acquired = lock.tryAcquire(owner);
  if (!acquired.ok) return { skipped: true, holder: acquired.holder };

  try {
    return { skipped: false, violations: validateConsolidation(entries) };
  } finally {
    /* 无论校验是否抛错都要释放 */
    lock.release(owner);
  }
}
