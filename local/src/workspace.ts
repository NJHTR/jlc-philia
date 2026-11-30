/**
 * 工作区注册表：语义别名 → 本地目录。
 *
 * 设计文档 §6：
 * - 别名是**语义化的、可管理的**名字，路径可以又深又乱
 * - **路径永不上传**（§12）
 *
 * 三处设计取自 DSH（deepseek-harness）的 workspace 子系统
 * （docs/subsystems/workspace.md），它们比本模块初版更严谨：
 *
 * 1. **身份是稳定 id，不是路径，也不是别名**
 *    DSH: `WorkspaceId` 是生成的 uuid，"never the path: path normalization
 *    rewrites paths, and a reference anchor must stay stable."
 *    → 消息/授权引用 workspace 时用 id；别名可以改名而不破坏历史。
 *
 * 2. **唯一性以 realpath 规范化为准，不是用户输入的字符串**
 *    DSH: `realpathNormalize`（`fs.realpath`；尾斜杠、`..`、符号链接全部解析）
 *    是唯一规范，"a symlink to an owned directory collides"。
 *    → 初版只用了 path.resolve，`/a/b` 与指向它的符号链接会被当成两个。
 *
 * 3. **目录消失不改变记录，只报告状态**
 *    DSH: `status()` 返回 `'ok' | 'missing-dir'`，"A missing directory never
 *    mutates the record — the directory may only be temporarily moved."
 *    → 初版没有这个区分，调用方只能自己 stat。
 */

import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { readTextFile, withLock, writeFileAtomic } from './fsx.js';
import { validateCommandRule, type CommandRule } from './permission-check.js';
import { expandPath, layout } from './paths.js';

const execFileAsync = promisify(execFile);

export const WORKSPACES_VERSION = 2;
export const MAX_NAME_LENGTH = 64;

export interface WorkspaceEntry {
  /**
   * 稳定身份（uuid）。永不变，即使改名或路径变化。
   * 引用（消息、授权）应使用它，而不是别名。
   */
  id: string;
  /** 语义别名，如 jl、easyCode。可改名；同一用户内唯一。 */
  name: string;
  /**
   * 规范化后的绝对路径（realpath）。
   * 仅存在于本机；创建后不再改写（目录消失也不改，见 status()）。
   */
  path: string;
  /** 展示标题，可与别名不同（允许中文）。缺省时用别名。 */
  title?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;

  /*
   * ★ 第 30 步：命令白名单（§5.5）。
   *
   * 〔为什么是工作区级〕命令白名单是**拥有者**定的边界
   * （"这个仓库允许跑什么"），不是使用者偏好。
   * agent 侧只能收紧，不能放宽（§5.3）。
   *
   * 〔不给时〕`allowCommands` 缺省即 `false` ——
   * **没配白名单 = 什么都不能跑**。
   * 这是 §5.5 的核心默认：命令空间无限（node -e / powershell -c /
   * python -c），黑名单永远列不完。
   */
  /**
   * 是否允许执行命令。缺省 false。
   *
   * 〔为什么单独一个开关〕即使配了规则，生产部署也可能整体关闭执行能力。
   * 两个字段分开表达"关掉"与"配了什么"。
   */
  allowCommands?: boolean;
  /**
   * 命令白名单规则。
   *
   * 〔为什么用 CommandRule 而不是字符串数组〕
   * `git status` 与 `git push` 需要区分 —— 只写 `git` 会放过整族。
   * 参数级规则才是真正的最小授权。
   */
  allowCommandRules?: CommandRule[];
}

export interface WorkspaceRegistry {
  version: number;
  workspaces: WorkspaceEntry[];
}

/** 目录当前状态。不修改记录。 */
export type WorkspaceStatus = 'ok' | 'missing-dir' | 'not-a-directory';

const EMPTY: WorkspaceRegistry = { version: WORKSPACES_VERSION, workspaces: [] };

/**
 * 别名命名规则：字母或汉字开头，允许字母数字与 . _ -，最多 64 字符。
 * 不允许路径分隔符、空格、控制字符。
 */
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u;

export function validateName(name: string): void {
  if (!name) throw new Error('工作区名称不能为空');
  if (name.length > MAX_NAME_LENGTH) {
    throw new Error(`工作区名称过长（最多 ${MAX_NAME_LENGTH} 字符）`);
  }
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `工作区名称非法：${JSON.stringify(name)}。` +
        '需以字母或汉字开头，仅可包含字母、数字、. _ -',
    );
  }
}

/**
 * 规范化路径：解析符号链接、尾斜杠、`..`。
 * 路径不存在时返回 resolve() 的结果并标记 existed=false（不抛错，
 * 因为调用方需要区分"不存在"和"规范化失败"）。
 */
