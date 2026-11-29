/**
 * 私有临时目录的会话生命周期（§17 第 15 步，设计 §8.3）。
 *
 * ══════════════════════════════════════════════════
 * 为什么不能直接用系统 %TEMP%
 * ══════════════════════════════════════════════════
 *
 * 那是**共享面**：
 *   · agent A 写进去的文件能被 agent B 读到
 *   · 也能被同机其他进程读到
 *
 * DSH 原文："环境临时根目录绝不会被隐式授权"。
 *
 * ══════════════════════════════════════════════════
 * 设计
 * ══════════════════════════════════════════════════
 *
 * ```text
 * <jlcHome>/sandbox-tmp/<agentId>-<会话id>/
 *   → tempSid ALLOW 完全权限（可回收）
 *   → 子进程 TMP / TEMP / TMPDIR 都指向它
 *   → 会话结束删除
 * ```
 *
 * 〔沙箱侧已经实现了什么（第 13 步 D3）〕
 * · `Policy.temp_dir` 字段
 * · `temp_write_sid` 派生独立 SID
 * · SID 进 restricting 列表 + 目录被 GRANT
 *
 * 〔本模块补的是"谁创建、谁清理"〕
 * 沙箱是短命进程，它建的目录没人清理。所以生命周期必须由**会话**持有。
 *
 * ══════════════════════════════════════════════════
 * ★ 三个安全细节
 * ══════════════════════════════════════════════════
 *
 * ① **目录名要可预测但不可碰撞**
 *    用 `agentId-会话id`，其中会话 id 是随机串。
 *    可预测便于诊断；随机避免不同会话撞同一个目录。
 *
 * ② **必须检查目录不在工作区内**
 *    若 temp 落在工作区里，工作区内的文件会被两个 SID 授权 → 权限发散。
 *    沙箱侧已经有这个检查（第 13 步），这里再挡一次 ——
 *    两层都要挡，因为这一层是"生成路径"的地方。
 *
 * ③ **清理必须幂等且不吞错**
 *    会话可能异常结束，清理可能被调用两次。
 *    但"删不掉"必须报出来 —— 静默吞掉会让临时目录无限增长。
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

import { randomBytes } from 'node:crypto';

// ── 路径 ────────────────────────────────────────────

/**
 * 临时目录的根。
 *
 * 〔为什么放在 jlcHome 而不是系统 temp〕
 * jlcHome 是**我们自己的**目录（`~/.jlc`），
 * 权限与生命周期都归我们管；系统 temp 是共享面。
 */
export function tempRoot(jlcHome: string): string {
  return join(jlcHome, 'sandbox-tmp');
}

/**
 * 生成一个会话的临时目录路径。
 *
 * 〔为什么需要 `sessionId`〕
 * 同一 agent 可能有多个并发会话，各自的临时目录必须分开。
 *
 * 〔为什么目录名用 `agentId-会话id` 而不是哈希〕
 * 可读性：诊断时一眼看出是哪个 agent 的哪个会话。
 * 会话 id 本身是随机串，已经足够避免碰撞。
 */
