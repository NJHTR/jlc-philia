/**
 * 审批（§17 第 9 步，设计 §10.3 / §10.4）。
 *
 * ══════════════════════════════════════════════════
 * 四态，不是布尔
 * ══════════════════════════════════════════════════
 *
 * ```ts
 * allow | deny | timeout | unavailable
 * ```
 *
 * 〔为什么不能是布尔〕被否决设计 **#45**：
 * "审批结果用布尔 → 错。'不能做'和'要问一下'是两件事。"
 *
 * 〔为什么 timeout / unavailable 必须按 deny〕被否决设计 **#46**：
 * "审批不可用时放行 → 错。**'没人管'不等于'允许'**。"
 *
 * 这是 **fail-closed**：放行会让一次审批系统故障变成一次越权。
 *
 * ══════════════════════════════════════════════════
 * ★★ auto-review 的权力边界
 * ══════════════════════════════════════════════════
 *
 * codex 的 `auto_review` 描述是：
 * > a carefully prompted subagent ... apply a risk-based decision framework
 *
 * 照抄会得到一个 **"AI 批准 AI" 的回路**。
 *
 * 我们限制它：**auto-review 只能做两件事之一**
 *   ① 快速放行**低风险**
 *   ② 把**高风险升级给人**
 *
 * 它**不能代替人**做高风险决定。
 *
 * ══════════════════════════════════════════════════
 * 审批必须落盘（§10.5）
 * ══════════════════════════════════════════════════
 *
 * 事后要能回答 "**谁批准了这条命令**"。
 * 所以每次审批都要有一条记录（含被拒的）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ── 四态结局 ────────────────────────────────────────

/** 审批方标识。 */
export type ApproverId = string;

/**
 * 审批结局。
 *
 * 〔`at` 为什么用 ISO 字符串而不是 Date〕
 * 要落盘成 NDJSON，字符串便于序列化与比较，也不受时区影响。
 */
export type ApprovalOutcome =
  | { kind: 'allow'; by: ApproverId; at: string }
  | { kind: 'deny'; by: ApproverId; reason: string; at: string }
  | { kind: 'timeout'; afterMs: number }
  | { kind: 'unavailable'; why: string };

/**
 * 结局折算成"能不能执行"。
 *
 * 〔★ 这就是 fail-closed 的落点〕
 * 只有 `allow` 放行；其余三种全部拒绝。
 */
export function isApproved(outcome: ApprovalOutcome): boolean {
  return outcome.kind === 'allow';
}

/**
 * 拒绝理由（给模型看的）。
 *
 * 〔为什么要区分这几种说法〕
 * 模型需要知道"下次怎么做才对"：
 *   · deny        → 换方案，不要再试这条
 *   · timeout     → 审批方没响应，可以稍后再试
 *   · unavailable → 审批通道不存在，重试没用
 */
export function denialReason(outcome: ApprovalOutcome): string {
  switch (outcome.kind) {
    case 'allow':
      return '';
    case 'deny':
      return `审批被拒（${outcome.by}）：${outcome.reason}`;
    case 'timeout':
      return `审批超时（${outcome.afterMs} ms 无响应）—— 按拒绝处理`;
    case 'unavailable':
      return `审批通道不可用（${outcome.why}）—— 按拒绝处理，重试无效`;
  }
}

// ── 路由 ────────────────────────────────────────────

/** 审批方。 */
export type ApprovalReviewer =
  | { kind: 'user'; userId: string }
  | { kind: 'auto-review'; agentId: string };

/** 风险等级 —— 决定路由与 auto-review 的权力。 */
export type RiskLevel = 'low' | 'high';

/** 路由输入。 */
export interface RouteInput {
  /** 动作大类。 */
  action: 'write-file' | 'run-command' | 'other';
  /** 是否命中 denyWrite 规则。 */
  hitsDenyRule?: boolean;
  /** 命令是否在白名单内。 */
  commandAllowed?: boolean;
  /** 是否需要更宽的模式（升权）。 */
  needsEscalation?: boolean;
  /** 目标模式（升权时给）。 */
  targetMode?: string;
}

