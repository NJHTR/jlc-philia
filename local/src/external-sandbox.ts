/**
 * 沙箱策略的第 4 档：外部已隔离（ExternalSandbox）。
 *
 * 〔立场：这一档必须极小心〕
 * 「外部已经隔离好了」很容易被当成「不用检查」的借口 ——
 * 那会让 fail-closed 契约形同虚设。
 *
 * 本模块的核心判断：
 *   ExternalSandbox 改变的只是**谁来隔离**，不是**检查做不做**。
 *
 * 具体：
 *   · `confine` 不再包装命令（外面已隔离）——  这是区别
 *   · `mustFailClosed` 仍然生效                 ——  这不是区别
 *   · 权限闸门 / 审批 / 留痕仍然全部生效        ——  这不是区别
 *
 * 〔源码依据〕
 *   codex:codex-rs/protocol/src/protocol.rs:1285
 *     SandboxPolicy::ExternalSandbox —— 第 4 档。
 *
 *   四档各自的出处（都用完整格式，便于核验）：
 *     DangerFullAccess  → `codex:codex-rs/protocol/src/protocol.rs:1271`
 *     ReadOnly          → `codex:codex-rs/protocol/src/protocol.rs:1275`
 *     ExternalSandbox   → `codex:codex-rs/protocol/src/protocol.rs:1285`
 *     WorkspaceWrite    → `codex:codex-rs/protocol/src/protocol.rs:1294`
 *
 *   codex:codex-rs/core/src/sandboxing/mod.rs:1
 *     core 只准备沙箱请求，launcher 接管执行。
 *     —— 所以「外部执行器」本来就是这套体系的一部分：
 *        我方 `sandbox-seam` 也是只包 argv 不执行。
 */

import type { SandboxMode } from './sandbox-seam.js';

// ── 扩展的模式 ────────────────────────────────────

/**
 * 四档模式。
 *
 * 〔为什么不能直接改 SandboxMode〕
 * `SandboxMode` 定义在 sandbox-seam.ts:57，被 12 个模块 import。
 * 直接加第 4 档会改动它的每个 switch —— 而那些 switch 的
 * 穷尽性检查会全部报错。那是大范围改动，且容易漏。
 *
 * 〔那怎么办〕用叠加类型：`ExtendedSandboxMode = SandboxMode | 'external'`。
 * 既有代码继续用 `SandboxMode`（3 档），需要第 4 档的地方用扩展类型。
 * 这样「加第 4 档」是**纯增量**，不动既有 12 个消费方。
 */
export type ExtendedSandboxMode = SandboxMode | 'external';

/** 第 4 档的名字（与 codex 的 ExternalSandbox 对应）。 */
export const EXTERNAL_SANDBOX_MODE = 'external' as const;

// ── 隔离责任的归属 ────────────────────────────────

/**
 * 谁负责隔离。
 *
 * 〔为什么要有这个概念〕
 * 这是第 4 档与前三档的**唯一本质区别**：
 * 前三档由我方隔离，第 4 档由外部隔离。
 *
 * 把「谁来隔离」显式化之后，「检查做不做」就与它无关了 ——
 * 这正是本模块要立的规矩。
 */
export type IsolationOwner = 'self' | 'external';

/** 某档模式下，隔离由谁负责。 */
export function isolationOwner(mode: ExtendedSandboxMode): IsolationOwner {
  return mode === EXTERNAL_SANDBOX_MODE ? 'external' : 'self';
}

// ── 包装决策 ──────────────────────────────────────

/** `confine` 的决策。 */
export interface ConfineDecision {
  /** 是否需要包装命令。 */
  shouldConfine: boolean;
  /** 理由（留痕用）。 */
  reason: string;
  /**
   * ★ 是否仍然要检查（权限闸门、审批、留痕）。
   *
   * 〔为什么单独一个字段〕
   * 若只有 `shouldConfine`，调用方容易把「不包装」理解成「不检查」。
   * 显式分开之后，类型上就不可能混淆。
   *
   * **本模块里这个字段永远是 true** —— 包括 ExternalSandbox。
   */
  mustStillCheck: true;
}

/**
 * 决定要不要包装命令。
 *
 * | 模式 | 包装 | 检查 |
 * |---|---|---|
 * | `read-only` | 要 | 要 |
 * | `workspace-write` | 要 | 要 |
 * | `danger-full-access` | 不要 | 要 |
 * | **`external`** | **不要** | **要** |
 *
 * 〔为什么 danger-full-access 也要检查〕
 * 它只是「不限制」，不是「不审计」。审批与留痕照常。
 * 既有 `mustFailClosed` 也这么处理（sandbox-seam.ts:407）。
 *
 * 〔为什么 external 也要检查〕
 * 外面隔离了「副作用范围」，但「这次调用该不该发生」仍是我们的判断。
 * 这两件事无关。
 */
export function decideConfine(mode: ExtendedSandboxMode): ConfineDecision {
  switch (mode) {
    case 'read-only':
      return { shouldConfine: true, reason: 'read-only：我方包装（限制写）', mustStillCheck: true };
    case 'workspace-write':
      return { shouldConfine: true, reason: 'workspace-write：我方包装（限可写根）', mustStillCheck: true };
    case 'danger-full-access':
      return { shouldConfine: false, reason: 'danger-full-access：不包装，但仍然审计', mustStillCheck: true };
    case 'external':
      return {
        shouldConfine: false,
        reason: 'external：外面已隔离，我方不包装；但仍然检查',
        mustStillCheck: true,
      };
  }
}

