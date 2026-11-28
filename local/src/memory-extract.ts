/**
 * Phase 1 抽取（阶段 E2）：情景 → 结构化候选。
 *
 * 依据：记忆设计 §1.6.4（抽取契约）、§1.6.5（防护三条线）、§1.6.6（SHY）
 *
 * ── 这一步最容易做坏 ────────────────────────────────
 *
 * 文档原话：
 *   「常见的失败是让模型'总结一下今天学了什么'，得到一堆不可证伪的空话
 *    （"要注意细节""沟通很重要"）。这种记忆比没有更糟——它会占据索引位置
 *    却提供不了任何指导。」
 *
 * 所以抽取必须是**有约束的结构化产出**，而且三条准入规则任一不满足就丢弃：
 *
 *   ① 必须可证伪 —— `falsifiable` 非空且不是同义反复
 *   ② 必须引用原始证据 —— `evidence` 非空、每条可解析
 *   ③ 必须具体 —— `claim` 里含可识别的对象（文件、字段、人、流程）
 *
 * ── 允许空手而归 ────────────────────────────────────
 *
 * 文档：**「'今天没学到什么' 比 '硬编一条规律' 好得多。」**
 * 这条必须写进抽取协议，否则模型会为凑数而编造。
 * 所以 `extract()` 返回空数组是**正常成功**，不是失败。
 *
 * ── 结构决定 ────────────────────────────────────────
 *
 * 本文件**不调模型**。它只做两件事：
 *   · 定义"候选长什么样"（`MemoryCandidate`）
 *   · 严格审查候选（`admit()`）——准入规则、证据完整性、三分法归属
 *
 * 调模型产生候选是 E3 的接线。把"生成"和"审查"分开，是因为
 * **审查必须能被单独测试**：模型再聪明也会产出空话，
 * 而空话必须被代码挡住，不能靠提示词祈祷。
 */

import type { MemoryLayer, MemoryScope } from './memory-ledger.js';

// ── 证据 ────────────────────────────────────────────

/**
 * 结构化证据引用（记忆 §1.6.4）。
 *
 * 〔为什么不能是裸 seq〕文档列了四个问题：
 *   · 跨会话不唯一 —— `seq 12` 在 q1 和 q2 是不同消息 → 带 conversationId
 *   · 压缩后可能被遮蔽 —— 带 messageHash 可校验原文
 *   · 迁移/重建后 seq 可能变 —— messageHash 是内容身份
 *   · 证据被删就悬空 —— 带 excerpt 留存快照
 */
export interface MessageEvidence {
  kind: 'message';
  conversationId: string;
  seq: number;
  /** 内容哈希，不随序号变。 */
  messageHash: string;
  /** 原文快照——即使原文被删，仍能证明"我当时看到的是这句"。 */
  excerpt: string;
}

export interface TaskEvidence {
  kind: 'task_result';
  taskId: string;
  outcome: 'accepted' | 'rejected' | 'completed' | 'declined';
}

export interface WakeEvidence {
  kind: 'wake';
  agentId: string;
  seq: number | null;
  decision: string;
}

export type Evidence = MessageEvidence | TaskEvidence | WakeEvidence;

/** 证据的可解析状态（记忆 §1.6.4）。 */
export type EvidenceState = 'LIVE' | 'EXCERPT_ONLY' | 'BROKEN';

/**
 * 判断一条证据现在处于什么状态。
 *
 * `BROKEN` **应该是零**——出现就说明删除闸门有 bug（文档：这是自检点）。
 */
export function evidenceState(
  evidence: Evidence,
  isMessageLive: (conversationId: string, seq: number, hash: string) => boolean,
): EvidenceState {
  if (evidence.kind !== 'message') return 'LIVE'; // 任务/唤醒记录不会被删
  if (isMessageLive(evidence.conversationId, evidence.seq, evidence.messageHash)) {
    return 'LIVE';
  }
  return evidence.excerpt.trim() === '' ? 'BROKEN' : 'EXCERPT_ONLY';
}

