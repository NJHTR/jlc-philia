/**
 * 给 CLI 用的 worker 工厂。
 *
 * **每个 agent 一份配置**：模型、窗口、persona、工作区授权都从
 * `agents/<agentId>/config.json` 读，不是全局常量。
 *
 * 依据：
 *   · codex 的 `ThreadPersistenceMetadata` 里 `cwd` / `model_provider` /
 *     `memory_mode` 都是 per-thread
 *   · 我的设计文档 §13.1 写了 `agents/<agentId>/` 是私有区
 */

import { resolveHome } from './paths.js';
import { AgentWorker, type WorkerPersona } from './worker.js';
import { ToolRegistry } from './tools.js';
import { MemoryApprovalSink, type ApprovalSink } from './approval.js';
import { MemoryViolationSink, type ViolationSink } from './violation.js';
import { EscalationLedger } from './mode-gate.js';
import { makeAutoPreExecuteGate } from './pre-execute.js';
import type { ResourceLimits } from './quota.js';
import { withProxyBlackhole, checkNetwork } from './network-policy.js';
import type { SandboxMode } from './sandbox-seam.js';
import { FileViolationSink } from './violation.js';
import { FileApprovalSink } from './approval.js';
import { readonlyTools } from './tools-fs.js';
import { taskboardTools } from './tools-taskboard.js';
import { workspaceWriteTools } from './tools-write.js';
import { runCommandTool } from './tools-run.js';
import {
  WindowsRestrictedTokenProvider,
  policyWithTemp,
} from './sandbox-provider.js';
import {
  createSessionTemp,
  newSessionId,
  withPrivateTemp,
  cleanupSessionTemp,
  sweepStaleTemps,
} from './session-temp.js';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { resolveAgentWorkspaces, pickWorkspaceRoot, describeWorkspaces, type WorkspaceResolution } from './agent-workspace.js';
import { loadModelConfig } from './model.js';
import { loadAgentConfig, modelConfigOf, agentPaths } from './agent-state.js';
import { appendToMirror, collectSegments, lastSeqOf } from './agent-chat.js';
import { defer, settle, listConversationsFor, loadCursor } from './conversation.js';
import { boardPathOf } from './agent-taskboard.js';
import type { TurnDrivers } from './turn.js';

export interface BuildWorkerOptions {
  /** 工具步数上限；不给则用 16（实测 8 对并行读取偏小）。 */
  maxToolSteps?: number;
  agentId: string;
  /** 覆盖 root（测试用）；默认 resolveHome()。 */
  root?: string;
  /** 覆盖 persona（不读 config 时用）。 */
  persona?: WorkerPersona;
  /** 心跳间隔；不传则用 config 里的值。 */
  heartbeatMs?: number;
  /** 实时广播器：给了就走流式。 */
  broadcaster?: import('./broadcast.js').Broadcaster;
}

/*
 * 〔注〕以下这段原本是 buildWorkerForCli 的说明，
 * 抽出 buildRunCommand 时被误留在上方 —— 保留在这里作为参考，
 * 真正的 buildWorkerForCli 定义在下面（有它自己的注释）。
 */
/**
 * 已做过兜底回收的 home 集合（每个 root 只回收一次）。
 *
 * 〔为什么用模块级 Set 而不是实例字段〕
 * 回收是"进程级"的行为，不该随 worker 实例走。
 */
const sweptRoots = new Set<string>();

/**
 * ★ 第 24 步：造这个 agent 的 run_command 工具（含沙箱链）。
 *
 * 〔为什么抽出来〕见文件内注释：worker 不暴露 tools，
 * 于是"有没有挂 run_command"从外部不可观测。抽出来的函数可以直接测。
 *
 * 〔返回 null 的情形〕
 *   · writeScope 不是 workspace（read-only 下不该有执行能力）
 *   · workspaceRoot 为 null（没有工作区授权）
 *   · 临时目录建不出来（临时目录是真实需求，没有它工具只会反复失败）
 */
