#!/usr/bin/env node
/**
 * jlc —— 本地运行时 CLI。
 *
 * 只做 P0 能跑通的事：目录骨架、工作区别名、字典校验、会话消息流。
 * 没有网络、没有模型调用——它们是 P1/P2 的事。
 *
 * 用法：
 *   jlc init
 *   jlc workspace add <name> <path>
 *   jlc workspace list
 *   jlc workspace resolve <name>
 *   jlc workspace remote <name>
 *   jlc dict check
 *   jlc dict items <typeCode>
 *   jlc conv create <id> --name <name> --actor <actorId>
 *   jlc conv join <id> --actor <actorId> [--kind agent|human]
 *   jlc conv send <id> --actor <actorId> --text <text> [--reply-to <seq>] [--burst <burstId>]
 *   jlc conv attach <id> --actor <actorId> <filePath>
 *   jlc conv read <id> [--after <seq>] [--limit <n>]
 *   jlc conv defer <id> --actor <actorId> --seq <seq>
 *   jlc conv settle <id> --actor <actorId> --seq <seq>
 *   jlc conv pending <id> --actor <actorId>
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLayout, resolveHome } from './paths.js';
import { chat } from './agent-chat.js';
import { writeFileAtomic, ensureDir } from './fsx.js';
import { buildWorkerForCli, agentDirs } from './worker-factory.js';
import { ensureAgentConfig, loadAgentConfig, readWakeTraces } from './agent-state.js';
import {
  addWorkspace,
  listWorkspaces,
  remoteId,
  removeWorkspace,
  renameWorkspace,
  resolveWorkspace,
  workspaceStatus,
} from './workspace.js';
import { assertDictionaryContract, itemOf, itemsOf, loadDictionary } from './dict.js';
import { DECLARED_CODES, DictCodes } from './dict-codes.js';
import {
  addAttachment,
  appendMessage,
  flushConversation,
  lastSeq,
  readMessages,
} from './message.js';
import {
  addParticipant,
  createConversation,
  defer,
  loadCursor,
  loadMeta,
  markRead,
  settle,
} from './conversation.js';
import { readSelf, writeSelf } from './identity.js';
import { serve } from './serve.js';

const HERE = dirname(fileURLToPath(import.meta.url));

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string>;
  booleans: Set<string>;
  /** 可重复的 flag（如 `--agent a-1 --agent a-2`），保留全部值。 */
  multiFlags: Record<string, string[]>;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  const booleans = new Set<string>();
  const multiFlags: Record<string, string[]> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        (multiFlags[key] ??= []).push(next);
        i += 1;
      } else {
        booleans.add(key);
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags, booleans, multiFlags };
}

/** 字典文件默认随包分发；JLC_DICT 可覆盖（测试与热更新用）。 */
function dictPath(): string {
  const override = process.env['JLC_DICT'];
  if (override) return resolve(override);
  // dist/src/cli.js → ../../dict/dict.json
  return resolve(join(HERE, '..', '..', 'dict', 'dict.json'));
}

function requireFlag(args: ParsedArgs, name: string): string {
  const value = args.flags[name];
  if (!value) throw new Error(`缺少参数 --${name}`);
  return value;
}