// ── 候选 ────────────────────────────────────────────

/** 三分法归属（与设计文档的 `preference/` `rule/` `self/` 对应）。 */
export type MemoryCategory = 'preference' | 'rule' | 'self';

export interface MemoryCandidate {
  category: MemoryCategory;
  /** 一句话断言——必须能被判真假。 */
  claim: string;
  /** ★ 怎么证明它是假的。空 = 不可证伪 = 直接丢弃。 */
  falsifiable: string;
  layer: MemoryLayer;
  scope: MemoryScope;
  scopeRef: string;
  evidence: Evidence[];
  /** 意外程度 0..1。越高越该重放（记忆 §1.6.4）。 */
  surprise: number;
  confidence: number;
  importance: number;
  /**
   * `self` 类必填的四段（来自 codex 的 failure shield 结构）。
   *
   * 文档 §17 #34 否决"自由形式总结今日所学"，理由是会产出不可证伪的空话。
   * codex 的解法是把失败教训压成 `symptom→cause→fix→verification→stop`——
   * 「我这个人做事谨慎」填不进这四段，于是天然被挡在外面。
   */
  selfShield?: {
    symptom: string;
    cause: string;
    fix: string;
    verification: string;
    stopRule: string;
  };
  /** `preference` 类必填：用户原话（保留措辞才可审计）。 */
  userQuote?: string;
}

// ── 审查结果 ────────────────────────────────────────

export type RejectCode =
  /** claim 为空或是一条空话。 */
  | 'UNFALSIFIABLE'
  /** falsifiable 为空。 */
  | 'NO_FALSIFIABLE'
  /** falsifiable 与 claim 是同义反复。 */
  | 'TAUTOLOGY'
  /** 没有证据。 */
  | 'NO_EVIDENCE'
  /** 证据里有 BROKEN（连 excerpt 都没有）。 */
  | 'BROKEN_EVIDENCE'
  /** claim 太笼统，没有可识别的对象。 */
  | 'TOO_VAGUE'
  /** `self` 缺 failure shield 五段。 */
  | 'NO_SELF_SHIELD'
  /** `preference` 缺用户原话。 */
  | 'NO_USER_QUOTE';

export interface Rejection {
  code: RejectCode;
  message: string;
}

export interface AdmitResult {
  admitted: MemoryCandidate[];
  rejected: Array<{ candidate: MemoryCandidate; rejection: Rejection }>;
}

/**
 * 空话黑名单（记忆 §1.6.4 的举例 + 常见变体）。
 *
 * 〔为什么用黑名单而不是白名单〕因为空话是开放的，规律是封闭的。
 * 黑名单挡不住所有空话，但它能把最典型的挡在外面，
 * 且**每次新增一条空话样本时，这里是明确的落点**。
 */
const VAGUE_PATTERNS = [
  /要注意细节/,
  /沟通很重要/,
  /要认真/,
  /要仔细/,
  /多检查/,
  /保持谨慎/,
  /及时沟通/,
  /注意边界/,
  /^要/,
  /^应该更/,
  /^需要注意/,
];

/**
 * `claim` 里是否含可识别的对象（记忆 §1.6.4 规则③）。
 *
 * 可识别对象 = 文件/字段/人/流程/具体动作名。判据：
 *   · 含反引号或英文标识符（文件名、函数名、字段名）
 *   · 含数字（阈值、行号、次数）
 *   · 含具体的动词+宾语结构（"退回""拒绝""认领"）
 */