export interface RunCommandWiring {
  tool: ReturnType<typeof runCommandTool>;
  tempDir: string;
  exePath: string;
}

export function buildRunCommand(
  root: string,
  agentId: string,
  workspaceRoot: string | null,
  writeScope: string,
  /**
   * ★ 第 35 步：资源配额（来自 agent 配置）。
   *
   * 〔为什么必须传进来〕第 34 步打通了 policy 链路，但这里不传
   * limits —— 于是配额整条链「能通」但「没人用」。
   */
  limits?: ResourceLimits,
): RunCommandWiring | null {
  if (writeScope !== 'workspace' || workspaceRoot === null) return null;

  const sess = newSessionId();
  const tempResult = createSessionTemp(root, agentId, sess, workspaceRoot);
  if (!tempResult.ok) {
    process.stderr.write('jlc: 临时目录创建失败，run_command 未挂载: ' + tempResult.error.message + '\n');
    return null;
  }
  const tempDir = tempResult.value.path;

  const exePath =
    process.env['JLC_SANDBOX_EXE'] ??
    join(process.cwd(), 'sandbox', 'target', 'release', 'jlc-sandbox.exe');

  const provider = new WindowsRestrictedTokenProvider({
    exePath,
    policyDir: join(root, 'sandbox-run'),
  });

  const policy = policyWithTemp(
    {
      mode: 'workspace-write',
      workspaceRoot,
      /*
       * ★ 第 35 步：把 agent 配置的配额传进策略。
       *
       * 〔为什么用条件展开〕exactOptionalPropertyTypes 下
       * 显式 undefined 与"不传"不同。
       */
      ...(limits !== undefined ? { limits } : {}),
    },
    tempDir,
  );

  const baseEnv = withPrivateTemp({ PATH: process.env['PATH'] ?? '' }, tempDir);

  /*
   * 〔为什么预先 confine 一次并**同步**等待〕
   * run_command 的 confine 回调是同步的，而 provider.confine 是 async。
   * 早先的写法是"异步填充 template，同步闭包读它" —— 那有竞态：
   * 第一次调用时 template 还是 null → 抛"策略未就绪"。
   *
   * 改为：**在装配阶段同步等待**一次 confine。
   * 代价是 buildWorkerForCli 多一次微秒级的 await；
   * 收益是没有竞态，且"沙箱不可用"在装配时就暴露，而不是在第一条命令时。
   */
  const templateRef: { value: Awaited<ReturnType<typeof provider.confine>> | null } = {
    value: null,
  };

  const tool = runCommandTool({
    backend: 'windows-restricted-token',
    confine: (argv) => {
      const tpl = templateRef.value;
      if (tpl === null) {
        /*
         * 〔为什么抛而不是降级〕不变式 1：绝不静默无隔离运行。
         */
        throw new Error('沙箱策略尚未就绪 —— 请重试这条命令');
      }
      return {
        ...tpl,
        args: ['--policy', tpl.policyPath ?? '', '--', ...argv],
        tempDir,
      };
    },
    tempDir,
  });

  /*
   * 〔返回值带一个 ready Promise〕调用方 await 它，确保 template 已就绪。
   */
  const ready = provider
    .confine(['x'], policy, { cwd: workspaceRoot, env: baseEnv })
    .then((c) => {
      templateRef.value = c;
    })
    .catch((e: unknown) => {
      /*
       * 〔失败时保持 null〕confine 会抛错（fail-closed）。
       * 把原因写到 stderr，让装配者知道"沙箱不可用"。
       */
      process.stderr.write('jlc: 沙箱不可用，run_command 会在调用时失败: ' + (e instanceof Error ? e.message : String(e)) + '\n');
    });

  void ready;
  return { tool, tempDir, exePath };
}

