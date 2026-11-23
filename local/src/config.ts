/**
 * 分层配置。
 *
 * 参照 Claude Code 的分层（组织级 / 用户级 / 项目级 / 本地级）：
 * 本模块实现用户级 → 项目级 → 项目本地级三层，后者覆盖前者。
 *
 * 设计文档 §6.2：
 * - 用户级放 ~/.jlc/config.json（含工作区别名，路径不上传）
 * - 项目级 <project>/.jlc/workspace.json 随 git 走，**不含绝对路径**
 * - 项目本地级 workspace.local.json 是个人覆盖，应进 .gitignore
 */

import { readTextFile } from './fsx.js';
import { layout, projectLayout } from './paths.js';

export interface Config {
  /** 本机 Agent 默认设置 */
  agent?: {
    /** 默认唤醒间隔（秒） */
    wakeIntervalSeconds?: number;
    /** 是否允许主动发言 */
    idleProactive?: boolean;
  };
  /** 会话默认值 */
  conversation?: {
    visibility?: string;
  };
  /** 授权默认值 */
  grant?: {
    /** 新工作区默认授予 Agent 的级别 */
    defaultMode?: string;
    /** 默认有效期（分钟），null 表示不过期 */
    defaultExpiryMinutes?: number | null;
  };
  /** 未知键透传，便于向前兼容 */
  [key: string]: unknown;
}

export interface ProjectConfig {
  /** 项目在人类可读意义上的名字 */
  name?: string;
  /** 用于跨机身份对齐的 git remote（不应写死，由检测得出） */
  remote?: string;
  /** 该项目默认授予的级别 */
  defaultGrantMode?: string;
  [key: string]: unknown;
}

export interface LayeredConfig {
  user: Config;
  project: ProjectConfig | null;
  projectLocal: ProjectConfig | null;
  /** 合并结果：projectLocal > project > user */
  merged: Config;
}

async function readJson(filePath: string): Promise<unknown | null> {
  const raw = await readTextFile(filePath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`配置文件不是合法 JSON：${filePath}`);
  }
}

function asObject(value: unknown, filePath: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`配置文件顶层必须是对象：${filePath}`);
  }
  return value as Record<string, unknown>;
}

/** 深合并：对象递归合并，数组与标量后者覆盖。 */
export function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const previous = result[key];
    if (isPlainObject(previous) && isPlainObject(value)) {
      result[key] = deepMerge(previous, value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 加载三层配置。
 * projectRoot 可为 null（不绑定项目时只有用户级）。
 */
export async function loadConfig(root: string, projectRoot?: string | null): Promise<LayeredConfig> {
  const userPath = layout(root).configFile;
  const userRaw = await readJson(userPath);
  const user = userRaw === null ? {} : (asObject(userRaw, userPath) as Config);

  let project: ProjectConfig | null = null;
  let projectLocal: ProjectConfig | null = null;

  if (projectRoot) {
    const paths = projectLayout(projectRoot);
    const projectRaw = await readJson(paths.workspaceFile);
    if (projectRaw !== null) {
      project = asObject(projectRaw, paths.workspaceFile) as ProjectConfig;
    }
    const localRaw = await readJson(paths.localFile);
    if (localRaw !== null) {
      projectLocal = asObject(localRaw, paths.localFile) as ProjectConfig;
    }
  }

  // 合并顺序：用户级 < 项目级 < 项目本地级
  let merged = user as Record<string, unknown>;
  if (project) merged = deepMerge(merged, project as Record<string, unknown>);
  if (projectLocal) merged = deepMerge(merged, projectLocal as Record<string, unknown>);

  return {
    user,
    project,
    projectLocal,
    merged: merged as Config,
  };
}

/** 取一个点分路径的配置值，缺失返回 undefined。 */
export function getAt(config: object, dottedPath: string): unknown {
  let cursor: unknown = config;
  for (const segment of dottedPath.split('.')) {
    if (!isPlainObject(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}