export interface RouteDecision {
  reviewer: ApprovalReviewer;
  risk: RiskLevel;
  /** 为什么这么判 —— 进 trace。 */
  reason: string;
}

/**
 * ★★ 判定风险等级。
 *
 * 〔为什么风险先于路由〕
 * 路由是"找谁批"，风险是"该不该让 auto-review 批"。
 * 先算风险再路由，才能保证高风险永远到人手里。
 */
export function assessRisk(input: RouteInput): { risk: RiskLevel; reason: string } {
  // 命中 denyWrite：高风险（默认拒绝）
  if (input.hitsDenyRule === true) {
    return { risk: 'high', reason: '命中禁写规则' };
  }

  // 升到 danger-full-access：高风险
  if (input.needsEscalation === true && input.targetMode === 'danger-full-access') {
    return { risk: 'high', reason: '升权到 danger-full-access（无沙箱运行）' };
  }

  // 命令不在白名单：高风险
  if (input.action === 'run-command' && input.commandAllowed === false) {
    return { risk: 'high', reason: '命令不在白名单' };
  }

  // 任何升权：高风险（升权本身就是危险信号）
  if (input.needsEscalation === true) {
    return { risk: 'high', reason: '需要升权' };
  }

  // 其余低风险
  return { risk: 'low', reason: '白名单/非敏感路径' };
}

/**
 * ★★ 路由：低风险给 auto-review，高风险给人。
 *
 * 〔为什么高风险必须给人〕
 * auto-review 是子 agent —— 让它批准高风险等于"AI 批准 AI"。
 * 它只能：① 快速放行低风险 ② 升级给人。
 */
export function routeApproval(
  input: RouteInput,
  cfg: {
    userId: string;
    /** 自动审查者；不给表示没有 auto-review 能力。 */
    autoReviewerAgentId?: string;
  },
): RouteDecision {
  const { risk, reason } = assessRisk(input);

  /*
   * 〔为什么高风险强制 user，即使配了 autoReviewer〕
   * 这是本设计对 codex 的**刻意收窄**。
   * 照抄 codex 会让高风险也走 auto_review。
   */
  if (risk === 'high') {
    return {
      reviewer: { kind: 'user', userId: cfg.userId },
      risk,
      reason,
    };
  }

  /*
   * 低风险：有 auto-reviewer 就用它，否则给人。
   * 〔为什么不强行要求 auto-reviewer〕没有它时退回给人是安全的。
   */
  if (cfg.autoReviewerAgentId !== undefined) {
    return {
      reviewer: { kind: 'auto-review', agentId: cfg.autoReviewerAgentId },
      risk,
      reason,
    };
  }

  return {
    reviewer: { kind: 'user', userId: cfg.userId },
    risk,
    reason,
  };
}

// ── ★ auto-review 的裁决能力 ─────────────────────────

/**
 * auto-review 能给出的裁决。
 *
 * 〔为什么只有这两种〕它要么放行低风险，要么升级给人。
 * **没有 "拒绝" 这个选项** —— 因为"拒绝"也是裁决，
 * 而 auto-review 不该替人做否定判断（它可能误杀）。
 * 拿不准就升级。
 */
export type AutoReviewVerdict =
  | { kind: 'allow'; reason: string }
  | { kind: 'escalate'; reason: string };

/**
 * ★★ 校验 auto-review 的裁决是否越权。
 *
 * 〔为什么要这个函数〕即使实现里写了"高风险也 allow"，
 * 这一层必须把它挡回去 —— **在类型外的运行时兜底**。
 *
 * 返回 null 表示合法；返回字符串表示越权原因。
 */