function hasConcreteObject(claim: string): boolean {
  if (/`[^`]+`/.test(claim)) return true; // 反引号包裹的标识符
  if (/[A-Za-z_][A-Za-z0-9_.]{2,}/.test(claim)) return true; // 英文标识符
  if (/\d/.test(claim)) return true; // 数字

  /**
   * 具体对象词表。
   *
   * 〔为什么分成四组〕第一版只收了技术词汇（文件/字段/函数），
   * 结果把「对外发函前必须先列出缺少的要件清单再问人」判成了空话——
   * 但这句话有明确的动作（发函、问人）、对象（要件清单）和时序（先…再…）。
   * **用户偏好天然是流程性的**，只认技术词会把最有价值的一类记忆挡掉。
   *
   * 四组分别对应：技术对象 / 业务对象 / 动作 / 流程时序词。
   */
  const technical = [
    '字段', '文件', '函数', '接口', '参数', '测试', '编译', '报错', '日志',
    '配置', '索引', '缓存', '任务板', '提交', '回滚', '版本', '分支', '类型',
    '消息', '会话', '工位', '记忆', '唤醒',
  ];
  const business = [
    '验收单', '金额', '合同', '订单', '账期', '账单', '欠款', '逾期', '发票',
    '签名', '盖章', '客户', '收款', '催款', '发函', '法务', '审计', '要件',
  ];
  const actions = [
    '退回', '拒绝', '认领', '完成', '要求', '禁止', '允许', '必须', '先问',
    '报告', '核对', '列出', '补齐', '通知', '上报', '征得', '问人',
  ];
  const flow = ['先', '再', '之后', '之前', '才'];

  const all = [...technical, ...business, ...actions, ...flow];
  return all.some((w) => claim.includes(w));
}

/** 判断 falsifiable 是不是 claim 的同义反复。 */
function isTautology(claim: string, falsifiable: string): boolean {
  const norm = (s: string): string => s.replace(/[\s，。、；：「」"'`]/g, '');
  const c = norm(claim);
  const f = norm(falsifiable);
  if (f === '') return true;
  // 完全相同
  if (c === f) return true;
  // falsifiable 只是把 claim 原样包了一句"如果不成立则为假"
  if (f.includes(c) && /为假|不成立|则本条为假/.test(f)) return true;
  // 太短（< 8 字符）几乎都是敷衍
  if (f.length < 8) return true;
  return false;
}

/**
 * 审查一条候选。
 *
 * **这是本阶段的实质内容**：模型可以产出任何东西，
 * 但只有通过这里才能进账本。
 */
export function reviewCandidate(
  candidate: MemoryCandidate,
  isMessageLive: (conversationId: string, seq: number, hash: string) => boolean,
): Rejection | null {
  const claim = candidate.claim.trim();

  // 规则③：必须具体
  if (claim === '') return { code: 'TOO_VAGUE', message: 'claim 为空' };
  if (VAGUE_PATTERNS.some((re) => re.test(claim))) {
    return { code: 'TOO_VAGUE', message: `claim 是空话：${claim}` };
  }
  if (!hasConcreteObject(claim)) {
    return {
      code: 'TOO_VAGUE',
      message: `claim 里没有可识别的对象（文件/字段/人/流程）：${claim}`,
    };
  }

  // 规则①：必须可证伪
  const falsifiable = candidate.falsifiable.trim();
  if (falsifiable === '') {
    return { code: 'NO_FALSIFIABLE', message: 'falsifiable 为空——不可证伪的规律无法被推翻' };
  }
  if (isTautology(claim, falsifiable)) {
    return {
      code: 'TAUTOLOGY',
      message: 'falsifiable 是 claim 的同义反复，等于没给证伪条件',
    };
  }

  // 规则②：必须引用原始证据
  if (candidate.evidence.length === 0) {
    return { code: 'NO_EVIDENCE', message: '没有证据——记忆不能凭空生长' };
  }
  for (const e of candidate.evidence) {
    if (evidenceState(e, isMessageLive) === 'BROKEN') {
      return {
        code: 'BROKEN_EVIDENCE',
        message: `证据 ${JSON.stringify(e).slice(0, 60)} 既不在原文里也没有 excerpt`,
      };
    }
  }

  // 三分法各自的额外要求
  if (candidate.category === 'self') {
    if (candidate.selfShield === undefined) {
      return {
        code: 'NO_SELF_SHIELD',
        message: 'self 类必须有 symptom→cause→fix→verification→stop 五段',
      };
    }
    const shield = candidate.selfShield;
    for (const [name, value] of Object.entries(shield)) {
      if (typeof value !== 'string' || value.trim() === '') {
        return {
          code: 'NO_SELF_SHIELD',
          message: `selfShield.${name} 不能为空——填不满五段就不是认知，是印象`,
        };
      }
    }
  }
  if (candidate.category === 'preference') {
    if (candidate.userQuote === undefined || candidate.userQuote.trim() === '') {
      return {
        code: 'NO_USER_QUOTE',
        message: 'preference 必须保留用户原话（否则不可审计）',
      };
    }
  }

  // 置信度：候选是"待验证"的，不能自带高置信
  if (candidate.confidence > 0.5) {
    return {
      code: 'UNFALSIFIABLE',
      message: `候选的 confidence 不能超过 0.5（收到 ${candidate.confidence}）——置信度只来自确认`,
    };
  }

  return null;
}