export function tempDirFor(
  jlcHome: string,
  agentId: string,
  sessionId: string,
): string {
  /*
   * 〔为什么要把 agentId 里的路径分隔符替换掉〕
   * agentId 可能含 `/` 或 `\`（例如 `agent/foo`）。
   * 直接拼会让目录逃到上一层 —— 那是**路径注入**。
   */
  const safeAgent = agentId.replace(/[\\/:*?"<>|]/g, '_');
  const safeSession = sessionId.replace(/[\\/:*?"<>|]/g, '_');
  return join(tempRoot(jlcHome), `${safeAgent}-${safeSession}`);
}

/** 生成一个随机会话 id（16 字节 → 32 个十六进制字符）。 */
export function newSessionId(): string {
  return randomBytes(16).toString('hex');
}

// ── ★ 创建 ──────────────────────────────────────────

export interface CreateTempResult {
  /** 绝对路径（已 resolve）。 */
  path: string;
  /** 是否本次新建（false 表示复用已有的）。 */
  created: boolean;
}

export type CreateTempError =
  | { kind: 'inside-workspace'; message: string }
  | { kind: 'outside-temp-root'; message: string }
  | { kind: 'mkdir-failed'; message: string };

/**
 * ★ 创建一个会话的私有临时目录。
 *
 * 〔为什么创建前要检查"在工作区外"〕
 * 若 temp 落在工作区里：
 *   · 工作区内的文件会同时被 workspaceSid 与 tempSid 授权 → 权限发散
 *   · 会话结束时删 temp 可能删到工作区的东西
 *
 * **沙箱侧（第 13 步）已经挡了一次，这里再挡一次。**
 * 两层都要挡，因为这一层是"生成路径"的地方 —— 生成错了后面全错。
 */
export function createSessionTemp(
  jlcHome: string,
  agentId: string,
  sessionId: string,
  workspaceRoot: string,
): { ok: true; value: CreateTempResult } | { ok: false; error: CreateTempError } {
  const dir = resolve(tempDirFor(jlcHome, agentId, sessionId));
  const ws = resolve(workspaceRoot);

  // ① 不能在工作区内
  if (dir === ws || dir.startsWith(ws + sep)) {
    return {
      ok: false,
      error: {
        kind: 'inside-workspace',
        message: `临时目录不能落在工作区内：${dir} 在 ${ws} 之下（会导致权限发散）`,
      },
    };
  }

  // ② 必须在 tempRoot 之下（防拼出奇怪路径）
  const root = resolve(tempRoot(jlcHome));
  if (!dir.startsWith(root + sep)) {
    return {
      ok: false,
      error: {
        kind: 'outside-temp-root',
        message: `临时目录必须在 ${root} 之下，实际是 ${dir}`,
      },
    };
  }

  const existed = existsSync(dir);
  try {
    /*
     * 〔为什么 recursive: true〕父目录（sandbox-tmp）可能不存在。
     * 它存在时 recursive 不会报错。
     */
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    return {
      ok: false,
      error: {
        kind: 'mkdir-failed',
        message: `创建临时目录失败：${e instanceof Error ? e.message : String(e)}`,
      },
    };
  }

  return { ok: true, value: { path: dir, created: !existed } };
}

// ── ★ 环境变量 ──────────────────────────────────────

/**
 * 把 TMP / TEMP / TMPDIR 指向私有目录。
 *
 * 〔为什么要三个都设〕
 * · `TMP` / `TEMP`   —— Windows 约定（两者都用，工具可能读任一个）
 * · `TMPDIR`         —— POSIX 约定（node、make、各种脚本会读）
 *
 * **漏一个就可能让工具回退到系统 %TEMP%。**
 *
 * 〔为什么返回新对象而不是改入参〕
 * 调用方的 env 可能被多处共享，就地修改会产生难查的串扰。
 */
export function withPrivateTemp(
  env: Readonly<Record<string, string>>,
  tempDir: string,
): Record<string, string> {
  return {
    ...env,
    TMP: tempDir,
    TEMP: tempDir,
    TMPDIR: tempDir,
  };
}

/**
 * 校验一个 env 里三个临时变量都指向同一个私有目录。
 *
 * 〔用途〕**写入前的自检**。用于断言"我没有漏设某一个"。
 * 返回 null 表示合规；返回字符串是问题描述。
 */
export function checkPrivateTempEnv(
  env: Readonly<Record<string, string>>,
  expected: string,
): string | null {
  const keys = ['TMP', 'TEMP', 'TMPDIR'];
  const missing: string[] = [];
  const wrong: string[] = [];
  for (const k of keys) {
    if (env[k] === undefined) missing.push(k);
    else if (env[k] !== expected) wrong.push(`${k}=${env[k]}`);
  }
  if (missing.length > 0) return `缺少临时目录变量：${missing.join(', ')}`;
  if (wrong.length > 0) return `临时目录变量指向错误位置：${wrong.join(', ')}`;
  return null;
}

// ── ★ 清理 ──────────────────────────────────────────

export interface CleanupResult {
  removed: boolean;
  /** 删不掉的原因（removed=false 时给）。 */
  error?: string;
}

/**
 * 删除一个会话的临时目录。
 *
 * 〔为什么幂等〕会话可能异常结束，清理可能被调用两次（正常路径 + 兜底）。
 * 目录不存在时返回 removed=false 且**不报错** —— 那不是失败。
 *
 * 〔为什么不吞错〕删除失败必须报出来。
 * 静默吞掉会让临时目录无限增长 —— 那是资源泄漏。
 */
export function cleanupSessionTemp(dir: string): CleanupResult {
  if (!existsSync(dir)) {
    return { removed: false };
  }
  try {
    rmSync(dir, { recursive: true, force: true });
    return { removed: true };
  } catch (e) {
    return {
      removed: false,
      error: `删除临时目录失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * 清理某 agent 的所有临时目录。
 *
 * 〔用途〕agent 被永久删除时的一次性回收。
 *
 * 〔为什么按前缀匹配而不是按名字精确匹配〕
 * 会话 id 是随机串，调用方不一定记得所有历史会话。
 */
export function cleanupAgentTemps(jlcHome: string, agentId: string): CleanupResult[] {
  const root = tempRoot(jlcHome);
  if (!existsSync(root)) return [];
  const safeAgent = agentId.replace(/[\\/:*?"<>|]/g, '_');
  const prefix = `${safeAgent}-`;
  const out: CleanupResult[] = [];
  for (const name of readdirSync(root)) {
    if (name.startsWith(prefix)) {
      out.push(cleanupSessionTemp(join(root, name)));
    }
  }
  return out;
}

/**
 * 列出所有残留的临时目录（诊断用）。
 *
 * 〔为什么需要〕"谁忘了清理"必须能查出来。
 */
export function listTemps(jlcHome: string): readonly string[] {
  const root = tempRoot(jlcHome);
  if (!existsSync(root)) return [];
  return readdirSync(root).map((n) => join(root, n));
}

// ── ★ 兜底回收（第 27 步） ───────────────────────────

/**
 * 一次回收的结果。
 */
export interface SweepResult {
  /** 删掉的目录。 */
  removed: readonly string[];
  /** 保留的目录（还太新）。 */
  kept: readonly string[];
  /** 删失败的（含原因）。 */
  failed: ReadonlyArray<{ path: string; error: string }>;
}

/**
 * 回收超过 `maxAgeMs` 的残留临时目录。
 *
 * 〔用途〕**启动时**调一次。崩溃残留的目录会在下次启动被回收。
 *
 * 〔为什么是"兜底"不是"保证"〕
 * 崩溃/被 kill 时我们无法执行代码 —— 只能等下次启动。
 * 所以语义是"最终会回收"，不是"一定会回收"。
 * **文档里必须这么写，不能含糊。**
 *
 * 〔为什么用 ctime 而不是 mtime〕
 * 会话内的命令会不断更新 mtime —— 用 mtime 会把"正在用的目录"
 * 误判成旧的。ctime（inode 变更时间）在创建后基本不变。
 *
 * 〔为什么默认 24 小时〕
 * 短于一天可能误删"重启后立刻又用到"的目录；
 * 长于一周会让崩溃残留堆积太久。24 小时是折中。
 */
export function sweepStaleTemps(
  jlcHome: string,
  maxAgeMs: number = 24 * 60 * 60 * 1000,
  now: number = Date.now(),
): SweepResult {
  const root = tempRoot(jlcHome);
  if (!existsSync(root)) {
    return { removed: [], kept: [], failed: [] };
  }

  const removed: string[] = [];
  const kept: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];

  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    let ctimeMs: number;
    try {
      ctimeMs = statSync(dir).ctimeMs;
    } catch (e) {
      /* 读不到 stat（权限/竞态）→ 记失败，不静默跳过 */
      failed.push({
        path: dir,
        error: e instanceof Error ? e.message : String(e),
      });
      continue;
    }

    if (now - ctimeMs < maxAgeMs) {
      kept.push(dir);
      continue;
    }

    const r = cleanupSessionTemp(dir);
    if (r.removed) {
      removed.push(dir);
    } else if (r.error !== undefined) {
      failed.push({ path: dir, error: r.error });
    }
    /*
     * 〔为什么 removed=false 且无 error 不算失败〕
     * 那是"目录在我们判断与删除之间被别人删了" ——
     * 竞态下的正常结果，不是错误。
     */
  }

  return { removed, kept, failed };
}
