/**
 * 权限判定（§17 第 3 步，设计 §5）。
 *
 * ══════════════════════════════════════════════════
 * 五个正交维度，不是一个等级
 * ══════════════════════════════════════════════════
 *
 *   ① 谁能用哪几个工作区        agent × workspace
 *   ② 在那个工作区能读还是能写   workspace 默认 + agent 收紧
 *   ③ 哪些路径禁写              路径 deny
 *   ④ 哪些工具可用              工具三态
 *   ⑤ 哪些参数形态可用          参数模式
 *
 * 〔为什么要五维〕依据被否决设计 **#44**：
 * "一维权限阶梯（READ_ONLY → WRITE_ASK → WRITE_AUTO）把两件正交的事
 *  压成一条线，无法表达'只读 + 免审批'。"
 *
 * ══════════════════════════════════════════════════
 * 两条铁律
 * ══════════════════════════════════════════════════
 *
 * ① **deny 优先于 allow**
 *    若 allow 能盖住 deny，"禁写 .env"就形同虚设。
 *
 * ② **agent 只能收紧，不能放宽**
 *    工作区策略是拥有者定的边界；agent 配置是使用者偏好。
 *    使用者不能突破拥有者的边界（最小权限原则）。
 *
 * ══════════════════════════════════════════════════
 * 这一层不做的事
 * ══════════════════════════════════════════════════
 *
 * · 不执行、不 spawn（执行在第 2 层）
 * · 不做沙箱包装（在第 1 层 seam）
 * · 不决定审批怎么等（只返回 `prompt`，审批在工具层）
 */

import { sep } from 'node:path';

import type { NetworkPolicy, SandboxMode } from './sandbox-seam.js';

// ── 访问级别 ────────────────────────────────────────

/** 工作区默认访问级别。**没有 full-access 这一档**（见 §6.6）。 */
export type Access = 'read-only' | 'read-write';

// ── ★ 默认禁写清单 ──────────────────────────────────

/**
 * 默认禁写的路径模式（§4.3）。
 *
 * 〔注意：本注释里不要出现 `*` 紧跟 `/` 的写法〕
 * 一次真实的踩坑：注释里写那条"任意层目录下的点 env"规则时，
 * 它的前两个字符正好构成块注释的结束符，于是注释提前闭合、
 * 后面的行被当成代码 —— 编译报一堆"声明缺失"。
 * 所以下面用「点 env」这样的措辞代替字面模式。
 *
 * 〔为什么这些必须默认禁〕
 * · 点 git 目录下的任意文件    改 HEAD/config 能让 git 执行任意 hook
 * · .github/workflows 目录     改 CI 定义 = 让别人的 PR 在你的仓库跑代码
 * · 点 env / pem / key 文件   写进去等于种凭证，比读更危险
 * · 点 npmrc                  可改 registry 指向恶意源
 * · 点 gitmodules             可指向任意仓库
 */
export const DEFAULT_DENY_WRITE: readonly string[] = [
  '.git/**',
  '.jlc/**',
  'node_modules/**',
  '**/.env',
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa*',
  '.github/workflows/**',
  '.gitmodules',
  '**/.npmrc',
  '**/.pypirc',
];

// ── 模式匹配 ────────────────────────────────────────

/**
 * 把 glob 模式转成正则。
 *
 * 支持的写法（刻意很小，只覆盖 deny-list 需要的）：
 *   `**`  任意多级目录（含零级）
 *   `*`   单级内的任意字符（不跨 `/`）
 *   `?`   单字符
 *
 * 〔为什么不用现成的 glob 库〕本模块要零依赖（`local/` 的整体约束），
 * 而且 deny-list 的写法可枚举 —— 自写 20 行比引入依赖更可控。
 */
export function globToRegExp(pattern: string): RegExp {
  let out = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      const next = pattern[i + 1];
      if (next === '*') {
        // `**/` 或 `**`
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'; // 任意层目录，含零层
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
        continue;
      }
      out += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i += 1;
      continue;
    }
    // 正则元字符要转义
    if ('\\^$.|+()[]{}'.includes(ch ?? '')) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += '$';
  return new RegExp(out, 'i'); // Windows 路径不区分大小写
}

/**
 * 把相对路径规范化成用 `/` 分隔的形式。
 *
 * 〔为什么要这一步〕deny-list 的模式用 `/` 写，
 * 而 Windows 上 `sep` 是 `\`。不统一就没法匹配。
 */