export async function canonicalize(
  input: string,
  base = process.cwd(),
): Promise<{ path: string; existed: boolean }> {
  const absolute = expandPath(input, base);
  try {
    return { path: await realpath(absolute), existed: true };
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return { path: resolve(absolute), existed: false };
    throw error;
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function registryPath(root: string): string {
  return layout(root).workspacesFile;
}

function lockPath(root: string): string {
  return join(layout(root).root, '.workspaces.lock');
}

export interface LoadResult {
  registry: WorkspaceRegistry;
  /** 加载时补齐了缺失的 id，需要回写 */
  migrated: boolean;
}

/**
 * 校验一组命令规则，非法时抛错。
 *
 * 〔为什么不做"跳过非法规则"〕
 * 跳过会让"我以为配了 5 条"变成"实际 3 条生效"，而且没有提示。
 * 配置错误必须在写入时暴露。
 */
function validateRulesOrThrow(rules: CommandRule[], wsName: string): CommandRule[] {
  const out: CommandRule[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule === undefined) continue;
    const bad = validateCommandRule(rule);
    if (bad !== null) {
      throw new Error(`工作区 ${wsName} 的 allowCommandRules[${i}] 非法：${bad}`);
    }
    out.push({ ...rule });
  }
  return out;
}

/**
 * 读取注册表。
 * 旧版本（无 id）在读取时补齐 uuid 并标记 migrated，由调用方决定是否回写。
 */
export async function loadRegistry(root: string): Promise<LoadResult> {
  const raw = await readTextFile(registryPath(root));
  if (raw === null) {
    return { registry: { ...EMPTY, workspaces: [] }, migrated: false };
  }
  return parseRegistry(raw, registryPath(root));
}

function parseRegistry(raw: string, source: string): LoadResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`工作区注册表不是合法 JSON：${source}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error(`工作区注册表结构非法：${source}`);
  }
  const record = parsed as Record<string, unknown>;
  const workspaces = record['workspaces'];
  if (!Array.isArray(workspaces)) {
    throw new Error(`工作区注册表缺少 workspaces 数组：${source}`);
  }

  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  let migrated = false;

  const entries: WorkspaceEntry[] = workspaces.map((item, index) => {
    if (typeof item !== 'object' || item === null) {
      throw new Error(`workspaces[${index}] 不是对象：${source}`);
    }
    const w = item as Record<string, unknown>;
    const name = w['name'];
    const path = w['path'];
    if (typeof name !== 'string' || typeof path !== 'string') {
      throw new Error(`workspaces[${index}] 缺少 name/path：${source}`);
    }
    validateName(name);
    if (seenNames.has(name)) throw new Error(`工作区名称重复：${name}（${source}）`);
    seenNames.add(name);

    // 身份是 uuid，不是路径也不是别名。旧记录补齐。
    let id = typeof w['id'] === 'string' && w['id'] ? w['id'] : '';
    if (!id) {
      id = randomUUID();
      migrated = true;
    }
    if (seenIds.has(id)) throw new Error(`工作区 id 重复：${id}（${source}）`);
    seenIds.add(id);

    const entry: WorkspaceEntry = {
      id,
      name,
      path,
      createdAt: typeof w['createdAt'] === 'string' ? w['createdAt'] : new Date(0).toISOString(),
      updatedAt: typeof w['updatedAt'] === 'string' ? w['updatedAt'] : new Date(0).toISOString(),
    };
    if (typeof w['title'] === 'string') entry.title = w['title'];
    if (typeof w['description'] === 'string') entry.description = w['description'];

    /*
     * ★ 第 30 步：命令白名单。
     *
     * 〔为什么这里要严格校验〕
     * 非法规则（`*` 在中间位置）若被静默接受，白名单语义会模糊 ——
     * 而模糊的白名单比没有更危险。
     * 所以**加载时就抛错**，让配置错误立刻暴露。
     */
    if (typeof w['allowCommands'] === 'boolean') {
      entry.allowCommands = w['allowCommands'];
    }
    const rawRules = w['allowCommandRules'];
    if (rawRules !== undefined) {
      if (!Array.isArray(rawRules)) {
        throw new Error(`工作区 ${name} 的 allowCommandRules 必须是数组：${source}`);
      }
      const rules: CommandRule[] = [];
      for (let i = 0; i < rawRules.length; i += 1) {
        const item: unknown = rawRules[i];
        if (typeof item !== 'object' || item === null) {
          throw new Error(`工作区 ${name} 的 allowCommandRules[${i}] 不是对象：${source}`);
        }
        const r = item as Record<string, unknown>;
        const command = r['command'];
        if (typeof command !== 'string') {
          throw new Error(`工作区 ${name} 的 allowCommandRules[${i}] 缺少 command：${source}`);
        }
        const rule: CommandRule = { command };
        const args = r['args'];
        if (args !== undefined) {
          if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
            throw new Error(
              `工作区 ${name} 的 allowCommandRules[${i}].args 必须是字符串数组：${source}`,
            );
          }
          rule.args = args as string[];
        }
        const maxMode = r['maxMode'];
        if (typeof maxMode === 'string') {
          if (maxMode !== 'read-only' && maxMode !== 'workspace-write' && maxMode !== 'danger-full-access') {
            throw new Error(
              `工作区 ${name} 的 allowCommandRules[${i}].maxMode 非法：${maxMode}（${source}）`,
            );
          }
          rule.maxMode = maxMode;
        }
        /*
         * 〔为什么用 validateCommandRule 而不是自己判〕
         * 它与 permission-check 的匹配逻辑同源 —— 分开写会漂移。
         */
        const bad = validateCommandRule(rule);
        if (bad !== null) {
          throw new Error(
            `工作区 ${name} 的 allowCommandRules[${i}] 非法：${bad}（${source}）`,
          );
        }
        rules.push(rule);
      }
      entry.allowCommandRules = rules;
    }

    return entry;
  });

  return {
    registry: {
      version: typeof record['version'] === 'number' ? (record['version'] as number) : WORKSPACES_VERSION,
      workspaces: entries,
    },
    migrated,
  };
}

async function saveRegistry(root: string, registry: WorkspaceRegistry): Promise<void> {
  const body = `${JSON.stringify(
    { version: registry.version, workspaces: registry.workspaces },
    null,
    2,
  )}\n`;
  await writeFileAtomic(registryPath(root), body);
}

/** 读取并（必要时）回写补齐的 id。写路径统一走这里。 */
async function loadForWrite(root: string): Promise<WorkspaceRegistry> {
  const { registry, migrated } = await loadRegistry(root);
  if (migrated) await saveRegistry(root, registry);
  return registry;
}

export interface AddOptions {
  description?: string;
  title?: string;
  base?: string;
  /** ★ 第 30 步：是否允许执行命令。缺省 false。 */
  allowCommands?: boolean;
  /** ★ 第 30 步：命令白名单规则。 */
  allowCommandRules?: CommandRule[];
}

/**
 * 注册别名。
 *
 * - 路径必须存在且是目录（DSH 同样拒绝 nonexistent / non-directory）
 * - 路径以 **realpath** 规范化后存储，符号链接指向同一目录会视为冲突
 * - 同名已存在则更新路径（保持 id 与 createdAt），等同于"改指向"
 */
export async function addWorkspace(
  root: string,
  name: string,
  pathInput: string,
  options: AddOptions = {},
): Promise<WorkspaceEntry> {
  validateName(name);
  const canonical = await canonicalize(pathInput, options.base);
  if (!canonical.existed) throw new Error(`路径不存在：${canonical.path}`);
  const info = await stat(canonical.path);
  if (!info.isDirectory()) throw new Error(`路径不是目录：${canonical.path}`);

  return withLock(lockPath(root), async () => {
    const registry = await loadForWrite(root);
    const now = new Date().toISOString();

    // 规范化路径冲突：同一个真实目录不能被两个别名同时拥有
    const collided = registry.workspaces.find((w) => w.name !== name && w.path === canonical.path);
    if (collided) {
      throw new Error(
        `该目录已被工作区「${collided.name}」占用（路径经 realpath 规范化后相同）：${canonical.path}`,
      );
    }

    const existing = registry.workspaces.find((w) => w.name === name);
    if (existing) {
      existing.path = canonical.path;
      existing.updatedAt = now;
      if (options.description !== undefined) existing.description = options.description;
      if (options.title !== undefined) existing.title = options.title;
      /*
       * ★ 第 30 步：命令白名单也随"改指向"一起更新。
       * 〔为什么显式判 undefined〕`false` 与"没给"含义不同 ——
       * 前者是"明确关闭"，后者是"保持不变"。
       */
      if (options.allowCommands !== undefined) existing.allowCommands = options.allowCommands;
      if (options.allowCommandRules !== undefined) {
        existing.allowCommandRules = validateRulesOrThrow(options.allowCommandRules, name);
      }
      await saveRegistry(root, registry);
      return { ...existing };
    }

    const entry: WorkspaceEntry = {
      id: randomUUID(),
      name,
      path: canonical.path,
      createdAt: now,
      updatedAt: now,
    };
    /*
     * ★ 第 30 步：命令白名单。
     *
     * 〔为什么 allowCommands 不在这里默认 false〕
     * 缺省就是 undefined —— 读取方按 `=== true` 判定。
     * 显式写 false 只是"记录已知状态"，语义相同。
     */
    if (options.allowCommands !== undefined) entry.allowCommands = options.allowCommands;
    if (options.allowCommandRules !== undefined) {
      entry.allowCommandRules = validateRulesOrThrow(options.allowCommandRules, name);
    }
    if (options.title !== undefined) entry.title = options.title;
    if (options.description !== undefined) entry.description = options.description;
    registry.workspaces.push(entry);
    await saveRegistry(root, registry);
    return { ...entry };
  });
}

/**
 * 改名：保持 id、路径与创建时间，只换别名。
 * 这是"改名不破坏引用"的正解——引用方持有 id。
 */
export async function renameWorkspace(
  root: string,
  from: string,
  to: string,
): Promise<WorkspaceEntry> {
  validateName(to);
  if (from === to) {
    return resolveWorkspace(root, from);
  }
  return withLock(lockPath(root), async () => {
    const registry = await loadForWrite(root);
    if (registry.workspaces.some((w) => w.name === to)) {
      throw new Error(`工作区名称已存在：${to}`);
    }
    const entry = registry.workspaces.find((w) => w.name === from);
    if (!entry) throw new Error(`未注册的工作区：${from}`);
    entry.name = to;
    entry.updatedAt = new Date().toISOString();
    await saveRegistry(root, registry);
    return { ...entry };
  });
}

export async function removeWorkspace(root: string, name: string): Promise<boolean> {
  return withLock(lockPath(root), async () => {
    const registry = await loadForWrite(root);
    const before = registry.workspaces.length;
    registry.workspaces = registry.workspaces.filter((w) => w.name !== name);
    if (registry.workspaces.length === before) return false;
    await saveRegistry(root, registry);
    return true;
  });
}

export async function listWorkspaces(root: string): Promise<WorkspaceEntry[]> {
  const { registry } = await loadRegistry(root);
  return [...registry.workspaces].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 按别名解析。找不到就抛错（不返回 undefined）——
 * 静默失败会让后续操作写到错误位置。
 */
export async function resolveWorkspace(root: string, name: string): Promise<WorkspaceEntry> {
  const { registry } = await loadRegistry(root);
  const entry = registry.workspaces.find((w) => w.name === name);
  if (!entry) {
    throw new Error(`未注册的工作区：${name}。可用 \`jlc workspace add\` 添加。`);
  }
  return entry;
}

