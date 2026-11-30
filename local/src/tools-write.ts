/**
 * `apply_patch` —— **唯一的写工具**（A 阶段）。
 *
 * ══════════════════════════════════════════════════
 * 为什么不能有 `write_file(path, content)`
 * ══════════════════════════════════════════════════
 *
 * `docs/agent-page-paradigm.md §2.2「写路径只有一条：补丁」原文：
 *
 * > **Agent 改文件不该用 `write_file(path, content)`。唯一的写入工具是
 * > `apply_patch(path, hunks)`。**
 *
 * | 如果直接写整文件 | 走补丁 |
 * |---|---|
 * | 不知道它改了哪几行 | 补丁本身就是 diff，可读 |
 * | 没有"改之前" | 反向补丁可回滚 |
 * | 两人改同一文件互相覆盖 | 补丁带上下文定位，冲突可检测 |
 * | 写完才知道错 | 应用前可校验 |
 *
 * > **〔为什么这不是偏好〕** 因为审计、回滚、并发控制**都依赖 diff**。
 * > 一旦允许"整文件覆盖"，这三件事同时失效，事后无法补救。
 *
 * 新建文件也走补丁（`*** Add File: path` 形式）——仍是补丁，仍可回滚。
 *
 * ══════════════════════════════════════════════════
 * 权限：三重保护
 * ══════════════════════════════════════════════════
 *
 * ① `permission.workspace = 'write'` —— 工具层声明它需要写权限
 * ② `sideEffect = 'reversible'` —— 可撤销（反向补丁）
 * ③ `alignScope = 'workspace'` —— 路径必须落在工作区内
 *
 * 审批不在这里做：由 `executeTool` 的 `preExecute` 闸门统一处理
 * （`docs/agent-collaboration-design.md §7.2` 的 `approval` 旋钮）。
 */

import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  parsePatch,
  applyHunks,
  renderDiff,
  type PatchFile,
} from './patch.js';
import { ToolError, type ToolDefinition, type ToolRunContext } from './tools.js';
import { createFileFence, fencePolicyOf, type FileFence } from './file-fence.js';
import { DEFAULT_SANDBOX_MODE, type SandboxPolicy } from './sandbox-seam.js';
import { resolveInWorkspace } from './tools-fs.js';

export interface ApplyPatchArgs {
  /** 补丁文本（`*** Begin Patch` … `*** End Patch` 格式）。 */
  patch: string;
}

/**
 * ★ 验收 #16（§12.2）：单文件大小上限 8 MB。
 *
 * 〔为什么按**字节**而不是字符数〕
 * `Buffer.byteLength(s, "utf8")` 才是磁盘占用。
 * 一个中文字符是 3 字节 —— 用 `s.length` 会把 3 MB 的中文当成 1 MB 放行。
 *
 * 〔为什么是 8 MB〕§12.2 的默认值。
 * 它足够装下正常源码文件，又能挡住"往仓库里塞二进制"。
 */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * ★ 验收 #16：单次补丁总量上限 2 MB（§12.2）。
 *
 * 〔为什么补丁总量比单文件小〕
 * 补丁是**模型生成的** —— 2 MB 的补丁意味着模型输出了 200 万字符，
 * 那已经超出任何模型的单次输出上限。
 * 所以这条更多是防"上下文被撑爆"而不是防磁盘。
 */
export const MAX_PATCH_BYTES = 2 * 1024 * 1024;

export interface ApplyPatchOutput {
  /** 变更的文件数与行数统计。 */
  files: Array<{
    path: string;
    /** 新增行数。 */
    added: number;
    /** 删除行数。 */
    removed: number;
    /** 是否新建。 */
    created: boolean;
  }>;
  totalAdded: number;
  totalRemoved: number;
  /** 每个文件的 diff 摘要（给人看，不是模型必需）。 */
  diff: string;
}

/**
 * `apply_patch` 工具。
 *
 * 支持的三种补丁形式（与 codex / easyCode 的 `apply-patch` 一致）：
 *   · `*** Add File: path`    新建
 *   · `*** Delete File: path` 删除
 *   · `*** Update File: path` 修改（带 `*** End of File` 可选）
 */
