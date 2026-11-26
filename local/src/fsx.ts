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

/** rename 遇到瞬时占用时的重试次数。 */
const RENAME_ATTEMPTS = 6;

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
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const transient =
        isErrnoCode(error, 'EPERM') || isErrnoCode(error, 'EBUSY') || isErrnoCode(error, 'EACCES');
      if (!transient || attempt >= RENAME_ATTEMPTS) throw error;
      await sleep(attempt * 2);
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
