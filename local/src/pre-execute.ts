/**
 * 生产闸门：把五维判定接进 `executeTool` 的 `preExecute`（§17 第 29 步）。
 *
 * ══════════════════════════════════════════════════
 * 为什么需要这个文件
 * ══════════════════════════════════════════════════
 *
 * 第 3 步写了 `permission-check.ts`（492 行，46 条测试）——
 * 五维判定：授权 / 访问级别 / 路径 deny / 工具三态 / 参数模式。
 *
 * 第 28 步之后它仍然**没有调用者**：
 *
 * ```text
 * checkAction 的调用者：0（除测试）
 * worker-factory 的 preExecute：undefined
 * ```
 *
 * 于是 `writeScope`、`denyWrite`、命令白名单**在生产路径上全都没生效**。
 *
 * ══════════════════════════════════════════════════
 * 它做什么
 * ══════════════════════════════════════════════════
 *
 * ```text
 * preExecute(def, args)
 *   → 从 def 与 args 推出"这次调用想干什么"
 *   → 调 checkAction
 *   → allow    → { kind: 'allow' }
 *   → forbidden → { kind: 'deny', reason }
 *   → prompt   → { kind: 'ask', reason }
 * ```
 *
 * ══════════════════════════════════════════════════
 * ★★ 一个关键的难点：从 args 推出维度
 * ══════════════════════════════════════════════════
 *
 * `checkAction` 需要：
 *   · `writePath` / `readPath`（路径 deny 判定）
 *   · `argv`（命令白名单判定）
 *   · `tool`（工具三态判定）
 *
 * 而 `args` 是**工具自定义的**（`apply_patch` 是 `{patch}`，
 * `run_command` 是 `{program,args}`）。
 *
 * **所以需要每个工具声明"从 args 提取哪些维度"。**
 *
 * 这正是 `permission` 字段该扩展的地方 —— 但它现在只有
 * `workspace` 与 `requireApproval`。
 *
 * 〔为什么不在本文件里 switch (toolName) 硬编码〕
 * 那会让"加一个工具"必须同时改两个地方（工具定义 + 闸门），
 * 而漏改的表现是**静默不检查**。那是最危险的默认。
 */

import {
  checkAction,
  type Access,
  type AgentPermission,
  type WorkspacePolicy,
} from './permission-check.js';
import type { PreExecuteDecision, ToolDefinition } from './tools.js';

// ── ★ 工具如何声明"我的参数里有什么" ────────────────

/**
 * 从工具参数里提取判定所需的维度。
 *
 * 〔为什么返回的都是"可选"〕
 * 不同工具需要的维度不同：`read_file` 只有 `readPath`，
 * `apply_patch` 有多个 `writePath`，`run_command` 有 `argv`。
 *
 * 〔为什么要支持多个路径〕
 * `apply_patch` 一次可能改多个文件 —— 每个都要检查。
 * 只检查第一个是漏洞。
 */
export interface ToolIntent {
  /** 要写的路径（相对工作区根）。可能多个。 */
  writePaths?: readonly string[];
  /** 要读的路径。可能多个。 */
  readPaths?: readonly string[];
  /** 要执行的命令 argv。 */
  argv?: readonly string[];
}

/**
 * 工具如何声明自己的意图提取器。
 *
 * 〔为什么放在工具定义上而不是闸门里〕
 * ① 工具作者最清楚自己的参数形状
 * ② 加工具时只需改一处
 * ③ 漏声明会被类型检查提醒（下次实现时）
 */
export type IntentExtractor = (args: unknown) => ToolIntent;

// ── ★ 闸门的输入 ────────────────────────────────────

export interface GateContext {
  /** 这个 agent 是否被授权访问该工作区。 */
  workspaceAuthorized: boolean;
  /** 工作区策略。 */
  workspace: WorkspacePolicy;
  /** agent 侧权限（可选）。 */
  agent?: AgentPermission;
}

export interface PreExecuteGateOptions extends GateContext {
  /**
   * 从工具参数提取意图。
   *
   * 〔不给时怎么办〕**按"只有 tool 维度"处理** ——
   * 即只检查工具级三态，不做路径/命令判定。
   *
   * **这是"少检查"的降级，必须让调用方知道。**
   */
  extract?: IntentExtractor;
}

// ── ★★ 闸门 ─────────────────────────────────────────

/**
 * 造一个 `preExecute` 闸门。
 *
 * 〔返回什么〕可直接传给 `executeTool` 的 `options.preExecute`。
 *
 * 〔为什么不在这里做审批〕
 * 本闸门只回答"策略允许吗"。需要审批时返回 `ask`，
 * 由 `executeTool` 的第 28 步逻辑决定"有没有通道、谁来批"。
 * **职责分开：策略判定 vs 审批流程。**
 */