export function checkAutoReviewAuthority(
  risk: RiskLevel,
  verdict: AutoReviewVerdict,
): string | null {
  if (risk === 'high' && verdict.kind === 'allow') {
    return (
      'auto-review 不得放行高风险动作 —— 它只能放行低风险或升级给人。' +
      '（理由：「没人管」不等于「允许」；AI 不能批准 AI 的高风险决定）'
    );
  }
  return null;
}

/**
 * 把 auto-review 的裁决转换成审批结局。
 *
 * 〔escalate 怎么表示〕它不是结局，而是"需要人"的信号 ——
 * 返回 `null` 表示调用方应转给人。
 */
export function autoReviewToOutcome(
  risk: RiskLevel,
  verdict: AutoReviewVerdict,
  ctx: { agentId: string; at: string },
): ApprovalOutcome | null {
  const violation = checkAutoReviewAuthority(risk, verdict);
  if (violation !== null) {
    /*
     * 〔为什么越权时返回 unavailable 而不是 allow〕
     * fail-closed。实现出错时不能"顺手放行"。
     */
    return { kind: 'unavailable', why: violation };
  }
  if (verdict.kind === 'allow') {
    return { kind: 'allow', by: `auto-review:${ctx.agentId}`, at: ctx.at };
  }
  // escalate → 给人，这一层不产生结局
  return null;
}

// ── ★ 审批记录（落盘，§10.5） ─────────────────────────

/** 一条审批记录。 */
export interface ApprovalRecord {
  /** 单调序号（诊断与排序用）。 */
  seq: number;
  /** ISO 时间。 */
  ts: string;
  agentId: string;
  conversationId?: string;
  tool: string;
  /** 命令 argv（若是 run_command）。 */
  argv?: readonly string[];
  /** 请求的模式。 */
  requestedMode?: string;
  justification?: string;
  /** 路由给谁。 */
  reviewer: string;
  risk: RiskLevel;
  /** 结局。 */
  outcome: ApprovalOutcome['kind'];
  /** 批准/拒绝者的标识。 */
  by?: string;
  reason?: string;
}

/**
 * 审批记录器。
 *
 * 〔为什么在内存里而不在这里写文件〕
 * 本模块是纯逻辑，写文件属于存储层。但**接口在这里定义**，
 * 这样"必须落盘"这件事在类型上可见。
 */
export interface ApprovalSink {
  record(entry: Omit<ApprovalRecord, 'seq'>): void;
}

/**
 * 内存 sink（测试与"没有持久化时的降级"用）。
 *
 * 〔为什么不直接跳过记录〕即使没有持久化，也必须留痕 ——
 * 否则"谁批准了这条命令"永远无法回答。
 */
export class MemoryApprovalSink implements ApprovalSink {
  private readonly entries: ApprovalRecord[] = [];
  private nextSeq = 1;

  record(entry: Omit<ApprovalRecord, 'seq'>): void {
    this.entries.push({ seq: this.nextSeq, ...entry });
    this.nextSeq += 1;
  }

  all(): readonly ApprovalRecord[] {
    return this.entries;
  }

  get size(): number {
    return this.entries.length;
  }
}

/**
 * 文件实现（NDJSON，追加写）。
 *
 * 〔为什么 NDJSON 追加而不是 JSON 数组〕与 violation.ts 一致：
 * ① 追加写 O(1) ② 尾部损坏不毁前文 ③ 可直接 grep / tail -f
 *
 * 〔为什么用 appendFileSync〕审批记录是"必须留痕"的事实，
 * 不能因为进程退出而丢失。同步写在审批路径上频率低，可接受。
 */