// ── 与既有 fail-closed 的关系 ─────────────────────

/**
 * ★★ 第 4 档不能绕过 fail-closed。
 *
 * 〔为什么这个函数存在〕
 * 既有 `mustFailClosed`（sandbox-seam.ts:401）接受 `SandboxMode`（3 档）。
 * 第 4 档传不进去。本函数把第 4 档**显式映射**到既有语义，
 * 而不是让调用方「跳过 fail-closed」。
 *
 * 映射规则：
 *   · `external` → 视为「不问 provider」（因为不用我方 provider），
 *     但**不视为「没有约束」** —— 它的约束来自外部。
 *   · 因此 `closed: false`，理由要写清「约束在外面，仍需检查」。
 *
 * 〔为什么不返回 closed: true〕
 * 那会让第 4 档永远不可用（既然外面隔离了，就没有「我方后端不可用」这回事）。
 *
 * 一句话记住：「不可用」与「不约束」是两件事 —— 不可用是故障，不约束是选择。
 */
export function externalFailClosedView(mode: ExtendedSandboxMode): {
  asksProvider: boolean;
  closed: boolean;
  reason: string;
} {
  if (mode === EXTERNAL_SANDBOX_MODE) {
    return {
      asksProvider: false,
      closed: false,
      reason: 'external：不问我方 provider（隔离在外部）；但权限闸门与留痕仍生效',
    };
  }
  if (mode === 'danger-full-access') {
    return { asksProvider: false, closed: false, reason: 'danger-full-access：显式无约束模式' };
  }
  return { asksProvider: true, closed: false, reason: '需要 provider 判定' };
}

// ── 策略构造 ──────────────────────────────────────

/**
 * 构造第 4 档的策略。
 *
 * 〔为什么没有 writableRoots〕
 * 既然不包装，就没有「我方授予的可写根」。
 * 声称有根会误导 FileFence —— 它会以为某些路径可写，
 * 而实际上写不写由外部决定。
 */
export interface ExternalSandboxPolicy {
  mode: typeof EXTERNAL_SANDBOX_MODE;
  /** 外部隔离的说明（谁在隔、怎么隔）—— **必填**，留痕用。 */
  isolationNote: string;
  /** 工作区根（仅用于展示与留痕，不代表授权）。 */
  workspaceRoot: string;
}

/**
 * 校验外部隔离策略。
 *
 * 〔为什么 isolationNote 必填〕
 * 「外部已隔离」如果不写清**谁在隔、怎么隔**，那就只是一句话 ——
 * 事后无法验证它是否真的隔离了（判据 6）。
 * 必填强制调用方把这件事说清楚。
 */
export function assertExternalPolicy(policy: ExternalSandboxPolicy): void {
  if (policy.isolationNote.trim() === '') {
    throw new Error(
      'external 沙箱必须写明 isolationNote（谁在隔、怎么隔）—— ' +
      '否则「外部已隔离」只是一句话，事后无法验证',
    );
  }
}

/**
 * 把扩展模式降级成既有的三档（用于复用既有代码路径）。
 *
 * 〔为什么要降级〕
 * 既有 12 个模块只认三档。第 4 档在执行层（不包装）等同于
 * `danger-full-access` 的**包装行为**，但语义不同。
 *
 * 降级只在「包装决策」这一层用；`isolationOwner` 与留痕仍按第 4 档处理。
 * 这样既有代码不需要改，而语义不丢。
 */
export function toSandboxModeForConfine(mode: ExtendedSandboxMode): SandboxMode {
  return mode === EXTERNAL_SANDBOX_MODE ? 'danger-full-access' : mode;
}

// ── 留痕 ──────────────────────────────────────────

/** 一次第 4 档调用的留痕记录。 */
export interface ExternalSandboxTrace {
  mode: ExtendedSandboxMode;
  owner: IsolationOwner;
  shouldConfine: boolean;
  mustStillCheck: true;
  /** 外部隔离说明（第 4 档时来自策略）。 */
  isolationNote?: string;
  /** 是否经过了权限闸门（必须为 true）。 */
  checkedPermission: boolean;
}

/**
 * 生成留痕记录，并**校验**「检查确实做了」。
 *
 * 〔为什么在这里校验〕
 * 这是本模块的最后一关：若 `checkedPermission` 为 false，
 * 说明调用方绕过了闸门 —— 那是 fail-closed 契约的破坏，
 * 必须当场抛错而不是静默返回。
 */
export function makeExternalTrace(
  mode: ExtendedSandboxMode,
  checkedPermission: boolean,
  isolationNote?: string,
): ExternalSandboxTrace {
  if (!checkedPermission) {
    throw new Error(
      `模式 ${mode} 的调用没有经过权限闸门 —— 违反 fail-closed 契约`,
    );
  }
  if (mode === EXTERNAL_SANDBOX_MODE && (isolationNote === undefined || isolationNote.trim() === '')) {
    throw new Error('external 模式的留痕缺 isolationNote');
  }
  const decision = decideConfine(mode);
  return {
    mode,
    owner: isolationOwner(mode),
    shouldConfine: decision.shouldConfine,
    mustStillCheck: true,
    ...(isolationNote !== undefined ? { isolationNote } : {}),
    checkedPermission,
  };
}