export function makePreExecuteGate(
  opts: PreExecuteGateOptions,
): (def: ToolDefinition, args: unknown) => PreExecuteDecision {
  return (def, args) => {
    /*
     * ① 提取意图。
     *
     * 〔为什么失败时按"无意图"处理〕
     * 提取器是我们自己的代码，抛错意味着有 bug。
     * 那时刻度应当是"少检查"还是"全拒绝"？
     *
     * **选"全拒绝"**：提取器 bug 不应该让策略静默失效。
     * 但那会让工具完全不可用 —— 所以错误信息要清楚。
     */
    let intent: ToolIntent;
    if (opts.extract !== undefined) {
      try {
        intent = opts.extract(args);
      } catch (e) {
        return {
          kind: 'deny',
          reason: `无法从参数提取判定所需信息（闸门自身问题）：${
            e instanceof Error ? e.message : String(e)
          }`,
        };
      }
    } else {
      intent = {};
    }

    /*
     * ② 路径：逐个检查。
     *
     * 〔为什么逐个而不是只查第一个〕
     * `apply_patch` 一次改多个文件 —— 只查第一个是漏洞。
     */
    for (const p of intent.writePaths ?? []) {
      const v = checkAction({
        workspaceAuthorized: opts.workspaceAuthorized,
        workspace: opts.workspace,
        ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
        tool: def.name,
        writePath: p,
      });
      if (v.kind === 'forbidden') {
        return { kind: 'deny', reason: `${v.reason}（路径：${p}）` };
      }
      if (v.kind === 'prompt') return { kind: 'ask', reason: v.reason };
    }

    for (const p of intent.readPaths ?? []) {
      const v = checkAction({
        workspaceAuthorized: opts.workspaceAuthorized,
        workspace: opts.workspace,
        ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
        tool: def.name,
        readPath: p,
      });
      if (v.kind === 'forbidden') {
        return { kind: 'deny', reason: `${v.reason}（路径：${p}）` };
      }
      if (v.kind === 'prompt') return { kind: 'ask', reason: v.reason };
    }

    /*
     * ③ 命令白名单。
     *
     * 〔为什么有 argv 时才检查〕
     * 没有 argv 说明这个工具不是 run_command。
     * 对它做命令检查会把"所有非命令工具"当成"命令不在白名单"。
     */
    if (intent.argv !== undefined) {
      const v = checkAction({
        workspaceAuthorized: opts.workspaceAuthorized,
        workspace: opts.workspace,
        ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
        tool: def.name,
        argv: intent.argv,
      });
      if (v.kind === 'forbidden') return { kind: 'deny', reason: v.reason };
      if (v.kind === 'prompt') return { kind: 'ask', reason: v.reason };
    }

    /*
     * ④ 工具级三态（仅 tool 维度）。
     *
     * 〔为什么要单独再过一遍〕
     * 若 intent 里没有任何路径与 argv（例如任务板工具），
     * 上面的循环一次都不跑 —— 于是工具级 denyTools 不会被检查。
     *
     * **必须有一个至少检查 tool 维度的调用。**
     */
    const toolOnly = checkAction({
      workspaceAuthorized: opts.workspaceAuthorized,
      workspace: opts.workspace,
      ...(opts.agent !== undefined ? { agent: opts.agent } : {}),
      tool: def.name,
    });
    if (toolOnly.kind === 'forbidden') return { kind: 'deny', reason: toolOnly.reason };
    if (toolOnly.kind === 'prompt') return { kind: 'ask', reason: toolOnly.reason };

    return { kind: 'allow' };
  };
}

// ── ★ 两个现成的提取器 ───────────────────────────────

/**
 * `apply_patch` 的意图：补丁里所有文件的路径。
 *
 * 〔为什么自己解析而不是复用 parsePatch〕
 * 那个函数会抛错（补丁格式错）—— 而闸门不该因为"补丁写错"
 * 就拒绝（那是 `invalid` 的事，让工具自己报）。
 *
 * 所以这里做**最小提取**：只找 `*** Add File:` / `*** Update File:` 行。
 */
export function extractPatchIntent(args: unknown): ToolIntent {
  if (typeof args !== 'object' || args === null) return {};
  const patch = (args as { patch?: unknown }).patch;
  if (typeof patch !== 'string') return {};

  const paths: string[] = [];
  for (const line of patch.split('\n')) {
    const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim());
    if (m?.[1] !== undefined) paths.push(m[1].trim());
  }
  return paths.length > 0 ? { writePaths: paths } : {};
}

/**
 * `run_command` 的意图：命令 argv。
 *
 * 〔为什么把 program 与 args 拼成一个数组〕
 * `checkAction` 的 `commandMatchesRule` 期望 `argv[0]` 是命令名。
 */
export function extractRunCommandIntent(args: unknown): ToolIntent {
  if (typeof args !== 'object' || args === null) return {};
  const a = args as { program?: unknown; args?: unknown };
  if (typeof a.program !== 'string') return {};
  const rest = Array.isArray(a.args) ? a.args.filter((x): x is string => typeof x === 'string') : [];
  return { argv: [a.program, ...rest] };
}

/**
 * 读工具的意图：`path` 参数。
 */
export function extractReadIntent(args: unknown): ToolIntent {
  if (typeof args !== 'object' || args === null) return {};
  const p = (args as { path?: unknown }).path;
  return typeof p === 'string' ? { readPaths: [p] } : {};
}

// ── ★ 便捷：按工具名选提取器 ─────────────────────────

/**
 * 按工具名选提取器。
 *
 * 〔为什么允许"没有提取器"〕
 * 任务板工具只写自己的板（不在工作区），不需要路径/命令判定。
 * 但**工具级三态仍要检查** —— 那是 `makePreExecuteGate` 的 ④。
 */
export function defaultExtractor(toolName: string): IntentExtractor {
  switch (toolName) {
    case 'apply_patch':
      return extractPatchIntent;
    case 'run_command':
      return extractRunCommandIntent;
    case 'read_file':
    case 'grep':
    case 'list':
      return extractReadIntent;
    default:
      return () => ({});
  }
}

/**
 * 造一个"按工具名自动选提取器"的闸门。
 *
 * 〔为什么这是便利函数而不是默认行为〕
 * 显式传提取器更好（工具作者清楚自己的参数）。
 * 但生产装配时按名字选更省事 —— 而名字是工具定义的一部分，不会漂移。
 */
export function makeAutoPreExecuteGate(
  opts: GateContext,
): (def: ToolDefinition, args: unknown) => PreExecuteDecision {
  return (def, args) => {
    const gen = makePreExecuteGate({ ...opts, extract: defaultExtractor(def.name) });
    return gen(def, args);
  };
}