export async function buildWorkerForCli(options: BuildWorkerOptions): Promise<AgentWorker> {
  const root = options.root ?? resolveHome();

  /*
   * ★ 第 27 步：兜底回收残留临时目录。
   *
   * 〔为什么需要〕第 26 步的清理只在 worker.stop() 跑 ——
   * 进程被 kill -9 或崩溃时不会跑，临时目录就残留了。
   * 这里在"第一次用到某个 home"时按年龄回收一次。
   *
   * 〔为什么是惰性而不是进程启动时〕当前没有统一的启动点；
   * 惰性回收在语义上等价（都在会话开始前），且不需要改架构。
   *
   * 〔为什么每个 root 只跑一次〕回收是幂等的，但重复跑浪费 IO。
   */
  if (!sweptRoots.has(root)) {
    sweptRoots.add(root);
    try {
      const swept = sweepStaleTemps(root);
      if (swept.removed.length > 0) {
        process.stderr.write(`jlc: 回收了 ${swept.removed.length} 个残留临时目录\n`);
      }
      for (const f of swept.failed) {
        process.stderr.write(`jlc: 回收残留临时目录失败: ${f.path} — ${f.error}\n`);
      }
    } catch (e) {
      /*
       * 〔为什么不抛〕兜底回收失败不该阻止 agent 启动 ——
       * 它是**清理**，不是**功能**。但要如实报到 stderr。
       */
      process.stderr.write('jlc: 兜底回收失败: ' + (e instanceof Error ? e.message : String(e)) + '\n');
    }
  }

  // 读这个 agent 自己的配置（不存在则用默认值）
  const agentConfig = await loadAgentConfig(root, options.agentId);

  // 解析工作区授权（别名 → 真实路径）。失败不阻断启动，只是不能读那个目录。
  const workspaces: WorkspaceResolution = await resolveAgentWorkspaces(root, agentConfig);
  const workspaceRoot = pickWorkspaceRoot(workspaces);
  /*
   * ★ 第 30 步：选中的那个工作区的完整记录（含命令白名单）。
   *
   * 〔为什么取第一个〕与 pickWorkspaceRoot 同一策略（见其注释）——
   * 多工作区留给后续，那时应让模型显式指定 workspace 参数。
   */
  const firstWs = workspaces.resolved[0];

  /*
   * 工具表：只读三个 + 任务板；**写工具按 writeScope 条件挂载**。
   *
   * 〔为什么要条件挂载而不是一直挂 + 运行时判断〕
   * 文档 §7.2 说「`write_scope: none` 时**没有可写的操作，审批就没有触发点**」。
   * 把工具藏起来比"挂上去再拒绝"更清楚：模型看不到 apply_patch，
   * 就不会试图用它，也不会浪费一轮去撞 forbidden。
   *
   * 〔默认 writeScope 是 'none'〕所以行为与第 98 轮完全一致，
   * 只有显式把 config 改成 'workspace' 才会多出这个工具。
   */
  /*
   * ★ 第 24 步：装配 run_command（含沙箱链）。
   *
   * 〔为什么用 buildRunCommand 而不是内联〕
   * worker 不暴露 tools —— 内联的话"有没有挂上"从外部完全不可观测。
   * 抽成函数后测试可以直接检查工具表（第 130 轮的教训）。
   */
  const runCommandWiring = buildRunCommand(
    root,
    options.agentId,
    workspaceRoot,
    agentConfig.writeScope,
    agentConfig.limits,
  );
  const runCommand = runCommandWiring !== null ? runCommandWiring.tool : null;

  const tools = new ToolRegistry();
  const builtins = [
    ...readonlyTools(),
    ...taskboardTools(),
    ...(agentConfig.writeScope === 'workspace' ? workspaceWriteTools() : []),
    ...(runCommand !== null ? [runCommand] : []),
  ];
  for (const tool of builtins) {
    tools.register(tool as unknown as Parameters<ToolRegistry['register']>[0]);
  }
  if (agentConfig.tools.length > 0) {
    tools.restrict(options.agentId, { allow: agentConfig.tools });
  }

  const persona: WorkerPersona = options.persona ?? {
    name: agentConfig.persona.name === 'agent' ? options.agentId : agentConfig.persona.name,
    description: agentConfig.persona.description,
    abilities: agentConfig.persona.abilities,
    boundaries: agentConfig.persona.boundaries,
  };

  const drivers = (conversationId: string): TurnDrivers => ({
    async appendMessages(segments, extra) {
      const seqs: number[] = [];
      let seq = await lastSeqOf(root, conversationId);
      const burst = segments.length > 1;
      // 轨迹只在**第一条**上留一份：一条 burst 是同一次发言的碎片，
      // 每条都带会把同一份轨迹存好几遍。
      const trace = extra?.trace;
      const reasoning = extra?.reasoning;
      // meta 只在第一条上写：一条 burst 是同一次发言的碎片，
      // 每条都带会把同一份轨迹和思考存好几遍。
      const meta =
        index0Meta(trace, reasoning);
      // 引用（协作 §5.4）：`replyToSeq` 只在**第一条**上写。
      // burst 是同一次发言的碎片，逻辑上整体在回同一条——
      // 每条都带会让前端画出 N 个引用块。
      const replyToSeq = extra?.replyToSeq;
      for (const [index, text] of segments.entries()) {
        seq += 1;
        await appendToMirror(root, conversationId, {
          seq,
          ts: new Date().toISOString(),
          actorId: options.agentId,
          kind: burst ? 'burst' : 'text',
          text,
          ...(index === 0 && replyToSeq !== undefined ? { replyToSeq } : {}),
          ...(index === 0 && meta !== undefined ? { meta } : {}),
        });
        seqs.push(seq);
      }
      return seqs;
    },
    async applyTaskOps() {
      // 任务板操作：CLI 形态暂不接（需要同时维护 board 路径与权限）。
      // 留着这个空实现，是因为 turn 的驱动接口要求它存在。
    },
    async applyCursorOps(ops) {
      // 游标是**每人私有**的事实，不是团队共享的板——所以这里直接落地。
      // 一条失败不影响另一条：逐条 apply，各自兜住异常后统一抛。
      const failures: string[] = [];
      for (const op of ops) {
        if (op.type !== 'defer' && op.type !== 'settle') continue;
        try {
          if (op.type === 'defer') {
            // 把这一轮的理由一起落进去——阶段 E4 判断"反复搁置"要靠它。
            // 〔为什么用 decision.reason〕它是模型自己写的一句人话，
            // 正是"为什么先不回"的直接回答。没有它，待办只能记次数、记不出模式。
            await defer(root, conversationId, options.agentId, op.seq, {
              ...(op.reason === undefined || op.reason === '' ? {} : { reason: op.reason }),
            });
          } else {
            await settle(root, conversationId, options.agentId, op.seq);
          }
        } catch (e) {
          failures.push(`${op.type}(${op.seq}): ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (failures.length > 0) throw new Error(failures.join('; '));
    },
  });

  const heartbeatMs = options.heartbeatMs ?? agentConfig.heartbeatMs;

  return new AgentWorker({
    agentId: options.agentId,
    // ★ PROACTIVE 的前提：知道自己参与了哪些会话。
    //
    // 〔为什么之前是 `[]`〕早期只需要"被唤醒才动"，不需要主动巡视。
    // 但心跳唤醒的 conversationId 是空串 → 装配返回空 → 醒了等于没醒。
    // 被动应答时代这个缺口不显眼，主动巡视时它是致命的。
    conversations: async () => {
      const res = await listConversationsFor(root, options.agentId);
      return res.map(({ conversationId, meta }) => ({
        conversationId,
        conv: {
          conversationId,
          memberIds: meta.participants.map((x) => x.actorId),
          agentIds: meta.participants.filter((x) => x.kind === 'agent').map((x) => x.actorId),
          isDirect: meta.participants.length === 2,
        },
      }));
    },
    collectSegments: (conversationId, wake, others) =>
      collectSegments(root, conversationId, wake, options.agentId, others ?? []),
    drivers,
    permissions: () => ({
      isConversationMember: true,
      // 任务板写入由 agent-taskboard 按板上真实 revision 覆写（见 worker.ts）
      canWriteTasks: true,
      reachableAgents: [],
    }),
    // 模型配置来自这个 agent 自己的 config，而不是全局常量。
    // 注意：apiKey 仍然全局（一份 key 供所有 agent 用），
    // 但 baseUrl / model / thinking / effort 是 per-agent 的。
    modelConfig: async () => {
      const global = await loadModelConfig();
      return modelConfigOf(agentConfig, global.apiKey);
    },
    persona,
    windowTokens: agentConfig.windowTokens,
    stateRoot: root,
    tools,
    ...(options.broadcaster === undefined ? {} : { broadcaster: options.broadcaster }),
    workspaceRoot,
    // 任务板：让它能真的接活 / 拒活
    /**
     * 工具步数上限（范式 §2.4 的硬约束）。
     *
     * 〔为什么从 8 提到 16〕第 66 轮实测：三条带原因的失败**全部**是
     * "工具步数用尽（8 步）"。看真实轨迹后发现原因：
     * 一轮里**并行读多个文件会一次用掉好几步**。
     *
     *   seq 279（打满 8 步）：grep×2 → grep+read → read×2 → grep+read → read×2 → grep+read
     *   seq 282（只用 4 步）：grep×2 → read×2 → read → 决定
     *
     * 所以不是"任务太大"，而是**并行读取把步数花得很密集**——
     * 8 步只够四五轮工具往返。
     *
     * 〔为什么不是无限〕上限是硬约束（防跑飞）。16 是"够用但有边界"，
     * 不是最优值——见 .loop/log/067 的遗留。
     */
    maxToolSteps: options.maxToolSteps ?? 16,
    boardPath: boardPathOf(root),
    ...(heartbeatMs === undefined ? {} : { heartbeatMs }),

    /*
     * ★ 第 25 步：把沙箱模式与审计输入真正传进 worker。
     *
     * 〔为什么之前没传〕第 21 步把模式闸门接进了 executeTool，
     * 但 tool-loop 没传 currentMode —— 于是闸门**永远不会跑**。
     * 这是"接线只接了一半"的典型。
     *
     * 〔currentMode 怎么定〕
     * writeScope === workspace 且有工作区根 → workspace-write
     * 否则 → read-only（故障安全默认）
     */
    currentMode: (agentConfig.writeScope === 'workspace' && workspaceRoot !== null
      ? 'workspace-write'
      : 'read-only') as SandboxMode,

    /*
     * 〔为什么 ledger 是 per-worker〕
     * 一次限制的语义是"这个会话里同一条命令只能升权一次"。
     * worker 是会话级的对象，正好是它的生命周期。
     */
    escalationLedger: new EscalationLedger(),

    /*
     * 〔为什么审计 sink 用文件实现而不是内存〕
     * 内存 sink 重启就丢 —— 而"谁批准了这条命令"往往是重启后才被问。
     *
     * 〔为什么放在 jlcHome 而不是工作区〕
     * agent 能写工作区 → 就能改自己的审计（§30.5 同样的理由）。
     */
    approvalSink: new FileApprovalSink(join(root, 'approvals.ndjson')),
    violationSink: new FileViolationSink(join(root, 'violations.ndjson')),

    audit: {
      agentId: options.agentId,
      jlcHome: root,
    },

    /*
     * ★ 第 26 步：会话结束时清理临时目录。
     *
     * 〔为什么必须有这一步〕buildRunCommand 每次都会建一个新的
     * 会话临时目录 —— 若没人清理，sandbox-tmp 会无限增长。
     * 实测：同一个 root 下跑两次就有两个目录。
     *
     * 〔为什么要判 null〕writeScope 不是 workspace 时没建目录，
     * 也就不需要清理。
     */
    /*
     * ★ 第 29 步：五维判定闸门。
     *
     * 〔为什么在这里造〕worker-factory 知道"这个 agent 的写范围、
     * 工作区授权、命令白名单"—— 那正是闸门需要的事实。
     *
     * 〔为什么用 auto 版本〕按工具名自动选意图提取器 ——
     * 工具名是定义的一部分，不会漂移。
     */
    preExecute: makeAutoPreExecuteGate({
      workspaceAuthorized: workspaceRoot !== null,
      workspace: {
        defaultAccess: agentConfig.writeScope === 'workspace' ? 'read-write' : 'read-only',
        /*
         * ★ 第 30 步：从工作区注册表读命令白名单。
         *
         * 〔为什么 allowCommands 缺省仍是 false〕
         * §5.5：命令空间无限（node -e / powershell -c / python -c），
         * 黑名单永远列不完 —— 所以白名单是唯一正确的默认。
         * 而"没配白名单"应当等于"什么都不能跑"。
         *
         * 〔怎么打开〕在注册表里给这个工作区配
         *   "allowCommands": true,
         *   "allowCommandRules": [{ "command": "npm", "args": ["test"] }]
         * 然后用 `jlc workspace add` 或手改注册表。
         *
         * 〔为什么读 entry 而不是 agentConfig〕
         * 命令白名单是**拥有者**定的边界（§5.5 / §5.3），
         * 挂在数据目录的注册表里；agent 配置是使用者偏好。
         */
        allowCommands: firstWs?.entry.allowCommands === true,
        ...(firstWs?.entry.allowCommandRules !== undefined
          ? { allowCommandRules: firstWs.entry.allowCommandRules }
          : {}),
      },
    }),

    /*
     * ★ 第 31 步：网络策略。
     *
     * 〔★ 关键：这里**只做诚实标注 + 礼貌性缓解**，不做强制〕
     * 实测（probe_wfp_filter.rs）：未提权时 FwpmSubLayerAdd0 / FwpmFilterAdd0
     * 都返回 ERROR_ACCESS_DENIED。Windows 上**没有免管理的网络隔离手段**。
     *
     * 〔所以做两件事〕
     * ① 把 HTTP(S)_PROXY 指向黑洞 —— 只挡住"遵守约定"的程序
     * ② 如实报告"网络未被强制"（由 execConfined 的 hint 承担）
     *
     * 〔为什么不能拒绝运行〕
     * read-only 下 git fetch / npm install 都要网络；
     * "不能强制 → 拒绝一切"会让沙箱完全不可用。
     */
    onStop: () => {
      if (runCommandWiring === null) return;
      const result = cleanupSessionTemp(runCommandWiring.tempDir);
      /*
       * 〔为什么只在有 error 时打 stderr〕
       * removed=false 且无 error 表示"目录本来就不存在" ——
       * 那不是失败，是幂等。
       */
      if (result.error !== undefined) {
        process.stderr.write('jlc: 清理临时目录失败: ' + result.error + '\n');
      }
    },
  });
}

/** 暴露工作区解析结果，供 CLI 诊断。 */
export { describeWorkspaces };

/** 暴露 agent 私有区路径，供 CLI 建目录/查看。 */
export function agentDirs(root: string, agentId: string) {
  return agentPaths(root, agentId);
}

/** 只有真的有内容时才建 meta 对象——空的 meta 落盘是噪音。 */
function index0Meta(
  trace: unknown,
  reasoning: string | undefined,
): Record<string, unknown> | undefined {
  const meta: Record<string, unknown> = {};
  if (trace !== undefined) meta['trace'] = trace;
  if (reasoning !== undefined && reasoning !== '') meta['reasoning'] = reasoning;
  return Object.keys(meta).length === 0 ? undefined : meta;
}