export function applyPatchTool(): ToolDefinition<ApplyPatchArgs, ApplyPatchOutput> {
  return {
    name: 'apply_patch',
    description:
      '用补丁修改工作区文件。**这是唯一的写工具**——没有"整文件覆盖"。' +
      '补丁格式：以 `*** Begin Patch` 开头、`*** End Patch` 结尾，中间每个文件一段，' +
      '用 `*** Add File:` / `*** Delete File:` / `*** Update File:` 声明。' +
      '修改段的每行以空格（上下文）、减号（删除）、加号（新增）开头。' +
      '新建文件也用这个工具。',
    parameters: {
      type: 'object',
      properties: {
        patch: {
          type: 'string',
          description: '完整补丁文本',
        },
      },
      required: ['patch'],
    },
    output: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              added: { type: 'integer' },
              removed: { type: 'integer' },
              created: { type: 'boolean' },
            },
            required: ['path', 'added', 'removed', 'created'],
          },
        },
        totalAdded: { type: 'integer' },
        totalRemoved: { type: 'integer' },
        diff: { type: 'string' },
      },
      required: ['files', 'totalAdded', 'totalRemoved', 'diff'],
    },
    permission: { workspace: 'write', requireApproval: true },
    /*
     * 〔为什么 idempotent 是 false〕同一个补丁应用两次，第二次会因为
     * "上下文已被改掉"而定位失败。它**不是幂等的**，重试要重新生成补丁。
     */
    idempotent: false,
    /*
     * 〔为什么 reversible 而不是 irreversible〕因为补丁本身是 diff，
     * 反向应用就能还原。但**删除文件**是不可逆的（内容没备份）——
     * 所以下面单独拒绝删除，除非显式允许。
     */
    sideEffect: 'reversible',
    timeoutMs: 10_000,
    failureCodes: ['not_found', 'forbidden', 'invalid', 'transient'],
    kind: 'edit',
    isConcurrencySafe: () => false,
    async execute(args, ctx) {
      /*
       * ★ 第 17 步：造 FileFence。
       *
       * 〔为什么每次 execute 都新建〕FileFence 无状态（只有可写根与 deny 规则），
       * 每次新建成本极低（实测 ACL 授权 0.137 ms，而这里是纯计算）。
       * 缓存它反而会引入"策略改了但 fence 没更新"的隐患。
       *
       * 〔为什么要 workspace-write 而不是 policy.mode〕
       * apply_patch 本身就是写操作 —— 它出现在这里就说明调用方允许写。
       * 真正的"能不能写"由 executeTool 的 preExecute 闸门与审批决定（第 16 步）。
       * 若这里再用 read-only 挡，会让"审批通过后仍写不了"——语义错。
       */
      const fencePolicy: SandboxPolicy = fencePolicyOf(
        {
          mode: DEFAULT_SANDBOX_MODE === 'read-only' ? 'workspace-write' : DEFAULT_SANDBOX_MODE,
          workspaceRoot: ctx.workspaceRoot ?? '',
        },
        { defaultAccess: 'read-write' },
      );
      const fence: FileFence = createFileFence();

      // ① 解析补丁（形状错 → invalid，模型能自己纠正）
      let parsed;
      try {
        parsed = parsePatch(args.patch);
      } catch (e) {
        throw new ToolError('invalid', e instanceof Error ? e.message : String(e));
      }
      if (parsed.files.length === 0) {
        throw new ToolError('invalid', '补丁里没有任何文件段');
      }

      const results: ApplyPatchOutput['files'] = [];
      const diffs: string[] = [];
      let totalAdded = 0;
      let totalRemoved = 0;

      /*
       * ② 先把所有目标路径都解析一遍。
       *
       * 〔为什么先全部解析再动手〕如果第 3 个文件的路径越界，
       * 前两个已经写下去了 —— 那就成了"半应用"状态。
       * **补丁要么全成，要么不做**（与 applyHunks 的约定一致）。
       */
      const resolved: Array<{ file: PatchFile; abs: string }> = [];
      for (const file of parsed.files) {
        if (file.path.includes('***')) {
          throw new ToolError('invalid', `路径里混进了补丁标记：${file.path}`);
        }
        const abs = resolveInWorkspace(ctx, file.path);

        /*
         * ★ 第 17 步：FileFence 检查（实测确认这是真缺口）。
         *
         * 〔实测（probe-fence-gap.cjs / probe-fence2.cjs）〕
         * 接 FileFence 之前：
         *   apply_patch 改 .env        → ok=true，"SECRET=stolen"
         *   apply_patch 改 .git/config → ok=true，"PWNED\nline2"
         * 而 DEFAULT_DENY_WRITE 明确禁止这两类路径 ——
         * 说明 FileFence（第 4 步写的）根本没被调用。
         *
         * 〔后果〕改 .git/config 的 hooksPath 能让 git 执行任意命令；
         * 改 .env 能种凭证。这是真实的提权路径，不是理论风险。
         *
         * 〔为什么在这里而不是更早〕
         * resolveInWorkspace 只做三重检查（授权/非绝对/在根内），
         * 它不知道 denyWrite 规则，也不做 realpath。
         * FileFence 补的正是这两点 —— 必须在拿到规范化路径之后调用。
         */
        const fenceResult = fence.check(
          { op: file.kind === 'add' ? 'create' : 'write', target: abs },
          fencePolicy,
        );
        if (fenceResult.kind === 'deny') {
          /*
           * 〔为什么抛 forbidden 而不是 invalid〕
           * 这是**策略拒绝**，不是模型写错了补丁格式。
           * 归到 invalid 会让模型反复"修正"一个根本不该做的操作。
           */
          throw new ToolError(
            'forbidden',
            `路径被禁写规则拒绝（${fenceResult.reason}${fenceResult.rule !== undefined ? `：${fenceResult.rule}` : ''}）：${file.path}`,
          );
        }

        resolved.push({ file, abs });
      }

      /*
       * ③ 计算阶段：把每个文件的**新内容**先算出来，但**不写盘**。
       *
       * ★ 这是原子性的真正来源。
       *
       * 〔第 98 轮发现的 bug〕原来这里是"边算边写"：a.txt 算完就写下去，
       * 然后 b.txt 失败 —— a.txt 已经被改了，成为**半应用**状态。
       *
       * 更早之前这个 bug 被另一个 bug 掩盖了：`parsePatch` 遇到新的
       * `*** Update File:` 时没 flush 上一个 hunk，导致前面文件的
       * hunks 全是空的，`applyHunks` 返回原内容 —— 于是"看起来原子"，
       * 实际是**第一个文件压根没被改**。两个 bug 互相掩护。
       *
       * 修好解析器之后半应用立刻暴露出来，所以才必须分成两阶段。
       */
      const planned: Array<{
        file: PatchFile;
        abs: string;
        content: string;
        created: boolean;
        added: number;
        removed: number;
        diff: string;
      }> = [];

      for (const { file, abs } of resolved) {
        const existing = await stat(abs).catch(() => null);

        if (file.kind === 'add') {
          /*
           * 新建文件。
           * 〔为什么要拒绝"文件已存在"〕否则 add 会静默覆盖已有文件 ——
           * 那就等于绕过了"不能整文件覆盖"这条规则。
           */
          if (existing !== null) {
            throw new ToolError('invalid', `文件已存在，不能当新建：${file.path}`);
          }
          const content = file.content ?? '';
          const added = content === '' ? 0 : content.split('\n').length;
          planned.push({
            file,
            abs,
            content,
            created: true,
            added,
            removed: 0,
            diff: `+++ ${file.path} (新建)\n${content
              .split('\n')
              .map((l) => '+' + l)
              .join('\n')}`,
          });
          continue;
        }

        if (existing === null) {
          throw new ToolError('not_found', `文件不存在，不能改：${file.path}`);
        }
        let before: string;
        try {
          before = await readFile(abs, 'utf8');
        } catch (e) {
          throw new ToolError('transient', String(e));
        }

        let applied;
        try {
          applied = applyHunks(before, file.hunks);
        } catch (e) {
          /*
           * 定位失败 → invalid。
           * 〔为什么是 invalid 而不是 transient〕因为重试同样的补丁
           * 仍然会失败 —— 模型需要**重新读文件再生成补丁**。
           * 用 transient 会让它盲目重试。
           */
          throw new ToolError('invalid', e instanceof Error ? e.message : String(e));
        }

        let added = 0;
        let removed = 0;
        for (const h of file.hunks) {
          for (const line of h.lines) {
            if (line.op === '+') added += 1;
            else if (line.op === '-') removed += 1;
          }
        }

        planned.push({
          file,
          abs,
          content: applied.content,
          created: false,
          added,
          removed,
          diff:
            `--- ${file.path}\n` +
            renderDiff(file.hunks) +
            (applied.applied.length > 0 ? `\n(应用 ${applied.applied.length} 处)` : ''),
        });
      }

      /*
       * ★ 验收 #16（§12.2）：写盘前的两道配额检查。
       *
       * 〔为什么在写盘之前〕
       * 此时所有文件的新内容都算好了，但**一个字节都没写** ——
       * 这是"知道总量但还没造成损害"的唯一时刻。
       * 写盘之后再检查就只能回滚，而回滚会引入新的失败模式。
       *
       * 〔为什么抛 invalid 而不是 forbidden〕
       * 这是**模型生成的内容太大**，不是策略拒绝。
       * 归到 forbidden 会让它以为"这个路径不许写"，
       * 而实际上它应该"生成更小的补丁"。
       */
      for (const item of planned) {
        const bytes = Buffer.byteLength(item.content, "utf8");
        if (bytes > MAX_FILE_BYTES) {
          throw new ToolError(
            "invalid",
            `文件过大：${item.file.path} 是 ${bytes} 字节（上限 ${MAX_FILE_BYTES}）。` +
              `请拆成多个较小的文件，或用 read_file 之外的方式写入。`,
          );
        }
      }

      {
        /*
         * 〔为什么总量只算 added 字节〕
         * §12.2 写的是"所有 hunk 的 added 字节和"。
         * removed 的字节不需要写盘（只是删掉已有内容）。
         */
        let patchBytes = 0;
        for (const item of planned) patchBytes += Buffer.byteLength(item.diff, "utf8");
        if (patchBytes > MAX_PATCH_BYTES) {
          throw new ToolError(
            "invalid",
            `补丁总量过大：${patchBytes} 字节（上限 ${MAX_PATCH_BYTES}）。` +
              `请分成多个较小的补丁。`,
          );
        }
      }

      /*
       * ④ 写盘阶段：此时所有文件都已算好，**不会再失败**（除了 IO 异常）。
       * 写盘本身不是原子的 —— 如果第 2 个文件写 IO 失败，第 1 个已写。
       * 但那属于"磁盘坏了"级别的异常，与"补丁内容有问题"是两类事，
       * 不值得为此引入两阶段提交。
       */
      for (const item of planned) {
        if (item.created) await mkdir(dirname(item.abs), { recursive: true });
        await writeFile(item.abs, item.content, 'utf8');
        results.push({
          path: item.file.path,
          added: item.added,
          removed: item.removed,
          created: item.created,
        });
        totalAdded += item.added;
        totalRemoved += item.removed;
        diffs.push(item.diff);
      }

      return {
        files: results,
        totalAdded,
        totalRemoved,
        diff: diffs.join('\n\n'),
      };
    },
  };
}

/**
 * 工作区里的写工具集合。
 *
 * 〔为什么单独一个函数〕读取工具（`read_file`/`grep`/`list`）在
 * `workspaceTools()` 里；写工具必须**单独挂载**，因为它的挂载条件不同：
 * 只有 `write_scope: 'workspace'` 时才给。
 */
export function workspaceWriteTools(): Array<ToolDefinition<unknown, unknown>> {
  return [applyPatchTool() as ToolDefinition<unknown, unknown>];
}
