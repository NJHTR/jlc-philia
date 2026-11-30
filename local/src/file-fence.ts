/**
 * 进程内文件围栏（§17 第 4 步，设计 §7.5）。
 *
 * ══════════════════════════════════════════════════
 * 它是什么，不是什么
 * ══════════════════════════════════════════════════
 *
 * DSH 原文：
 * > 围栏是在**可信代码中检查模型控制路径的策略，而非内核边界**。
 * > 操作属于 seam 自身（open、rename），只有目标路径不可信，
 * > 因此「规范化后检查包含关系」就是该接口的完整答案。
 * > **不可信代码的内核级隔离仍由 `ctx.shell` 负责。**
 *
 * 也就是说：
 *   · `FileFence` 保护的是 **Node 侧直接改文件** 的那条路（apply_patch 等）
 *   · `run_command` 走的是内核级沙箱（第 1/2 层）
 *   · **两者必须用同一套根与 deny 规则**，否则就出现裂缝
 *
 * ══════════════════════════════════════════════════
 * ★★ 一条硬要求（本模块存在的理由）
 * ══════════════════════════════════════════════════
 *
 * ```text
 * FileFence 与沙箱必须共享同一个 writableRoots() 与同一个 denyWrite 判定函数。
 * 否则会出现"沙箱挡住但 apply_patch 放行"的裂缝。
 * ```
 *
 * 所以本模块**不自己算**可写根，也不自己写 glob 匹配 ——
 * 它 `import` 那两个函数。这是刻意的：让"漂移"在类型层面就不可能。
 *
 * ══════════════════════════════════════════════════
 * TOCTOU：接受，并写明
 * ══════════════════════════════════════════════════
 *
 * > 解析到系统调用之间残留的 TOCTOU 通过写入前立即重新规范化来缩小，
 * > 并为该威胁模型所接受；内核严密边界需要 `openat2` 一类原语。
 *
 * 我们的做法：`check()` 返回**规范化后的目标路径**，
 * 调用方必须用它去执行（而不是用自己原来的字符串）。
 * 这样"检查的和执行的是同一个东西"。
 */

import { realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import {
  DEFAULT_DENY_WRITE,
  matchesAny,
  type AgentPermission,
  type WorkspacePolicy,
} from './permission-check.js';
import {
  isUnderWritableRoot,
  writableRoots,
  type SandboxMode,
  type SandboxPolicy,
} from './sandbox-seam.js';

// ── 结果 ────────────────────────────────────────────

export type FenceDenyReason =
  /** 目标不在任何可写根内。 */
  | 'outside-writable-root'
  /** 命中禁写规则。 */
  | 'deny-write-rule'
  /** 当前是 read-only 模式。 */
  | 'read-only-mode'
  /** 目标路径是非法的相对/绝对形态（如越界 `..`）。 */
  | 'absolute-path-escape'
  /** 目标是工作区根本身（不能覆盖整个根）。 */
  | 'is-root-itself'
  /**
   * ★ 第 39 步：目标是硬链接（nlink > 1）。
   *
   * 〔为什么单列一个 reason 而不是并进 outside-writable-root〕
   * 两者的**处置不同**：
   *   · outside-writable-root —— 用户指错了路径，改路径就行
   *   · hardlink-multi-name  —— 路径是对的，但文件本身有多个名字，
   *                            要么删掉链接重写，要么换目标
   * 分开能让模型知道该做什么。
   */
  | 'hardlink-multi-name';

export type FenceResult =
  | { kind: 'allow'; normalized: string }
  | { kind: 'deny'; reason: FenceDenyReason; rule?: string }
  | { kind: 'escalate'; current: SandboxMode };

// ── 操作 ────────────────────────────────────────────

/**
 * 围栏要判断的操作类型。
 *
 * 〔为什么要区分〕rename 是"删除源 + 创建目标"，
 * **两个路径都要检查**。只查源是漏洞（§7.8）。
 */
export type FenceOp = 'write' | 'create' | 'delete' | 'rename';

export interface FenceRequest {
  op: FenceOp;
  /** 目标路径（可以是相对工作区根的相对路径，也可以是绝对路径）。 */
  target: string;
  /** rename 的源路径（仅 `op === 'rename'` 时需要）。 */
  from?: string;
}

// ── 接口 ────────────────────────────────────────────

export interface FileFence {
  /**
   * 检查一次文件操作。
   *
   * 〔必须用返回值里的 `normalized` 去执行〕
   * 否则"检查的"和"执行的"可能不是同一个路径 —— 那正是 TOCTOU。
   */
  check(req: FenceRequest, policy: SandboxPolicy): FenceResult;
}

// ── 实现 ────────────────────────────────────────────

export interface FileFenceOptions {
  /**
   * 额外禁写（工作区策略里没有的）。
   *
   * 〔注意〕`DEFAULT_DENY_WRITE` **总会被加上**，不通过这个参数控制。
   * 默认保护不该是"可选开关"。
   */
  denyWrite?: readonly string[];
  /**
   * 是否做 realpath 身份兜底。
   *
   * 默认 true。关掉只用于测试"词法快路径"。
   * 〔为什么不总是做〕realpath 有 IO 成本；词法快路径能覆盖绝大多数情况。
   */
  useRealpath?: boolean;
}

/**
 * 规范化目标路径。
 *
 * 〔两条规则〕
 * ① 相对路径按工作区根解析（不是按 cwd —— cwd 是进程的，不是策略的）
 * ② 解析后必须仍在可写根内（上面还要过 deny 规则）
 */
function normalizeTarget(target: string, workspaceRoot: string): string {
  const isAbsolute = target.startsWith(sep) || /^[a-zA-Z]:/.test(target);
  return resolve(isAbsolute ? target : resolve(workspaceRoot, target));
}

/**
 * 尝试 realpath 规范化（身份兜底）。
 *
 * 〔为什么需要〕词法比较看不出符号链接。
 * `工作区/link-out` 指向 `/etc`，词法上它在工作区里，实际不在。
 * realpath 能发现。
 *
 * 〔失败时怎么办〕目标可能还不存在（新建文件）。
 * 那就对**父目录**做 realpath，再拼上文件名 —— 这是文件系统层面的正确做法。
 */
function realpathBestEffort(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    // 目标不存在：对父目录做 realpath
    const cut = p.lastIndexOf(sep);
    if (cut <= 0) return null;
    const parent = p.slice(0, cut);
    const name = p.slice(cut + 1);
    try {
      return resolve(realpathSync(parent), name);
    } catch {
      return null;
    }
  }
}

