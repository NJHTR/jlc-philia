/**
 * 本地目录布局。
 *
 * 参照 Claude Code 的 `~/.claude/` 分层：用户级目录 + 项目级 `.claude/`。
 * 目录结构见设计文档 §13.1。
 *
 * 关键约束：这里的任何路径都**不上传**到服务端（设计文档 §12）。
 */

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { ensureDir } from './fsx.js';

export const APP_DIR_NAME = '.jlc';
export const PROJECT_DIR_NAME = '.jlc';
export const HOME_ENV = 'JLC_HOME';

export interface Layout {
  /** 用户级根目录，通常是 ~/.jlc */
  root: string;
  /** 用户级配置 */
  configFile: string;
  /** 工作区别名表：别名 → 本地路径 */
  workspacesFile: string;
  /** 会话镜像根目录 */
  mirrorDir: string;
  /** 本机 Agent 配置根目录 */
  agentsDir: string;
  /** 其他参与者缓存 */
  peersDir: string;
}

/**
 * 解析用户级根目录。
 * JLC_HOME 优先（测试与多实例都靠它隔离），否则 ~/.jlc。
 */
export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[HOME_ENV]?.trim();
  if (override) return resolve(override);
  return join(homedir(), APP_DIR_NAME);
}

export function layout(root: string): Layout {
  const base = resolve(root);
  return {
    root: base,
    configFile: join(base, 'config.json'),
    workspacesFile: join(base, 'workspaces.json'),
    mirrorDir: join(base, 'mirror'),
    agentsDir: join(base, 'agents'),
    peersDir: join(base, 'peers'),
  };
}

/** 创建骨架目录。幂等。 */
export async function ensureLayout(root: string): Promise<Layout> {
  const l = layout(root);
  await Promise.all([
    ensureDir(l.root),
    ensureDir(l.mirrorDir),
    ensureDir(l.agentsDir),
    ensureDir(l.peersDir),
  ]);
  return l;
}

/**
 * 项目级目录：<projectRoot>/.jlc
 * 项目级配置随 git 走，只放语义信息，**不放绝对路径**。
 */
export function projectLayout(projectRoot: string): {
  dir: string;
  workspaceFile: string;
  localFile: string;
  rulesFile: string;
} {
  const dir = join(resolve(projectRoot), PROJECT_DIR_NAME);
  return {
    dir,
    workspaceFile: join(dir, 'workspace.json'),
    /** 个人覆盖，应加入 .gitignore（对应 Claude Code 的 CLAUDE.local.md） */
    localFile: join(dir, 'workspace.local.json'),
    rulesFile: join(dir, 'rules.md'),
  };
}

/** 展开开头的 ~，并把相对路径按 base 解析成绝对路径。 */
export function expandPath(input: string, base = process.cwd()): string {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('路径不能为空');
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(join(homedir(), trimmed.slice(2)));
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(base, trimmed);
}

/** 会话镜像目录。conversationId 必须是不含路径分隔符的安全标识。 */
export function conversationDir(root: string, conversationId: string): string {
  assertSafeId(conversationId, 'conversationId');
  return join(layout(root).mirrorDir, conversationId);
}

/** Agent 目录。 */
export function agentDir(root: string, agentId: string): string {
  assertSafeId(agentId, 'agentId');
  return join(layout(root).agentsDir, agentId);
}

/**
 * 防止 id 穿越目录。
 * 这是架构级禁区（设计文档 §10.3 禁区 #1）的前置校验，不能省。
 */
export function assertSafeId(id: string, label: string): void {
  if (!id || id === '.' || id === '..') {
    throw new Error(`${label} 非法：${JSON.stringify(id)}`);
  }
  if (/[\\/]/.test(id) || id.includes('\0')) {
    throw new Error(`${label} 不能包含路径分隔符：${JSON.stringify(id)}`);
  }
  if (process.platform === 'win32' && /[<>:"|?*]/.test(id)) {
    throw new Error(`${label} 含 Windows 非法字符：${JSON.stringify(id)}`);
  }
}