/** 按稳定 id 解析。引用方（消息、授权）应使用它。 */
export async function resolveWorkspaceById(root: string, id: string): Promise<WorkspaceEntry> {
  const { registry } = await loadRegistry(root);
  const entry = registry.workspaces.find((w) => w.id === id);
  if (!entry) throw new Error(`未注册的工作区 id：${id}`);
  return entry;
}

export async function hasWorkspace(root: string, name: string): Promise<boolean> {
  const { registry } = await loadRegistry(root);
  return registry.workspaces.some((w) => w.name === name);
}

/**
 * 目录当前状态。**只报告，不修改记录。**
 * DSH 的原则：目录可能只是被临时移走，不该因此删除注册。
 */
export async function workspaceStatus(
  root: string,
  name: string,
): Promise<{ status: WorkspaceStatus; path: string }> {
  const entry = await resolveWorkspace(root, name);
  try {
    const info = await stat(entry.path);
    return { status: info.isDirectory() ? 'ok' : 'not-a-directory', path: entry.path };
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return { status: 'missing-dir', path: entry.path };
    throw error;
  }
}

/**
 * 跨机身份：git remote URL。
 *
 * 设计文档 §6.3：本地别名可以重名，跨机必须靠 remote 对齐。
 * 不是 git 仓库、或没有 remote 时返回 null（不强求——本地目录也合法）。
 */
export async function remoteId(absolutePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['-C', absolutePath, 'remote', 'get-url', 'origin'],
      { timeout: 4_000, windowsHide: true },
    );
    const url = stdout.trim();
    return url || null;
  } catch {
    return null;
  }
}

/**
 * 由规范化路径派生一个稳定短标识，用于日志与跨机对齐的辅助键。
 * 不替代 id（id 是唯一身份），只作为可读的指纹。
 */
export function pathFingerprint(canonicalPath: string): string {
  return createHash('sha256').update(canonicalPath).digest('hex').slice(0, 12);
}