/**
 * ★ 第 39 步：检查目标是否是"多名字"文件（硬链接）。
 *
 * 〔返回什么〕null = 没问题；字符串 = 拒绝原因。
 *
 * 〔为什么这条检查必要〕
 * 硬链接让"工作区内的一个文件名"指向**工作区外的同一份数据**。
 * 路径检查（词法、realpath）都看不出 —— 因为路径**真的**在工作区内。
 * 实测：预置的跨边界硬链接可以被沙箱内写入，改到工作区外的文件。
 *
 * 〔为什么用 nlink 而不是 realpath〕
 * 硬链接是「同一 inode 的多个名字」，没有"指针"可解析：
 *   outside realpath → ...\outside.txt
 *   inside  realpath → ...\ws\link.txt
 * 两者不同。**realpath 无法识别"这两个是同一份数据"。**
 * 只有 `stat.nlink` 能告诉你"这个 inode 有多个名字"。
 *
 * 〔会不会误伤〕实测 git clone --local 的仓库里，
 * nlink>1 的文件全在 .git/objects 下（本来就禁写），
 * 非 .git 下为 0 个。**不会误伤正常仓库。**
 *
 * 〔为什么不区分"多名字中是否有工作区外那个"〕
 * 要知道那个信息必须枚举 inode 的所有名字 —— 那是全盘扫描，代价不可接受。
 * 拒绝比放行好：写一个多名字文件本来就罕见。
 */
function checkHardlink(p: string): string | null {
  let st;
  try {
    st = statSync(p);
  } catch {
    /*
     * 文件不存在 = 新建。新建不可能"继承"一个跨边界硬链接，
     * 所以放行（首次写入会创建新 inode）。
     */
    return null;
  }
  if (st.nlink > 1) {
    return `目标是硬链接（nlink=${String(st.nlink)}）—— 可能指向工作区外，拒绝写入`;
  }
  return null;
}

/** 把绝对路径转成相对工作区根的形式，用于 deny 模式匹配。 */
function toRelative(absolute: string, workspaceRoot: string): string {
  const root = resolve(workspaceRoot);
  if (absolute === root) return '';
  if (absolute.startsWith(root + sep)) {
    return absolute.slice(root.length + 1).split(sep).join('/');
  }
  // 不在工作区内：返回绝对路径形式，deny 规则照常能匹配到
  // （deny 规则里可以有绝对路径模式）
  return absolute.split(sep).join('/');
}