/**
 * 批量审查。
 *
 * **返回空 admitted 是合法结果**（文档：允许空手而归）。
 */
export function admit(
  candidates: readonly MemoryCandidate[],
  isMessageLive: (conversationId: string, seq: number, hash: string) => boolean,
): AdmitResult {
  const admitted: MemoryCandidate[] = [];
  const rejected: AdmitResult['rejected'] = [];
  for (const candidate of candidates) {
    const rejection = reviewCandidate(candidate, isMessageLive);
    if (rejection === null) admitted.push(candidate);
    else rejected.push({ candidate, rejection });
  }
  return { admitted, rejected };
}

// ── N2：重放筛选（记忆 §1.6.3 / §1.6.4）────────────────

/**
 * 按 `surprise` 排序，取值得重放的。
 *
 * 文档的优先级表：
 *   我以为会成功但失败了 / 被人类纠正  → 高（最先）
 *   反复被问同一个问题                → 中
 *   顺利完成、无意外                  → 低（可能不重放）
 *
 * 〔为什么这是独立一步〕文档 §1.6.3：给 60 条打分和从 20 条提炼是两种调用，
 * 前者便宜、后者贵。分开才能把贵的那次用在筛过的集合上。
 */
export function selectReplay(
  candidates: readonly MemoryCandidate[],
  options: { limit?: number; minSurprise?: number } = {},
): MemoryCandidate[] {
  const minSurprise = options.minSurprise ?? 0;
  const eligible = candidates.filter((c) => c.surprise >= minSurprise);
  eligible.sort((a, b) => b.surprise - a.surprise);
  return options.limit === undefined ? eligible : eligible.slice(0, options.limit);
}

/**
 * 把候选转成账本条目所需的字段（供 E3 调用 `addMemory`）。
 *
 * 〔为什么单独一个函数〕因为"候选"是抽取产物的形状，
 * "账本条目"是状态机的形状。两者的字段名不同（claim vs canonicalText），
 * 转换点集中在一处，改形状时只改这里。
 */
export function toLedgerInput(candidate: MemoryCandidate): {
  key: string;
  layer: MemoryLayer;
  scope: MemoryScope;
  scopeRef: string;
  canonicalText: string;
  evidence: string;
  importance: number;
  confidence: number;
} {
  const slug = candidate.claim
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return {
    key: `${candidate.layer.toLowerCase()}:${candidate.category}:${slug}`,
    layer: candidate.layer,
    scope: candidate.scope,
    scopeRef: candidate.scopeRef,
    canonicalText: candidate.claim,
    // 证据压成一行文本，供人审计；结构化原件留在详情文件里（E3）
    evidence: candidate.evidence
      .map((e) =>
        e.kind === 'message'
          ? `${e.conversationId}#${e.seq}: ${e.excerpt}`
          : e.kind === 'task_result'
            ? `task ${e.taskId} ${e.outcome}`
            : `wake ${e.agentId} seq=${e.seq ?? '-'} ${e.decision}`,
      )
      .join(' | '),
    importance: candidate.importance,
    // 候选进账本时一律低置信——硬规则②
    confidence: Math.min(0.5, candidate.confidence),
  };
}