export function normalizeRelPath(p: string): string {
  return p.split(sep).join('/').replace(/^\.\//, '');
}

/** 路径是否命中任一模式。 */
export function matchesAny(relPath: string, patterns: readonly string[]): string | null {
  const normalized = normalizeRelPath(relPath);
  for (const pat of patterns) {
    if (globToRegExp(pat).test(normalized)) return pat;
  }
  return null;
}

// ── 命令规则 ────────────────────────────────────────

/** 参数级规则（学 claudeCode 的 `Bash(git *)`）。 */
export interface CommandRule {
  /** 命令名（basename，不含路径）。比较时大小写不敏感、去 .exe/.cmd/.bat。 */
  command: string;
  /**
   * 参数模式。`*` 只在末位，匹配"零个或多个"。
   * 省略 = 任意参数。
   */
  args?: readonly string[];
  /** 允许的最宽模式；省略 = 用调用方的模式。 */
  maxMode?: SandboxMode;
}

/** 校验一条命令规则是否合法。返回问题描述，合法返回 null。 */
export function validateCommandRule(rule: CommandRule): string | null {
  if (rule.command.trim() === '') return 'command 不能为空';
  if (rule.command.includes('/') || rule.command.includes('\\')) {
    return `command 必须是命名而不是路径：${rule.command}`;
  }
  if (rule.args !== undefined) {
    /*
     * 〔为什么 `*` 不能在中间〕
     * `git * push` 的语义模糊：是"任意一个参数"，还是"任意多个"？
     * 模糊的白名单比没有更危险 —— 实现者会各自理解。
     * 只允许末位，语义唯一：零个或多个。
     */
    const starIdx = rule.args.indexOf('*');
    if (starIdx >= 0 && starIdx !== rule.args.length - 1) {
      return `args 里的 * 只能在末位：${rule.args.join(' ')}`;
    }
    if (rule.args.filter((a) => a === '*').length > 1) {
      return `args 里最多一个 *：${rule.args.join(' ')}`;
    }
  }
  return null;
}

/** 去掉 Windows 可执行后缀。 */
function stripExeSuffix(name: string): string {
  const lower = name.toLowerCase();
  for (const suf of ['.exe', '.cmd', '.bat', '.com']) {
    if (lower.endsWith(suf)) return name.slice(0, -suf.length);
  }
  return name;
}

/**
 * 命令是否被某条规则允许。
 *
 * 〔匹配规则必须精确，否则白名单失效〕
 * ① 命令名：大小写不敏感（Windows 语义），去后缀，只比 basename
 * ② 参数：逐项精确相等；`*` 在末位匹配零个或多个
 * ③ 不匹配即拒绝
 */
export function commandMatchesRule(argv: readonly string[], rule: CommandRule): boolean {
  const first = argv[0];
  if (first === undefined) return false;

  // 只比 basename —— 允许调用方写 `C:\Windows\System32\git.exe`
  const base = first.split(/[\\/]/).pop() ?? first;
  if (stripExeSuffix(base).toLowerCase() !== stripExeSuffix(rule.command).toLowerCase()) {
    return false;
  }

  const actualArgs = argv.slice(1);
  if (rule.args === undefined) return true;

  const pattern = rule.args;
  const starIdx = pattern.indexOf('*');
  if (starIdx < 0) {
    // 无 * ：长度必须相等且逐项相同
    if (actualArgs.length !== pattern.length) return false;
    return pattern.every((p, i) => p === actualArgs[i]);
  }
  // 末位是 * ：前缀必须完全相同，后缀任意（含零个）
  if (actualArgs.length < starIdx) return false;
  for (let i = 0; i < starIdx; i += 1) {
    if (pattern[i] !== actualArgs[i]) return false;
  }
  return true;
}

// ── 策略与权限 ──────────────────────────────────────

/** 工作区策略（§4.2 的子集，只放判定需要的字段）。 */
export interface WorkspacePolicy {
  defaultAccess: Access;
  denyWrite?: readonly string[];
  denyRead?: readonly string[];
  network?: NetworkPolicy;
  allowCommands?: boolean;
  allowCommandRules?: readonly CommandRule[];
}

/** agent 侧权限（§5.4）。**只能收紧。** */
export interface AgentPermission {
  access?: Access;
  denyWrite?: readonly string[];
  denyRead?: readonly string[];
  allowTools?: readonly string[];
  denyTools?: readonly string[];
  denyCommandRules?: readonly CommandRule[];
  network?: NetworkPolicy;
}

// ── ★ 交集 ──────────────────────────────────────────

/**
 * 有效访问级别 = 工作区 ∩ agent。
 *
 * 〔为什么是交集而不是"取 agent 的"〕
 * | 工作区      | agent       | 结果        |
 * | read-write  | read-only   | read-only   |（收紧）
 * | read-only   | read-write  | read-only   |（**不被放宽**）
 * | read-write  | 未指定      | read-write  |（继承）
 *
 * 〔为什么"未指定"继承而不是默认只读〕
 * 未指定 = 服从工作区。若默认只读，那"工作区说可写但 agent 没配"
 * 会退回只读，让拥有者的配置失效 —— 那是另一种错误。
 */
export function intersectAccess(ws: Access, agent?: Access): Access {
  if (agent === undefined) return ws;
  if (ws === 'read-only' || agent === 'read-only') return 'read-only';
  return 'read-write';
}

/** deny 列表取**并集**（两侧的禁止都要生效）。 */
export function unionDeny(
  ws: readonly string[] | undefined,
  agent: readonly string[] | undefined,
): readonly string[] {
  return [...(ws ?? []), ...(agent ?? [])];
}

// ── ★★ 判定 ─────────────────────────────────────────

/** 判定结局。`prompt` 表示要审批（不是拒绝）。 */
export type Verdict =
  | { kind: 'allow' }
  | { kind: 'forbidden'; code: ForbiddenCode; reason: string; rule?: string }
  | { kind: 'prompt'; reason: string };

/** 拒绝码 —— 进违规事件（§9.2）。 */
export type ForbiddenCode =
  | 'workspace-not-authorized'
  | 'access-read-only'
  | 'deny-write-rule'
  | 'deny-read-rule'
  | 'tool-denied'
  | 'command-not-allowed'
  | 'command-arg-not-allowed'
  | 'mode-too-wide';

/** 一次判定的输入。 */
export interface CheckInput {
  /** agent 是否被授权访问这个工作区（维度①）。 */
  workspaceAuthorized: boolean;
  /** 工作区策略。 */
  workspace: WorkspacePolicy;
  /** agent 侧权限（可选）。 */
  agent?: AgentPermission;
  /** 要用的工具名（维度④）。 */
  tool?: string;
  /** 工具级三态：由工具定义给出。 */
  toolGate?: 'allow' | 'deny' | 'ask';
  /** 要写的路径（相对工作区根，维度③）。 */
  writePath?: string;
  /** 要读的路径。 */
  readPath?: string;
  /** 要执行的命令 argv（维度⑤）。 */
  argv?: readonly string[];
  /** 请求的模式。 */
  requestedMode?: SandboxMode;
}

/**
 * ★★ 判定七步（§5.2）。**deny 优先。**
 *
 * 顺序不能改：
 *   1 授权 → 2 访问级别 → 3 路径 deny → 4 工具三态 → 5 参数 → 6 命令白名单 → 7 allow
 */
export function checkAction(input: CheckInput): Verdict {
  // ── 1 工作区授权（维度①）
  if (!input.workspaceAuthorized) {
    return {
      kind: 'forbidden',
      code: 'workspace-not-authorized',
      reason: '这个 agent 没有该工作区的授权',
    };
  }

  const ws = input.workspace;
  const agent = input.agent;

  // ── 2 访问级别（维度②）
  const access = intersectAccess(ws.defaultAccess, agent?.access);
  /*
   * 只有在"要写"的时候才检查访问级别。
   * 只读操作在 read-only 下是允许的 —— 这正是 read-only 的含义。
   */
  if (access === 'read-only' && input.writePath !== undefined) {
    return {
      kind: 'forbidden',
      code: 'access-read-only',
      reason: '当前访问级别是 read-only，不能写',
    };
  }

  // ── 3 ★ 路径 deny（维度③）—— **必须在 allow 之前**
  const denyWrite = unionDeny(DEFAULT_DENY_WRITE, unionDeny(ws.denyWrite, agent?.denyWrite));
  if (input.writePath !== undefined) {
    /*
     * 〔为什么把 DEFAULT_DENY_WRITE 也算进来〕
     * 它是最低限度的保护（.git / .env / CI 定义）。
     * 如果只在"工作区显式配了 denyWrite"时才生效，
     * 默认配置的工作区就完全没有保护 —— 那是最危险的默认。
     */
    const hit = matchesAny(input.writePath, denyWrite);
    if (hit !== null) {
      return {
        kind: 'forbidden',
        code: 'deny-write-rule',
        reason: `路径命中禁写规则：${hit}`,
        rule: hit,
      };
    }
  }

  const denyRead = unionDeny(ws.denyRead, agent?.denyRead);
  if (input.readPath !== undefined) {
    const hit = matchesAny(input.readPath, denyRead);
    if (hit !== null) {
      return {
        kind: 'forbidden',
        code: 'deny-read-rule',
        reason: `路径命中禁读规则：${hit}`,
        rule: hit,
      };
    }
  }

  // ── 4 工具三态（维度④）
  if (input.tool !== undefined) {
    if (agent?.denyTools?.includes(input.tool) === true) {
      return { kind: 'forbidden', code: 'tool-denied', reason: `工具 ${input.tool} 被禁用` };
    }
    if (agent?.allowTools !== undefined && agent.allowTools.length > 0
      && !agent.allowTools.includes(input.tool)) {
      return {
        kind: 'forbidden',
        code: 'tool-denied',
        reason: `工具 ${input.tool} 不在白名单里`,
      };
    }
    if (input.toolGate === 'deny') {
      return { kind: 'forbidden', code: 'tool-denied', reason: `工具 ${input.tool} 被策略拒绝` };
    }
    if (input.toolGate === 'ask') {
      /*
       * 〔注意〕这里返回 prompt，不是 forbidden。
       * 审批通道是否可用由调用方判断 —— fail-closed 在工具层做（§10.3），
       * 不在这一层做。这一层只表达"需要审批"这个事实。
       */
      return { kind: 'prompt', reason: `工具 ${input.tool} 需要审批` };
    }
  }

  // ── 5 参数级（维度⑤）
  if (input.argv !== undefined) {
    if (ws.allowCommands === false) {
      return {
        kind: 'forbidden',
        code: 'command-not-allowed',
        reason: '这个工作区不允许执行命令',
      };
    }

    // 先看 agent 的禁止规则（deny 优先）
    if (agent?.denyCommandRules !== undefined) {
      for (const rule of agent.denyCommandRules) {
        if (commandMatchesRule(input.argv, rule)) {
          return {
            kind: 'forbidden',
            code: 'command-arg-not-allowed',
            reason: `命令命中禁用规则：${rule.command} ${(rule.args ?? []).join(' ')}`.trim(),
          };
        }
      }
    }

    // ── 6 命令白名单（仅 run_command）
    const rules = ws.allowCommandRules;
    if (rules === undefined || rules.length === 0) {
      /*
       * 〔为什么空白名单 = 全部拒绝〕
       * 白名单的语义是"列出来的才允许"。空列表意味着什么都没列。
       * 如果空列表表示"全部允许"，那它就不是白名单了 ——
       * 而且会让"忘了配"变成"全开"，这是最糟的默认。
       */
      return {
        kind: 'forbidden',
        code: 'command-not-allowed',
        reason: '工作区没有配置命令白名单（空 = 全部拒绝）',
      };
    }

    const matched = rules.find((r) => commandMatchesRule(input.argv ?? [], r));
    if (matched === undefined) {
      return {
        kind: 'forbidden',
        code: 'command-not-allowed',
        reason: `命令不在白名单里：${input.argv.join(' ')}`,
      };
    }

    // 规则的 maxMode 限制
    if (matched.maxMode !== undefined && input.requestedMode !== undefined) {
      if (modeWidth(input.requestedMode) > modeWidth(matched.maxMode)) {
        return {
          kind: 'forbidden',
          code: 'mode-too-wide',
          reason: `该命令最多允许 ${matched.maxMode}，请求的是 ${input.requestedMode}`,
        };
      }
    }
  }

  // ── 7 全部通过
  return { kind: 'allow' };
}

/** 模式的"宽度"：越大越宽。 */
export function modeWidth(mode: SandboxMode): number {
  switch (mode) {
    case 'read-only':
      return 0;
    case 'workspace-write':
      return 1;
    case 'danger-full-access':
      return 2;
  }
}