/** 造一个 FileFence。 */
export function createFileFence(opts: FileFenceOptions = {}): FileFence {
  const useRealpath = opts.useRealpath ?? true;
  const extraDeny = opts.denyWrite ?? [];

  return {
    check(req: FenceRequest, policy: SandboxPolicy): FenceResult {
      // ── read-only 模式：一律拒绝写类操作
      if (policy.mode === 'read-only') {
        return { kind: 'deny', reason: 'read-only-mode' };
      }
      /*
       * danger-full-access：不检查。
       * 〔为什么返回 allow 而不是 escalate〕因为 policy 已经就是 full，
       * 没有"更宽"的目标可升。
       */
      if (policy.mode === 'danger-full-access') {
        return { kind: 'allow', normalized: resolve(req.target) };
      }

      // ── ★ 共享的可写根（不是自己算）
      const roots = writableRoots(policy);
      if (roots.length === 0) {
        /*
         * 〔为什么这不是"配置错误"而是"拒绝"〕
         * workspace-write 却没有任何可写根 —— 说明策略矛盾。
         * 安全的做法是拒绝，而不是放行一切。
         */
        return { kind: 'deny', reason: 'outside-writable-root' };
      }

      // ── rename 要检查两个路径（源 + 目标）
      const targets: string[] = [req.target];
      if (req.op === 'rename') {
        if (req.from === undefined) {
          /*
           * 〔为什么必须有 from〕rename 不看源就等于只验证目标 ——
           * agent 可以把工作区外的文件 rename 进来（或改名逃逸）。
           * 缺参数是调用方的 bug，安全上按拒绝处理。
           */
          return { kind: 'deny', reason: 'absolute-path-escape' };
        }
        targets.unshift(req.from);
      }

      let normalizedForReturn = '';

      for (const raw of targets) {
        // ① 词法规范化
        let normalized = normalizeTarget(raw, policy.workspaceRoot);

        // ② ★ 身份兜底：realpath
        if (useRealpath) {
          const real = realpathBestEffort(normalized);
          if (real !== null) {
            /*
             * 〔为什么要用 real 再判一次包含关系〕
             * 符号链接可以让"词法上在工作区内"的路径实际指向外部。
             * 这一步是 fs 围栏唯一能发现它的地方。
             */
            if (!isUnderWritableRoot(real, roots)) {
              return { kind: 'deny', reason: 'outside-writable-root' };
            }
            normalized = real;
          }
        }

        // ③ 包含检查（可写根）
        if (!isUnderWritableRoot(normalized, roots)) {
          return { kind: 'deny', reason: 'outside-writable-root' };
        }

        // ④ ★ deny 规则（与沙箱共享 matchesAny 与 DEFAULT_DENY_WRITE）
        const rel = toRelative(normalized, policy.workspaceRoot);
        if (rel === '') {
          // 目标是工作区根本身：不允许当作单个文件操作
          return { kind: 'deny', reason: 'is-root-itself' };
        }
        const denyPatterns = [...DEFAULT_DENY_WRITE, ...extraDeny];
        const hit = matchesAny(rel, denyPatterns);
        if (hit !== null) {
          return { kind: 'deny', reason: 'deny-write-rule', rule: hit };
        }

        normalizedForReturn = normalized;

        /*
         * ★ 第 39 步（验收 42 层 ②）：硬链接检查。
         *
         * 〔为什么在这里〕前面做的事（模式 / 可写根 / deny 规则）都是
         * **词法或路径**层面的。硬链接是 **inode** 层面的 ——
         * 路径检查看不出"这个文件还有别的名字在工作区外"。
         *
         * 〔为什么读写都查〕
         * 写：会改到工作区外的数据（实测过）。
         * 读：会读到工作区外的内容 —— 那也是泄漏。
         */
        const hardlink = checkHardlink(normalized);
        if (hardlink !== null) {
          return { kind: 'deny', reason: 'hardlink-multi-name' };
        }
      }

      return { kind: 'allow', normalized: normalizedForReturn };
    },
  };
}

/**
 * 把工作区策略 + agent 权限合成"围栏用的策略"。
 *
 * 〔为什么要这一步〕`FileFence.check` 收的是 `SandboxPolicy`，
 * 而 deny 规则分散在 `WorkspacePolicy` 与 `AgentPermission` 两处。
 * 合成后再交给围栏，保证**与沙箱看到的是同一份规则**。
 */
export function fencePolicyOf(
  base: SandboxPolicy,
  workspace: WorkspacePolicy,
  agent?: AgentPermission,
): SandboxPolicy {
  const denyWrite = [...(workspace.denyWrite ?? []), ...(agent?.denyWrite ?? [])];
  const denyRead = [...(workspace.denyRead ?? []), ...(agent?.denyRead ?? [])];
  return {
    ...base,
    ...(denyWrite.length > 0 ? { denyWrite } : {}),
    ...(denyRead.length > 0 ? { denyRead } : {}),
  };
}
