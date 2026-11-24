/**
 * 本地身份。
 *
 * 本地优先产品**不需要注册登录**就能用——身份只是"我是谁"，用于给消息署名。
 * 只有连薄服务（跨机协作）时才需要真正的账号（见设计文档 §4.1）。
 *
 * 存在 `~/.jlc/config.json` 的 `self` 字段：
 *   { "self": { "actorId": "u-a", "displayName": "林晓" } }
 */

import { join } from 'node:path';
import { readTextFile, writeFileAtomic } from './fsx.js';
import { layout } from './paths.js';

export interface SelfIdentity {
  actorId: string;
  displayName: string;
}

function configPath(root: string): string {
  return layout(root).configFile;
}

function isSafeActorId(id: string): boolean {
  return /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(id);
}

/**
 * 读取本地身份。未设置时返回 null（调用方决定是否报错）。
 */
export async function readSelf(root: string): Promise<SelfIdentity | null> {
  const raw = await readTextFile(configPath(root));
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`本地配置不是合法 JSON：${configPath(root)}`);
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const self = (parsed as Record<string, unknown>)['self'];
  if (typeof self !== 'object' || self === null) return null;
  const record = self as Record<string, unknown>;
  const actorId = record['actorId'];
  const displayName = record['displayName'];
  if (typeof actorId !== 'string' || !actorId) return null;
  return {
    actorId,
    displayName: typeof displayName === 'string' && displayName ? displayName : actorId,
  };
}

/**
 * 写入本地身份（合并进已有配置，不清掉其他字段）。
 */
export async function writeSelf(root: string, identity: SelfIdentity): Promise<void> {
  if (!isSafeActorId(identity.actorId)) {
    throw new Error(
      `actorId 非法：${JSON.stringify(identity.actorId)}。` +
        '需以字母或汉字开头，仅可包含字母、数字、. _ -',
    );
  }
  if (!identity.displayName.trim()) throw new Error('displayName 不能为空');

  let config: Record<string, unknown> = {};
  const raw = await readTextFile(configPath(root));
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      throw new Error(`本地配置不是合法 JSON，拒绝覆盖：${configPath(root)}`);
    }
  }
  config['self'] = { actorId: identity.actorId, displayName: identity.displayName };
  await writeFileAtomic(configPath(root), `${JSON.stringify(config, null, 2)}\n`);
}

/**
 * 读取身份，缺失则报可操作的错误。
 * 服务端与 CLI 都用它——静默生成随机 id 会让消息署名不可预期。
 */
export async function requireSelf(root: string): Promise<SelfIdentity> {
  const self = await readSelf(root);
  if (!self) {
    throw new Error(
      '尚未设置本地身份。先运行 `jlc init --name <你的名字>`（或 `jlc identity set --id <id> --name <名字>`）。',
    );
  }
  return self;
}

/** 供测试与演示使用的默认路径提示。 */
export function defaultSelfHint(root: string): string {
  return join(root, 'config.json');
}