function optionalSeq(args: ParsedArgs, name: string): number | undefined {
  const raw = args.flags[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} 必须是正整数`);
  return value;
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs[0] === '--help' || rawArgs[0] === '-h') {
    process.stdout.write(usage());
    return;
  }

  const root = resolveHome();
  const command = rawArgs[0];
  const args = parseArgs(rawArgs.slice(1));

  switch (command) {
    case 'init': {
      const layout = await ensureLayout(root);
      process.stdout.write(`已初始化：${layout.root}\n`);

      // 可选：同时设置本地身份（本地优先产品不需要注册登录）
      const name = args.flags['name'];
      if (name) {
        const actorId = args.flags['id'] ?? `local-${root.split(/[\\/]/).pop() ?? 'me'}`;
        await writeSelf(root, { actorId, displayName: name });
        process.stdout.write(`本地身份：${name}（actorId: ${actorId}）\n`);
      } else {
        process.stdout.write('提示：运行 `jlc init --name <你的名字>` 设置本地身份后即可使用 serve。\n');
      }
      return;
    }

    case 'identity': {
      const sub = args.positional[0];
      switch (sub) {
        case 'set': {
          await ensureLayout(root);
          const name = requireFlag(args, 'name');
          const actorId = args.flags['id'] ?? `local-${root.split(/[\\/]/).pop() ?? 'me'}`;
          await writeSelf(root, { actorId, displayName: name });
          print({ actorId, displayName: name });
          return;
        }
        case 'show': {
          const self = await readSelf(root);
          if (!self) throw new Error('尚未设置本地身份。运行 `jlc identity set --name <名字>`。');
          print(self);
          return;
        }
        default:
          throw new Error('用法：jlc identity <set|show>');
      }
    }

    case 'serve': {
      await ensureLayout(root);
      const portRaw = args.flags['port'];
      const port = portRaw === undefined ? 0 : Number(portRaw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('--port 必须是 0..65535 的整数');
      }
      // --agent 可重复：每个都起一个常驻 worker
      const agents = args.multiFlags?.['agent'] ?? [];
      const workers = await Promise.all(
        agents.map((agentId) => buildWorkerForCli({ agentId, root })),
      );
      const handle = await serve({ root, port, workers });
      process.stdout.write(`本地守护进程已启动：${handle.url}\n`);
      process.stdout.write(`令牌：${handle.token}\n`);
      process.stdout.write('按 Ctrl+C 停止。\n');
      const shutdown = () => {
        void handle.close().then(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      // 保持进程存活
      await new Promise<void>(() => undefined);
      return;
    }

    case 'workspace': {
      const sub = args.positional[0];
      switch (sub) {
        case 'add': {
          const name = args.positional[1];
          const target = args.positional[2];
          if (!name || !target) throw new Error('用法：jlc workspace add <name> <path>');
          await ensureLayout(root);
          const entry = await addWorkspace(root, name, target, {
            base: process.cwd(),
            ...(args.flags['title'] !== undefined ? { title: args.flags['title'] } : {}),
            ...(args.flags['description'] !== undefined
              ? { description: args.flags['description'] }
              : {}),
          });
          print(entry);
          return;
        }
        case 'list': {
          print(await listWorkspaces(root));
          return;
        }
        case 'resolve': {
          const name = args.positional[1];
          if (!name) throw new Error('用法：jlc workspace resolve <name>');
          print(await resolveWorkspace(root, name));
          return;
        }
        case 'remove': {
          const name = args.positional[1];
          if (!name) throw new Error('用法：jlc workspace remove <name>');
          const removed = await removeWorkspace(root, name);
          print({ removed, name });
          return;
        }
        case 'rename': {
          const from = args.positional[1];
          const to = args.positional[2];
          if (!from || !to) throw new Error('用法：jlc workspace rename <from> <to>');
          await ensureLayout(root);
          print(await renameWorkspace(root, from, to));
          return;
        }
        case 'status': {
          const name = args.positional[1];
          if (!name) throw new Error('用法：jlc workspace status <name>');
          print(await workspaceStatus(root, name));
          return;
        }
        case 'remote': {
          const name = args.positional[1];
          if (!name) throw new Error('用法：jlc workspace remote <name>');
          const entry = await resolveWorkspace(root, name);
          print({ name: entry.name, id: entry.id, remote: await remoteId(entry.path) });
          return;
        }
        default:
          throw new Error('用法：jlc workspace <add|list|resolve|rename|remove|status|remote>');
      }
    }

    case 'dict': {
      const sub = args.positional[0];
      const dict = await loadDictionary(dictPath());
      // 每一次 dict 命令都跑一次契约校验：缺失就拒绝
      const index = assertDictionaryContract(dict, DECLARED_CODES);
      switch (sub) {
        case 'check': {
          print({
            ok: true,
            types: dict.types.length,
            declared: DECLARED_CODES.length,
            message: '字典契约校验通过',
          });
          return;
        }
        case 'items': {
          const typeCode = args.positional[1] ?? DictCodes.MESSAGE_KIND;
          print(itemsOf(index, typeCode).map((i) => ({ code: i.code, name: i.displayName })));
          return;
        }
        case 'show': {
          const typeCode = args.positional[1];
          const itemCode = args.positional[2];
          if (!typeCode || !itemCode) throw new Error('用法：jlc dict show <typeCode> <itemCode>');
          print(itemOf(index, typeCode, itemCode));
          return;
        }
        default:
          throw new Error('用法：jlc dict <check|items|show>');
      }
    }

    case 'agent': {
      const sub = args.positional[0];

      if (sub === 'chat') {
        const conversationId = args.positional[1];
        const agentId = args.flags['agent'];
        const text = args.flags['text'];
        if (!conversationId) throw new Error('缺少 conversationId');
        if (!agentId) throw new Error('缺少 --agent <agentId>');
        if (!text) throw new Error('缺少 --text <要发送的话>');
        await ensureLayout(root);
        const outcome = await chat({ agentId, conversationId, text });
        if (!outcome.ok) process.exitCode = 1;
        return;
      }

      if (sub === 'init') {
        const agentId = args.positional[1] ?? args.flags['id'];
        if (!agentId) throw new Error('用法：jlc agent init <agentId> [--model deepseek-flash] [--window 32000]');
        await ensureLayout(root);
        const overrides: Parameters<typeof ensureAgentConfig>[2] = {};
        if (args.flags['model']) overrides.model = { ...(await loadAgentConfig(root, agentId)).model, model: args.flags['model'] };
        if (args.flags['window']) overrides.windowTokens = Number(args.flags['window']);
        if (args.flags['name']) overrides.persona = { ...(await loadAgentConfig(root, agentId)).persona, name: args.flags['name'] };
        const config = await ensureAgentConfig(root, agentId, overrides);
        const dirs = agentDirs(root, agentId);
        print({ agentId, dir: dirs.dir, config });
        return;
      }

      if (sub === 'show') {
        const agentId = args.positional[1];
        if (!agentId) throw new Error('用法：jlc agent show <agentId>');
        const config = await loadAgentConfig(root, agentId);
        const wakes = await readWakeTraces(root, agentId, 10);
        print({ agentId, config, recentWakes: wakes });
        return;
      }

      if (sub === 'config') {
        if (args.positional[1] !== 'set-key') throw new Error('用法：jlc agent config set-key <key>');
        const key = args.positional[2];
        if (!key) throw new Error('缺少 key');
        const secretsPath = `${resolveHome()}/secrets.json`;
        await ensureDir(resolveHome());
        await writeFileAtomic(secretsPath, JSON.stringify({ deepseekApiKey: key }, null, 2) + '\n');
        print({ saved: secretsPath });
        return;
      }

      throw new Error('未知子命令，可用：chat | config');
    }

    case 'conv': {
      const sub = args.positional[0];
      const conversationId = args.positional[1];
      if (!conversationId) throw new Error('缺少 conversationId');
      await ensureLayout(root);

      switch (sub) {
        case 'create': {
          const actor = requireFlag(args, 'actor');
          const kindRaw = args.flags['kind'] ?? 'human';
          if (kindRaw !== 'human' && kindRaw !== 'agent') throw new Error('--kind 只能是 human 或 agent');
          const meta = await createConversation(
            root,
            conversationId,
            [{ actorId: actor, kind: kindRaw, role: 'owner' }],
            args.flags['name'] !== undefined ? { name: args.flags['name'] } : {},
          );
          print(meta);
          return;
        }
        case 'join': {
          const actor = requireFlag(args, 'actor');
          const kindRaw = args.flags['kind'] ?? 'agent';
          if (kindRaw !== 'human' && kindRaw !== 'agent') throw new Error('--kind 只能是 human 或 agent');
          const roleRaw = args.flags['role'] ?? 'member';
          if (roleRaw !== 'owner' && roleRaw !== 'member' && roleRaw !== 'spectator') {
            throw new Error('--role 只能是 owner / member / spectator');
          }
          print(await addParticipant(root, conversationId, { actorId: actor, kind: kindRaw, role: roleRaw }));
          return;
        }
        case 'members': {
          const meta = await loadMeta(root, conversationId);
          if (!meta) throw new Error(`会话不存在：${conversationId}`);
          print(meta.participants);
          return;
        }
        case 'send': {
          const actor = requireFlag(args, 'actor');
          const text = args.flags['text'] ?? args.positional.slice(2).join(' ');
          if (!text) throw new Error('缺少 --text');
          const replyTo = optionalSeq(args, 'reply-to');
          const burstId = args.flags['burst'];
          const record = await appendMessage(root, conversationId, {
            actorId: actor,
            kind: burstId ? 'burst' : 'text',
            text,
            ...(replyTo !== undefined ? { replyToSeq: replyTo } : {}),
            ...(burstId !== undefined ? { burstId } : {}),
          });
          print(record);
          return;
        }
        case 'attach': {
          const actor = requireFlag(args, 'actor');
          const filePath = args.positional[2];
          if (!filePath) throw new Error('用法：jlc conv attach <id> --actor <actorId> <filePath>');
          const ref = await addAttachment(root, conversationId, filePath, {
            ...(args.flags['mime'] !== undefined ? { mime: args.flags['mime'] } : {}),
          });
          const record = await appendMessage(root, conversationId, {
            actorId: actor,
            kind: 'media',
            refs: [ref],
          });
          print(record);
          return;
        }
        case 'read': {
          const after = optionalSeq(args, 'after');
          const limit = optionalSeq(args, 'limit');
          const result = await readMessages(root, conversationId, {
            ...(after !== undefined ? { afterSeq: after } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          if (result.malformed.length > 0) {
            process.stderr.write(`警告：${result.malformed.length} 行无法解析\n`);
          }
          print(result.messages);
          return;
        }
        case 'defer': {
          const actor = requireFlag(args, 'actor');
          const seq = optionalSeq(args, 'seq');
          if (seq === undefined) throw new Error('缺少 --seq');
          print(await defer(root, conversationId, actor, seq));
          return;
        }
        case 'settle': {
          const actor = requireFlag(args, 'actor');
          const seq = optionalSeq(args, 'seq');
          if (seq === undefined) throw new Error('缺少 --seq');
          print(await settle(root, conversationId, actor, seq));
          return;
        }
        case 'pending': {
          const actor = requireFlag(args, 'actor');
          print(await loadCursor(root, conversationId, actor));
          return;
        }
        case 'read-upto': {
          const actor = requireFlag(args, 'actor');
          const seq = optionalSeq(args, 'seq');
          if (seq === undefined) throw new Error('缺少 --seq');
          print(await markRead(root, conversationId, actor, seq));
          return;
        }
        case 'last': {
          print({ conversationId, lastSeq: await lastSeq(root, conversationId) });
          return;
        }
        case 'flush': {
          await flushConversation(root, conversationId);
          print({ conversationId, flushed: true });
          return;
        }
        default:
          throw new Error(
            '用法：jlc conv <create|join|members|send|attach|read|defer|settle|pending|read-upto|last|flush>',
          );
      }
    }

    default:
      throw new Error(`未知命令：${command}\n\n${usage()}`);
  }
}

function usage(): string {
  return `jlc —— 本地运行时

  jlc init
  jlc workspace add <name> <path> [--title <title>] [--description <desc>]
  jlc workspace list
  jlc workspace resolve <name>
  jlc workspace rename <from> <to>
  jlc workspace status <name>
  jlc workspace remote <name>
  jlc workspace remove <name>
  jlc dict check
  jlc dict items [typeCode]
  jlc dict show <typeCode> <itemCode>
  jlc conv create <id> --actor <actorId> [--kind human|agent] [--name <name>]
  jlc conv join <id> --actor <actorId> [--kind agent|human] [--role owner|member|spectator]
  jlc conv members <id>
  jlc conv send <id> --actor <actorId> --text <text> [--reply-to <seq>] [--burst <burstId>]
  jlc conv attach <id> --actor <actorId> <filePath> [--mime <mime>]
  jlc conv read <id> [--after <seq>] [--limit <n>]
  jlc conv defer <id> --actor <actorId> --seq <seq>
  jlc conv settle <id> --actor <actorId> --seq <seq>
  jlc conv pending <id> --actor <actorId>
  jlc conv read-upto <id> --actor <actorId> --seq <seq>
  jlc conv last <id>
  jlc conv flush <id>
  jlc agent init <agentId> [--model <m>] [--window <n>] [--name <名>]  建这个 agent 的私有区
  jlc agent show <agentId>                          看它的配置与最近唤醒痕迹
  jlc agent config set-key <key>                    保存模型 key 到 ~/.jlc/secrets.json
  jlc agent chat <conversationId> --agent <agentId> --text <话>   让 agent 真的跑一轮
  jlc serve [--port <n>] [--agent <id>]...                        启动守护进程；--agent 可重复，
                                                                 每个都起一个常驻 agent（有消息就醒）

环境变量：
  JLC_HOME  覆盖 ~/.jlc
  JLC_DICT  覆盖字典文件路径
`;
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`错误：${message}\n`);
  process.exitCode = 1;
});

// 避免 unused import 警告：existsSync 仅用于后续扩展
void existsSync;
