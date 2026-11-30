/**
 * 文件系统原语。
 *
 * 设计取舍：文件是真相，所以写入必须是原子的、互斥的。
 * - 原子写：临时文件 + rename（同目录 rename 在 POSIX/Windows 都是原子的）
 * - 互斥：独占创建锁文件，超时抛错（不静默降级成"可能写坏"）
 *
 * 为什么不简化：会话消息流是 append-only 的真相源，
 * 一次撕裂写入就会让整条记录不可解析。这里宁可失败，不做 best-effort。
 */

import { constants } from 'node:fs';
import {
  copyFile,
  mkdir,
  open,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * 临时文件名的进程内序号。
 *
 * **修复的 bug**：原先临时名只用 `${pid}-${Date.now()}`，同一毫秒内并发写同一路径
 * 会生成**相同**的临时文件名 —— 两个写者互相覆盖同一个临时文件，先 rename的一方把
 * 它移走后，后 rename 的一方拿到 ENOENT。实测 50 个并发写有 42 个失败。
 *
 * `writeFileAtomic` 是对外暴露的原语，`identity.writeSelf` 就直接并发调用它（无锁），
 * 所以这里必须自己保证唯一，不能指望调用方串行。
 */
let tmpSeq = 0;

/**
 * ★ rename 遇到瞬时占用时的**总预算**（毫秒）。
 *
 * 〔为什么用时间而不是次数〕
 * 早先是 `RENAME_ATTEMPTS = 6` + `sleep(attempt * 2)` ——
 * 总共只等 30 ms。而"够不够"取决于机器与并发度，不是次数。
 * 用时间预算表达意图更准确："最多容忍 500 ms 的瞬时占用"。
 *
 * 〔实测依据〕800 个并发 rename 同一目标时，30 ms 不够（出现 EPERM）。
 */
const RENAME_BUDGET_MS = 500;

/**
 * 退避的上限（毫秒）。
 *
 * 〔为什么要有上限〕防止指数退避把最后一次等待拉得太长 ——
 * 那会让"本该快速失败"的场景变得迟钝。
 */
const RENAME_BACKOFF_MAX_MS = 50;

/**
 * 原子替换文件内容。先写同目录临时文件，再 rename 覆盖。
 *
 * Windows 上并发 rename 到同一目标会短暂报 EPERM/EBUSY（目标仍被另一个 rename 的
 * 句柄占着）。这是平台行为，不是数据问题，退避重试即可；ENOENT 之类的真错误立即抛。
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  tmpSeq += 1;
  const unique = `${process.pid}-${Date.now()}-${tmpSeq}-${Math.random().toString(36).slice(2, 8)}`;
  const tmp = `${filePath}.tmp-${unique}`;
  await writeFile(tmp, content, 'utf8');
  try {
    await renameWithRetry(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  const deadline = Date.now() + RENAME_BUDGET_MS;
  let attempt = 0;

  /*
   * ★ 先做一次廉价预判：目标是目录 → 直接失败，不进重试循环。
   *
   * 〔为什么必须这一步〕
   * 实测 Windows 上 `rename(文件 → 已存在目录)` 报 **EPERM** ——
   * 与"并发争抢"的错误码**完全相同**。
   * 若不加预判，这种永久失败会白等 500 ms 预算。
   *
   * 〔为什么不靠错误消息区分〕
   * EPERM 的 message 没有可靠线索且随 Node 版本变化。
   * **查文件系统状态比解析消息可靠。**
   */
  const existing = await stat(to).catch(() => null);
  if (existing !== null && existing.isDirectory()) {
    throw new Error(`不能 rename 到已存在的目录：${to}`);
  }

  for (;;) {
    attempt += 1;
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const transient =
        isErrnoCode(error, 'EPERM') || isErrnoCode(error, 'EBUSY') || isErrnoCode(error, 'EACCES');

      /*
       * 〔为什么非瞬时错误立即抛〕
       * ENOENT / ENOSPC 之类重试也没用 —— 等下去只是浪费预算。
       */
      if (!transient) throw error;

      /*
       * 〔为什么按"总预算"而不是"次数"判断〕
       * 次数 × 退避 的语义在不同机器上不同；
       * 而"最多等 500 ms"是明确的承诺。
       */
      if (Date.now() >= deadline) throw error;

      /*
       * ★ 指数退避 + **抖动**。
       *
       * 〔抖动为什么是关键〕
       * 800 个等待者若用相同的退避序列，会**同时醒来再撞**（惊群）。
       * 每次加 0~half 的随机偏移，把它们错开。
       *
       * 〔为什么封顶 50 ms〕再长就变迟钝了。
       */
      const base = Math.min(RENAME_BACKOFF_MAX_MS, 2 ** Math.min(attempt, 5));
      const jitter = Math.random() * base * 0.5;
      await sleep(base + jitter);
    }
  }
}

export async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return null;
    throw error;
  }
}

export async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return false;
    throw error;
  }
}

export async function ensureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true });
}

export async function removeFile(filePath: string): Promise<void> {
  await rm(filePath, { force: true });
}

/**
 * 独占锁。用于保护需要"读-改-写"的临界区（如分配 seq、更新注册表）。
 *
 * 与 EasyCode / Codex 的做法一致：单写者假设下用锁文件即可，
 * 不需要引入数据库事务。跨机场景由服务端做单写者（见设计文档 §12）。
 */
export async function withLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const pollMs = options.pollMs ?? 15;
  const deadline = Date.now() + timeoutMs;

  await mkdir(dirname(lockPath), { recursive: true });

  for (;;) {
    try {
      const handle = await open(
        lockPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
      );
      try {
        await handle.writeFile(`${process.pid} ${Date.now()}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      // 锁已被持有 → EEXIST。但 Windows 上 O_CREAT|O_EXCL 并发创建时，
      // 偶尔返回 EPERM / EACCES 而不是 EEXIST（实测 30 路并发命中 1 次）。
      // 两者都是"这次没抢到锁"，应该继续轮询；其余错误才真的抛。
      const contended =
        isErrnoCode(error, 'EEXIST') ||
        isErrnoCode(error, 'EPERM') ||
        isErrnoCode(error, 'EACCES');
      if (!contended) throw error;
      if (Date.now() >= deadline) {
        throw new Error(
          `无法获取锁 ${lockPath}（超时 ${timeoutMs}ms）。` +
            '可能是另一个进程正在写入；如确认无并发，可删除该锁文件。',
        );
      }
      await sleep(pollMs);
    }
  }

  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => undefined);
  }
}

/** 内容寻址的文件复制。已存在则跳过（天然去重）。返回是否新写入。 */
export async function copyIntoContentAddressed(
  sourcePath: string,
  targetPath: string,
): Promise<boolean> {
  if (await exists(targetPath)) return false;
  await mkdir(dirname(targetPath), { recursive: true });
  await copyFile(sourcePath, targetPath);
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

/** 拼接路径的小工具，避免各处散落 join(dir, x, y)。 */
export function joinPath(...parts: string[]): string {
  return join(...parts);
}
