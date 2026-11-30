/**
 * 沙箱诊断与自修复（§17 第 45 步，设计 §9.4）。
 *
 * ══════════════════════════════════════════════════
 * 一条命令诊断 + 修复（学 DSH）
 * ══════════════════════════════════════════════════
 *
 * ```text
 * jlc sandbox diagnose --path <失败路径> --allow-root <工作区根> --out <输出目录>
 * ```
 *
 * **无模式开关；同一次运行内修复。**
 *
 * ══════════════════════════════════════════════════
 * ★★★ 三条最容易踩的坑（每条都在代码里注明）
 * ══════════════════════════════════════════════════
 *
 * **① deny ACE 的存在本身不能确立因果。**
 * 我们的授权 SID 与 Everyone 的 `DeleteSubdirectoriesAndFiles` deny
 * 是**预期的**，不是冲突。看到 deny 就"修掉"会**拆掉安全边界**。
 *
 * **② 必须非受限运行。**
 * 受限令牌写不了 DACL —— 它会把自己的限制报成"缺失权限"。
 * 本模块只做**判定**，实际修复由调用方以非受限身份执行。
 *
 * **③ 信任 `verification`，不信 `completed`。**
 * `SetNamedSecurityInfoW` 返回成功**不代表**权限真的变成期望的样子。
 * 必须**重新读取**并比对。
 *
 * ══════════════════════════════════════════════════
 * 本模块的边界（为什么不做实际修复）
 * ══════════════════════════════════════════════════
 *
 * 实际改 ACL 需要 Win32（`SetNamedSecurityInfoW`），而 `local/` 是跨平台 TS。
 * 所以本模块做：
 *   · **规划**：给定症状，产出"该做什么"的修复计划
 *   · **验证**：修复后重新读取，判断是否真的成功
 *   · **拒绝**：命中"绝不"清单时拒绝修复
 *
 * 实际执行由沙箱 exe 或未来的 helper 承担。
 */

import { existsSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

// ── ★ 症状与判定 ─────────────────────────────────────

/**
 * 一个候选问题。
 *
 * 〔为什么叫"候选"〕因为 **deny ACE 的存在本身不能确立因果** ——
 * 它可能是预期的。必须结合上下文判断。
 */
export interface Finding {
  /**
   * 问题类别。
   *
   * `missing-write-dac` —— 链路上某个目录缺 `WRITE_DAC`（补 ACL 的前提）
   * `foreign-package-ace` —— 来源处有外来包 ACE（`S-1-15-2-*`）
   * `deny-ace-present` —— 看到 deny ACE（**通常是预期的，不是问题**）
   * `out-of-root` —— 对象不在 `--allow-root` 内
   * `not-a-directory` —— 对象不是目录
   * `missing-dir` —— 目录不存在
   */
  kind: FindingKind;
  /** 涉及的路径。 */
  path: string;
  /** 人话说明。 */
  detail: string;
  /** 这条是否**应该修**。 */
  actionable: boolean;
}

export type FindingKind =
  | 'missing-write-dac'
  | 'foreign-package-ace'
  | 'deny-ace-present'
  | 'out-of-root'
  | 'not-a-directory'
  | 'missing-dir';

/**
 * 修复动作。
 *
 * 〔为什么只有两种〕
 * 设计 §9.4 的"修什么"只列了两项：
 *   ① 链路缺 WRITE_DAC/WRITE_OWNER 的目录 → 补当前用户完全控制 ACE
 *   ② 移除来源处的外来包 ACE（S-1-15-2-*）
 *
 * **不要发明第三种** —— 那超出设计的授权范围。
 */
export type RepairAction =
  | { kind: 'grant-current-user-full-control'; path: string }
  | { kind: 'remove-foreign-package-ace'; path: string; sid: string };

// ── ★★ "绝不"清单 ────────────────────────────────────

/**
 * 设计 §9.4 明令**绝不**做的事。
 *
 * 〔为什么要有这个清单，而不是只写在文档里〕
 * 因为它必须在**代码里**可检查 —— 否则某个未来的改动可能悄悄做了其中一条。
 */
export const NEVER_DO = [
  /** 手工改 ACL 的原始文本（必须走 API，不能拼 SDDL 字符串硬写）。 */
  'edit-acl-textually',
  /** 改所有者。 */
  'change-owner',
  /** 删除 deny ACE。 */
  'delete-deny-ace',
  /** 递归替换子权限。 */
  'replace-children-permissions',
] as const;

export type NeverDo = (typeof NEVER_DO)[number];

/**
 * 判断一个动作是否踩了"绝不"清单。
 *
 * 〔返回什么〕踩了 → 返回那一条的名字；没踩 → `null`。
 */
export function violatesNeverDo(action: RepairAction): NeverDo | null {
  switch (action.kind) {
    case 'grant-current-user-full-control':
      /*
       * 〔为什么这条不踩清单〕
       * 设计明确要求"补当前用户完全控制 ACE" —— 那是**加**一条 ACE，
       * 不是删除 deny、不是改所有者、不是递归。
       */
      return null;
    case 'remove-foreign-package-ace':
      /*
       * 〔为什么这条也不踩〕
       * 设计明确要求"移除来源处的外来包 ACE（S-1-15-2-*）"。
       * 那是**针对特定 SID**，不是"删除所有 deny"。
       */
      return null;
  }
}

// ── ★ `--allow-root` 边界 ────────────────────────────

/**
 * 判断路径是否在 `--allow-root` 内。
 *
 * 〔设计原文〕"对象必须是该目录或严格在其内部"。
 *
 * 〔为什么"或该目录本身"〕
 * 允许根目录本身被诊断是合理的（它可能就是出问题的那个目录）。
 * 但**不允许**它的父目录或兄弟。
 */
export function isWithinAllowRoot(target: string, allowRoot: string): boolean {
  const root = resolve(allowRoot);
  const t = resolve(target);
  if (t === root) return true;
  return t.startsWith(root + sep);
}

// ── ★★ 诊断 ─────────────────────────────────────────

export interface DiagnoseInput {
  /** 失败的路径。 */
  path: string;
  /** 允许操作的上界目录。 */
  allowRoot: string;
  /**
   * 这条路径上已知的 deny ACE（来自外部读取）。
   *
   * 〔为什么不在这里读 ACL〕
   * 读 DACL 需要 Win32；本模块是跨平台 TS。
   * 调用方（sandbox exe / helper）读好后传进来。
   */
  denyAces?: readonly { path: string; sid: string; isExpected: boolean }[];
  /**
   * 链路上缺 `WRITE_DAC` 的目录（外部读取）。
   */
  missingWriteDac?: readonly string[];
  /**
   * 外来包 ACE（`S-1-15-2-*`）—— 外部读取。
   */
  foreignPackageAces?: readonly { path: string; sid: string }[];
}

export interface DiagnoseResult {
  findings: readonly Finding[];
  /** 计划做的修复（已过滤掉不可执行的）。 */
  repairs: readonly RepairAction[];
  /** 拒绝修复的原因（若有）。 */
  refused: readonly string[];
  /**
   * 下一步动作（设计 §9.4 的 `nextAction`）。
   */
  nextAction: 'verify-original' | 'stop' | 'restore-pending-then-stop';
}

/**
 * 诊断一个失败路径。
 *
 * 〔它做什么〕
 * ① 检查路径本身（存在？目录？在 allowRoot 内？）
 * ② 收集外部传入的 ACL 观察结果
 * ③ 判定哪些是**真问题**、哪些是**预期的**
 * ④ 产出修复计划，并过滤掉不可执行的
 *
 * 〔它**不**做什么〕
 * 不读 ACL、不改 ACL —— 那些需要 Win32。
 */
export function diagnose(input: DiagnoseInput): DiagnoseResult {
  const findings: Finding[] = [];
  const refused: string[] = [];

  /* ── ① 路径本身的可诊断性 ── */
  if (!existsSync(input.path)) {
    findings.push({
      kind: 'missing-dir',
      path: input.path,
      detail: '路径不存在 —— 无法诊断一个不存在的对象',
      actionable: false,
    });
    return {
      findings,
      repairs: [],
      refused: ['路径不存在'],
      nextAction: 'stop',
    };
  }

  let isDir = false;
  try {
    isDir = statSync(input.path).isDirectory();
  } catch (e) {
    findings.push({
      kind: 'not-a-directory',
      path: input.path,
      detail: `无法读取路径状态：${e instanceof Error ? e.message : String(e)}`,
      actionable: false,
    });
    return { findings, repairs: [], refused: ['无法读取路径状态'], nextAction: 'stop' };
  }

  if (!isDir) {
    /*
     * 〔为什么非目录直接停〕
     * 设计 §9.4 的修复对象是"目录"（补 ACE、移除包 ACE）。
     * 对一个文件做递归权限修改超出授权范围。
     */
    findings.push({
      kind: 'not-a-directory',
      path: input.path,
      detail: '不是目录 —— 本诊断只处理目录权限',
      actionable: false,
    });
    return { findings, repairs: [], refused: ['对象不是目录'], nextAction: 'stop' };
  }

  /* ── ② allowRoot 边界 ── */
  if (!isWithinAllowRoot(input.path, input.allowRoot)) {
    findings.push({
      kind: 'out-of-root',
      path: input.path,
      detail: `路径不在 --allow-root 内（${input.allowRoot}）—— 拒绝诊断`,
      actionable: false,
    });
    return {
      findings,
      repairs: [],
      refused: ['对象不在 --allow-root 内'],
      nextAction: 'stop',
    };
  }

  /* ── ③ deny ACE：通常是预期的，**不修** ── */
  for (const d of input.denyAces ?? []) {
    findings.push({
      kind: 'deny-ace-present',
      path: d.path,
      detail: d.isExpected
        ? `deny ACE（${d.sid}）是**预期的**，不是冲突 —— 不修`
        : `deny ACE（${d.sid}）—— 但**存在本身不能确立因果**，仍需人工判断`,
      /*
       * ★★★ 关键：isExpected 时也标 actionable=false。
       * 因为 [绝不] 清单里有 'delete-deny-ace'。
       * 即使"看起来不是预期的"，删除 deny 也要人工确认 ——
       * 那不是我们该自动做的事。
       */
      actionable: false,
    });
  }

  /* ── ④ 缺 WRITE_DAC 的目录：可修 ── */
  for (const p of input.missingWriteDac ?? []) {
    if (!isWithinAllowRoot(p, input.allowRoot)) {
      refused.push(`路径不在 --allow-root 内，不修：${p}`);
      continue;
    }
    findings.push({
      kind: 'missing-write-dac',
      path: p,
      detail: '缺 WRITE_DAC —— 无法给子对象授权，需要补当前用户完全控制',
      actionable: true,
    });
  }

  /* ── ⑤ 外来包 ACE：可修（但只在来源处） ── */
  for (const f of input.foreignPackageAces ?? []) {
    if (!isWithinAllowRoot(f.path, input.allowRoot)) {
      refused.push(`路径不在 --allow-root 内，不修：${f.path}`);
      continue;
    }
    /*
     * 〔为什么只认 S-1-15-2-*〕
     * 那是 Windows 的"AppContainer 包 SID"前缀。
     * 其它 SID 可能是有意的授权 —— 不盲删。
     */
    if (!f.sid.startsWith('S-1-15-2-')) {
      refused.push(`不是外来包 SID（${f.sid}），不修：${f.path}`);
      continue;
    }
    findings.push({
      kind: 'foreign-package-ace',
      path: f.path,
      detail: `外来包 ACE（${f.sid}）—— 可移除`,
      actionable: true,
    });
  }

  /* ── ⑥ 产出修复计划 ── */
  const repairs: RepairAction[] = [];
  for (const f of findings) {
    if (!f.actionable) continue;
    if (f.kind === 'missing-write-dac') {
      repairs.push({ kind: 'grant-current-user-full-control', path: f.path });
    } else if (f.kind === 'foreign-package-ace') {
      /* 从 detail 里取 SID —— 或从原始输入里找 */
      const src = (input.foreignPackageAces ?? []).find((x) => x.path === f.path);
      if (src !== undefined) {
        repairs.push({ kind: 'remove-foreign-package-ace', path: f.path, sid: src.sid });
      }
    }
  }

  /* ── ⑦ 过滤掉踩"绝不"清单的动作 ── */
  const safe: RepairAction[] = [];
  for (const r of repairs) {
    const bad = violatesNeverDo(r);
    if (bad !== null) {
      refused.push(`动作踩了"绝不"清单（${bad}），已拒绝：${r.kind} ${r.path}`);
      continue;
    }
    safe.push(r);
  }

  /* ── ⑧ nextAction ── */
  const nextAction: DiagnoseResult['nextAction'] =
    safe.length > 0
      ? 'verify-original'
      : refused.length > 0
        ? 'restore-pending-then-stop'
        : 'stop';

  return { findings, repairs: safe, refused, nextAction };
}

// ── ★★★ 验证（信任 verification，不信 completed） ────

/**
 * 一次修复的验证结果。
 *
 * 〔设计原文〕"信任 `verification`，不信 `completed`" —— 这条写在类型里。
 */
export interface RepairVerification {
  /**
   * 修复动作本身是否"完成"。
   *
   * ★ **这个字段不可信。** `SetNamedSecurityInfoW` 返回成功
   * 不代表权限真的变成了期望的样子。
   */
  completed: boolean;
  /**
   * 重新读取后是否真的达成了目标。
   *
   * ★ **只有这个能作为成功依据。**
   */
  verified: boolean;
  /** 重新读取到的观察（用于诊断"为什么没成功"）。 */
  observed: string;
}

/**
 * 判定一次修复是否成功。
 *
 * 〔为什么单独一个函数〕
 * 把"信任哪个字段"这件事变成**可检查的代码**，而不是注释里的约定。
 */
export function repairSucceeded(v: RepairVerification): boolean {
  /*
   * ★★★ 只看 verified。
   *
   * 〔为什么 completed 完全不用〕
   * 它可能是 true 而 verified 是 false —— 那意味着
   * "API 说成功了但权限没变"。这时如果判成成功，
   * 调用方会继续用一个实际没有权限的目录，然后在别处神秘失败。
   */
  return v.verified;
}

/**
 * 把诊断结果渲染成人话报告。
 */
export function formatReport(r: DiagnoseResult): string {
  const lines: string[] = [];
  lines.push(`诊断结果：${String(r.findings.length)} 项观察`);
  for (const f of r.findings) {
    const mark = f.actionable ? '🔧' : 'ℹ️';
    lines.push(`  ${mark} ${f.kind}：${f.path}`);
    lines.push(`      ${f.detail}`);
  }
  if (r.repairs.length > 0) {
    lines.push(`\n计划修复（${String(r.repairs.length)} 项）：`);
    for (const x of r.repairs) {
      lines.push(`  · ${x.kind} → ${x.path}`);
    }
  }
  if (r.refused.length > 0) {
    lines.push(`\n拒绝：`);
    for (const x of r.refused) lines.push(`  · ${x}`);
  }
  lines.push(`\nnextAction：${r.nextAction}`);
  return lines.join('\n');
}