export class FileApprovalSink implements ApprovalSink {
  private readonly path: string;
  private nextSeq = 1;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.nextSeq = countLines(path) + 1;
  }

  record(entry: Omit<ApprovalRecord, 'seq'>): void {
    const line = JSON.stringify({ seq: this.nextSeq, ...entry });
    appendFileSync(this.path, line + '\n', 'utf8');
    this.nextSeq += 1;
  }

  /** 读回全部（测试与诊断用）。 */
  readAll(): readonly ApprovalRecord[] {
    if (!existsSync(this.path)) return [];
    const raw = readFileSync(this.path, 'utf8');
    const out: ApprovalRecord[] = [];
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        out.push(JSON.parse(line) as ApprovalRecord);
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

function countLines(path: string): number {
  if (!existsSync(path)) return 0;
  const raw = readFileSync(path, 'utf8');
  let n = 0;
  for (const line of raw.split('\n')) if (line.trim() !== '') n += 1;
  return n;
}

// ── ★★ 统一的"要不要执行"判定 ────────────────────────

export type GateResult =
  /** 放行。 */
  | { kind: 'allow'; by: ApproverId; auto: boolean }
  /** 拒绝（含超时/不可用）。 */
  | { kind: 'deny'; code: 'approval-denied' | 'approval-timeout' | 'approval-unavailable'; reason: string }
  /** 需要转给人（auto-review 升级）。 */
  | { kind: 'escalate-to-user'; reason: string };

/**
 * ★★ 审批闸门（§10.3 的落地）。
 *
 * 〔为什么这个函数存在〕
 * 把"风险判定 → 路由 → 裁决 → fail-closed"串成一条路径，
 * 调用方只需问一个问题：**能不能执行**。
 *
 * 返回 `deny` 的三种情况**全部按拒绝处理** —— 这是 fail-closed。
 */
export function gate(
  input: RouteInput,
  cfg: {
    userId: string;
    autoReviewerAgentId?: string;
    /** 若路由给 auto-review，这里给它的裁决；不给表示它没响应。 */
    autoReviewVerdict?: AutoReviewVerdict;
    /** 若路由给人，这里给人的结局；不给表示人没响应。 */
    userOutcome?: ApprovalOutcome;
    at?: string;
  },
): GateResult {
  const decision = routeApproval(input, cfg);
  const at = cfg.at ?? new Date().toISOString();

  if (decision.reviewer.kind === 'auto-review') {
    // 没有裁决 = auto-review 没响应 → fail-closed 的 unavailable
    if (cfg.autoReviewVerdict === undefined) {
      return {
        kind: 'deny',
        code: 'approval-unavailable',
        reason: '审批通道不可用（auto-review 没有给出裁决）—— 按拒绝处理，重试无效',
      };
    }

    const outcome = autoReviewToOutcome(decision.risk, cfg.autoReviewVerdict, {
      agentId: decision.reviewer.agentId,
      at,
    });

    if (outcome === null) {
      // escalate：转给人
      return { kind: 'escalate-to-user', reason: cfg.autoReviewVerdict.reason };
    }

    if (outcome.kind === 'allow') {
      return { kind: 'allow', by: outcome.by, auto: true };
    }
    return {
      kind: 'deny',
      code: 'approval-unavailable',
      reason: denialReason(outcome),
    };
  }

  // 路由给人：没有结局 = 人没响应
  if (cfg.userOutcome === undefined) {
    return {
      kind: 'deny',
      code: 'approval-unavailable',
      reason: '审批通道不可用（人没有给出结局）—— 按拒绝处理，重试无效',
    };
  }

  switch (cfg.userOutcome.kind) {
    case 'allow':
      return { kind: 'allow', by: cfg.userOutcome.by, auto: false };
    case 'deny':
      return {
        kind: 'deny',
        code: 'approval-denied',
        reason: denialReason(cfg.userOutcome),
      };
    case 'timeout':
      return {
        kind: 'deny',
        code: 'approval-timeout',
        reason: denialReason(cfg.userOutcome),
      };
    case 'unavailable':
      return {
        kind: 'deny',
        code: 'approval-unavailable',
        reason: denialReason(cfg.userOutcome),
      };
  }
}
