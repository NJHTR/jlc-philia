# 工作区 · 权限 · 沙箱 · run_command：完整设计

| 项 | 内容 |
|---|---|
| 版本 | v1.0 |
| 日期 | 2026-11-29 |
| 状态 | **完整设计，不砍能力。** 实现按依赖顺序，不按难度裁剪 |
| 配套 | [`agent-collaboration-design.md §6/§7`](./agent-collaboration-design.md) · [`sandbox-feasibility.md`](./sandbox-feasibility.md) · [`sandbox-language-choice.md`](./sandbox-language-choice.md) · [`sandbox-s1-measurements.md`](./sandbox-s1-measurements.md) · [`agent-page-paradigm.md §2.2`](./agent-page-paradigm.md) |

> **本文回答四个问题：**
> 1. 工作区（项目）怎么建模，权限怎么挂上去
> 2. 权限要表达哪些维度（工作区级 / agent 级 / 路径级 / 工具级 / 参数级）
> 3. `run_command` 怎么才能安全存在
> 4. 审批、网络、违规上报怎么串起来

---

## 0. 先说清楚"已经有什么"，避免重造

**这一节是本文最重要的部分。** 写设计前必须先盘点，否则会重复造轮子。

| 已有资产 | 位置 | 状态 |
|---|---|---|
| 工作区注册表（别名→路径，13 个函数） | `local/src/workspace.ts`（398 行） | ✅ 可用 |
| agent×工作区授权解析 | `local/src/agent-workspace.ts`（92 行） | ✅ 可用 |
| 补丁三层（解析/定位/应用） | `local/src/patch.ts` | ✅ 可用，含 2 个已修 bug |
| `apply_patch` 写工具 | `local/src/tools-write.ts`（260 行） | ✅ 可用，23 条测试 |
| 工具三态闸门 `PreExecuteDecision` | `local/src/tools.ts` | ✅ 可用（`allow/deny/ask/cancel`） |
| fail-closed（无审批通道时 ask→deny） | `local/src/tools.ts:438` | ✅ 可用 |
| 路径越界校验 `resolveInWorkspace` | `local/src/tools-fs.ts` | ✅ 可用 |
| **受限令牌沙箱** | `sandbox/src/main.rs`（545 行） | ✅ **S1 已验收** |
| 沙箱可行性/选型/实测三份文档 | `docs/sandbox-*.md` | ✅ 780 行 |

**本轮新写的只有**：`run_command` 工具、权限四层、审批连接、网络过滤、违规上报。

### 0.1 沙箱现状（实测复验，2026-11-29）

```text
✓ 沙箱内能执行外部 exe（node）            ← S1 分水岭
✓ 无沙箱：能写工作区外（证明用例有效）
✓ ★ 有沙箱：写工作区外被拒 EPERM         ← 真拦截
✓ ★ 有沙箱：工作区内可写                 ← 白名单成立
✓ 有沙箱：能读工作区文件
✓ 拒绝 write_scope=fs
```

**沙箱退出码约定**（`sandbox/src/main.rs`）：

```text
0    命令成功
n    命令自己的退出码
125  沙箱自身失败（无法创建令牌等）
126  被沙箱拒绝 —— 这是"真拦截"的信号
```

**`policy.json` 现有字段**：`write_scope` / `workspace` / `protect_subdirs`。
**还没有**：`network`（S5）、Job Object（进程约束）、WFP。

---

## 1. 工作区模型

### 1.1 三层身份（文档 §6.3 已定）

```text
本地身份      (拥有者, 别名)        如 u-a:jl        ← 可以重名，无所谓
稳定身份      uuid                  WorkspaceEntry.id ← 引用用它
跨机身份      git remote URL        ← 唯一，Agent 之间确认"说的是同一个"
```

**代码已实现前两者**（`WorkspaceEntry.id` 是 uuid），第三者（remote）未做。

### 1.2 工作区条目要加权限字段

现有 `WorkspaceEntry`：

```ts
interface WorkspaceEntry {
  id: string; name: string; path: string;
  title?: string; description?: string;
  createdAt: string; updatedAt: string;
  // ← 新增
  policy: WorkspacePolicy;
}
```

### 1.3 ★ 工作区级策略（用户要的"工作区有不同权限"）

```ts
interface WorkspacePolicy {
  /**
   * 这个工作区默认允许 agent 做什么。
   * 单个 agent 可以在自己的 config 里**收紧**，不能放宽（见 §2.3）。
   */
  defaultAccess: 'read-only' | 'read-write';

  /**
   * 路径级禁写规则（用户要的"禁写"）。
   * glob 风格，相对工作区根；匹配即**禁止写**（deny 优先于 allow）。
   */
  denyWrite: string[];      // 默认见 §1.4

  /**
   * 路径级禁读规则。默认空（读默认放行，靠 write 边界主要防改坏）。
   */
  denyRead: string[];

  /**
   * 网络策略（§6）。
   */
  network: NetworkPolicy;

  /**
   * 是否允许 run_command。false 时工具不挂载。
   */
  allowCommands: boolean;
}
```

### 1.4 ★ 默认 `denyWrite`（这是"禁写"的落地）

```ts
const DEFAULT_DENY_WRITE = [
  '.git/**',            // 仓库元数据：改坏无法恢复
  '.jlc/**',            // 我们自己的状态目录
  'node_modules/**',    // 体积大、非人手写、可重装
  '**/.env',            // 凭证
  '**/.env.*',
  '**/*.pem',
  '**/*.key',
  '**/id_rsa*',
  '.github/workflows/**',  // CI 定义：改它能拿到仓库执行权
];
```

**〔为什么这些必须默认禁〕**

| 路径 | 为什么 |
|---|---|
| `.git/**` | 改 `HEAD`/`config` 可以让 git 执行任意 hook |
| `.github/workflows/**` | 改 CI 定义 = 让别人的 PR 在你的仓库里跑代码 |
| `**/.env` `*.pem` `*.key` | **写**进去等于种凭证；比读更危险 |
| `.jlc/**` | agent 不该改自己的权限记录 |

**〔为什么是 deny 而不是 allow-list〕** allow-list 会随项目结构变化而失效；
deny-list 只需要覆盖"永远不该动的东西"，**小且稳定**。

### 1.5 不造的东西

| 不做 | 理由 |
|---|---|
| 工作区嵌套（工作区里注册工作区） | 权限会二义（外层授予 vs 内层授予） |
| 跨工作区相对路径（`../other/x`） | 直接拒绝；要访问就显式授权那个工作区 |
| 工作区内的符号链接逃逸 | `realpath` 已经在 `canonicalize` 里解析；沙箱 ACL 兜底 |

---

## 2. 权限模型：五个正交维度

**用户原话**：「内部的权限都要呀 工作区有不同权限 每一个 agent 的工作区也不同 禁写 这些应该都是要可控制的」。

这句拆出来是**五个维度**，不是一个等级：

```text
① 谁能用哪几个工作区        agent × workspace  （已有：config.workspaces）
② 在那个工作区能读还是能写   workspace 级默认  + agent 级收紧
③ 哪些路径禁写              路径 deny 规则
④ 哪些工具可用              工具三态 allow/prompt/forbidden
⑤ 工具的哪些参数形态可用    参数模式 Bash(git *)
```

### 2.1 为什么必须是五个而不是"一个权限等级"

文档 §7.2 已经给出过教训（被否决的设计 #44）：

> **一维权限阶梯**（`READ_ONLY → WRITE_ASK → WRITE_AUTO`）：
> 把两件正交的事压成一条线，无法表达"只读 + 免审批"。

**同一个理由推广到五维**：它们互相独立，压成一条线必然丢失表达力。

### 2.2 判定顺序（**deny 优先**）

```text
判定一个动作能不能做：

1. agent 有没有这个工作区的授权？       否 → forbidden  (维度①)
2. 工作区策略 defaultAccess + agent 收紧 否 → forbidden  (维度②)
3. 路径命中 denyWrite / denyRead？      是 → forbidden  (维度③)
4. 工具级三态                           forbidden → 拒绝；prompt → 走审批 (维度④)
5. 参数命中禁止模式？                   是 → forbidden  (维度⑤)
6. 命令不在 allow 列表？（仅 run_command）否 → forbidden
7. 全部通过 → 交给沙箱执行
```

**〔为什么 deny 先于 allow〕** 收紧必须永远有效。
如果 allow 能盖住 deny，那"禁写 .env"就形同虚设。

### 2.3 ★ agent 只能收紧，不能放宽

```ts
有效权限 = workspacePolicy ∩ agentConfig
```

| 工作区策略 | agent 配置 | 结果 |
|---|---|---|
| read-write | read-only | **read-only**（收紧） |
| read-only | read-write | **read-only**（不被放宽） |
| read-write | 未指定 | read-write（继承） |

**〔为什么〕** 工作区策略是**拥有者**定的边界；agent 配置是**使用者**的偏好。
使用者不能突破拥有者的边界 —— 这是最小权限原则的直接推论。

### 2.4 数据载体

```ts
// agent 侧（local/src/agent-state.ts，已有 writeScope 字段，扩成对象）
interface AgentPermission {
  /** 相对工作区策略只能收紧。 */
  access?: 'read-only' | 'read-write';
  /** 额外禁写（与工作区 denyWrite 取并集）。 */
  denyWrite?: string[];
  /** 工具白名单；空 = 跟随工作区。 */
  allowTools?: string[];
  /** 工具黑名单。 */
  denyTools?: string[];
  /** 参数级禁止（§2.5）。 */
  denyPatterns?: string[];
}

// 每个工作区可以单独配（用户要的"每个 agent 的工作区也不同"）
interface AgentConfig {
  // 旧：writeScope: 'none' | 'workspace'  → 保留兼容，映射到 permission
  workspaces: string[];
  permission?: AgentPermission;                  // 全局默认
  workspacePermissions?: Record<string, AgentPermission>;  // 按别名覆盖
}
```

### 2.5 ★ 参数级模式（学 claudeCode 的 `Bash(git *)`）

claudeCode 的语法（`claude --help` 实测）：

```text
--allowedTools "Bash(git *) Edit"
--disallowedTools "Bash(rm *)"
```

**我们的形态：**

```ts
interface CommandRule {
  /** 命令名（exe 的 basename，不含路径）。 */
  command: string;
  /** 参数模式；`*` 匹配任意后续参数。省略表示任意参数。 */
  args?: string[];
}

// 工作区策略里
allowCommands: CommandRule[];   // 白名单：不在列表里的一律拒绝
```

例：

```json
{
  "allowCommands": [
    { "command": "git", "args": ["status"] },
    { "command": "git", "args": ["diff", "*"] },
    { "command": "npm", "args": ["test"] },
    { "command": "node", "args": ["*"] }
  ]
}
```

**〔为什么必须是白名单而不是黑名单〕** 命令空间无限（可以 `node -e`，
可以 `powershell -c`），黑名单永远列不完。

**〔`npm test` 怎么防它执行 `package.json` 里的恶意 script〕**
靠**工作区 denyWrite 保护 `package.json`** —— 内容是拥有者写的，
所以 `npm test` 跑的是**已经被人批准的脚本**。这是可接受的信任边界。

---

## 3. `run_command` 工具设计

### 3.1 工具声明

```ts
{
  name: 'run_command',
  description: '在工作区里执行一条命令。命令必须在允许列表内，'
             + '且在受限沙箱中运行：只能写工作区，网络按策略。',
  parameters: {
    command: string,      // 完整命令行还是 argv？见 §3.2
    cwd?: string,         // 相对工作区，默认工作区根
    timeoutMs?: number,   // 上限 120_000
  },
  permission: { workspace: 'read', requireApproval: true },
  idempotent: false,
  sideEffect: 'reversible',   // 有沙箱 + 可回滚（git checkout）时
  timeoutMs: 120_000,
  failureCodes: ['forbidden', 'invalid', 'transient', 'not_found'],
  kind: 'execute',
}
```

### 3.2 ★ 参数是 `argv` 数组，不是命令行字符串

```ts
parameters: {
  argv: string[],        // ['git', 'status', '--short']
  cwd?: string,
}
```

**〔为什么不用命令行字符串〕**

| 命令行字符串 | argv 数组 |
|---|---|
| 要自己解析引号/转义，解析器和 shell 不一致就出漏洞 | 无解析，直接 `CreateProcess` |
| `&&` `;` `|` 会形成复合命令，**白名单按什么判？** | 只有一个命令，判定明确 |
| 注入面：`git status; rm -rf /` | 不存在 |

**代价**：模型不能写管道。**这是有意的取舍** —— 管道让"白名单"失去意义。
需要管道的场景（`grep` 结果再处理）应该用**专用工具**而不是 shell。

**〔如果确实需要管道〕** 放宽时要显式在策略里允许 `"allowShell": true`，
并明确记录这会销毁白名单语义。

### 3.3 执行流程

```text
① 参数校验：argv 非空、argv[0] 不是绝对路径、cwd 在工作区内
② 权限判定（§2.2 七步）
③ 写 policy.json（临时文件，0600）
④ spawn jlc-sandbox.exe --policy <tmp> -- <argv...>
     · env 按 §5 策略裁剪
     · cwd = 工作区内路径
⑤ 收 stdout/stderr（各自上限 20KB，超了截断并标记）
⑥ 映射退出码：
     0        → ok
     126      → forbidden（沙箱拒绝，这是"真拦截"）
     125      → transient（沙箱自身失败）+ 上报
     其它     → ok=false, code='transient'，但**带出退出码与输出**
⑦ 记录违规事件（§7）
```

### 3.4 输出处理

| 项 | 设计 |
|---|---|
| stdout 上限 | 20_000 字符（与 `executeTool` 的 `DEFAULT_MAX_OUTPUT_CHARS` 一致） |
| stderr 上限 | 8_000 字符 |
| 二进制输出 | 检测到 NUL 字节 → 不按文本返回，只说"二进制输出 N 字节" |
| 编码 | 按 UTF-8 解码；非法字节替换而不是抛错 |
| 退出码 | 无论成功失败都返回（`code` 与 `exitCode` 分开） |

### 3.5 为什么 `sideEffect` 是 `reversible` 而不是 `irreversible`

- 沙箱保证**只能写工作区**
- 工作区通常是 git 仓库 → `git checkout` 可回滚
- **但**：`git` 本身也可能执行 hook。所以 `.git/**` 在 denyWrite 里（§1.4）

**〔诚实说明〕** 如果工作区不是 git 仓库，写入是**不可回滚**的。
这一点要在工具的 description 里告诉模型，让它更谨慎。

---

## 4. 审批

### 4.1 三态（已有，只需接上）

`local/src/tools.ts` 已有 `PreExecuteDecision = allow | deny | ask | cancel`，
且 **fail-closed**：`ask` 而 `approvalAvailable === false` → `deny`。

**现在缺的只是**：谁能把 `approvalAvailable` 设成 true、以及 `ask` 怎么等人。

### 4.2 ★ 审批路由（学 codex 的 `ApprovalsReviewer`）

```ts
type ApprovalReviewer =
  | { kind: 'user' }                    // 问人（默认）
  | { kind: 'auto-review'; agentId: string };  // 子 agent 做风险审查
```

codex 原文（`shared.rs`）：

> `auto_review` uses a carefully prompted subagent to gather relevant context
> and apply a **risk-based decision framework** before approving or denying.

**〔我们怎么用它〕**

| 场景 | reviewer |
|---|---|
| 写工作区文件（非敏感路径） | auto-review（低风险，不值得打扰人） |
| 跑命令（在白名单内） | auto-review |
| 跑命令（白名单外/危险模式） | **user** |
| **改 denyWrite 里的路径** | **user**（且默认拒绝） |

**〔为什么 auto-review 不做最终裁决权〕**
文档 §17 #46：**"没人管"不等于"允许"**。
auto-review 只能做**两件事之一**：快速放行低风险，或**升级**给人。
它不能代替人做高风险决定。

### 4.3 审批的四种结局

```ts
type ApprovalOutcome =
  | { kind: 'allow' }
  | { kind: 'deny'; by: string; reason: string }
  | { kind: 'timeout' }      // → 按 deny 处理（fail-closed）
  | { kind: 'unavailable' }; // → 按 deny 处理（fail-closed）
```

**文档 §17 #46 与 §17 #45 都指向同一条**：

> 审批结果为 `unavailable`（审批方缺失、超时、异常）时 → **拒绝**，不是放行。
> 因为"没人管"不等于"允许"。

### 4.4 审批的持久化

每次审批请求与结果都落盘（`~/.jlc/approvals.ndjson`）：

```json
{ "seq": 12, "ts": "...", "agentId": "a-code", "tool": "run_command",
  "argv": ["npm","test"], "reason": "...", "requestedBy": "auto-review",
  "outcome": "allow", "by": "u-a" }
```

**〔为什么落盘〕** 事后要能回答"谁批准了这条命令"。
这与 §8.2「留痕的最小集合」一致 —— **被拒绝的也要记**。

---

## 5. ★ 环境变量策略（**我们完全没有，必须加**）

### 5.1 威胁

```text
agent 跑 `env` 或 `node -e "console.log(process.env)"`
  → 打印出 ANTHROPIC_AUTH_TOKEN / DEEPSEEK_API_KEY
  → 然后 `speak` 把它发到会话里
```

**出站过滤（§7.3）能扫 `sk-` 前缀兜底，但那只是最后一道**，
而且我们现在的 agent 是**本地**的，没有出站过滤。

### 5.2 设计（学 codex 的 `shell_environment_policy`）

```ts
interface EnvPolicy {
  /** 继承父进程环境的模式。 */
  inherit: 'all' | 'core' | 'none';     // 默认 'core'
  /** 显式设置。 */
  set: Record<string, string>;
  /** 追加排除（正则）。 */
  exclude: string[];
  /** 若为非空，只有匹配的才保留。 */
  includeOnly?: string[];
}
```

### 5.3 默认排除（这是关键）

```ts
const DEFAULT_ENV_EXCLUDE = [
  '(?i)key', '(?i)token', '(?i)secret', '(?i)password', '(?i)passwd',
  '(?i)credential', '(?i)auth', '(?i)private',
];
```

**`inherit: 'core'` 保留什么**：`PATH` `HOME` `USERPROFILE` `TEMP` `LANG`
`SYSTEMROOT` `COMSPEC`（Windows 必需）`APPDATA` `LOCALAPPDATA`。

**〔为什么要 `SYSTEMROOT`/`COMSPEC`〕** 沙箱实测发现缺这些会跑不起来。
这是 `sandbox-s1-measurements.md` 的真实教训（缺 logonSid 导致 exe 全无法执行）。

### 5.4 一个反直觉的点

**`PATH` 必须保留**，但 **`PATH` 本身也是信息泄漏**（暴露目录结构）。
取舍：**保留**，因为没有 `PATH` 命令就跑不起来。
缓解：工作区只能是我们注册过的，路径本身不算秘密。

---

## 6. 网络策略（S5）

### 6.1 为什么必须有

`audit-response.md:179`：

> 如果 `run_command` 能联网，且能读敏感文件，
> **光靠出站过滤（`speak` 层）挡不住泄漏** —— 因为 agent 可以直接 `curl` 把文件传出去。

### 6.2 三档策略

```ts
type NetworkPolicy =
  | { kind: 'deny' }                            // 全禁（默认）
  | { kind: 'allow-hosts'; hosts: string[] }    // 只许这些域
  | { kind: 'allow-all' };                      // 全放（要显式）
```

**默认 `deny`。**

**〔为什么默认全禁〕** 写代码大多数时候不需要网络。
需要时显式开，是**一次决定**，而不是默认暴露。

### 6.3 实现：WFP（Windows Filtering Platform）

codex 用 `FwpmEngineOpen0` / `FwpmFilterAdd`（`wfp.rs` 385 行）。

**我们的最小形态**：

```text
对沙箱令牌的 AppContainer SID（或受限 SID）加一条阻断过滤器：
  · 出站：所有协议、所有端口 → BLOCK
  · 例外：allow-hosts 模式下，按解析出的 IP 允许
```

**〔诚实说明：这是本文里技术风险最高的一块〕**

| 风险 | 说明 |
|---|---|
| **DNS 解析在沙箱外** | 若在白名单模式下按域名允许，必须先解析。解析发生在谁那里？ |
| **IP 会变** | CDN 的域名对应多个 IP，且会变。静态 IP 白名单会失效 |
| **WFP 需要管理员？** | codex 的 `install_wfp_filters_for_account` 看起来需要提权 |

**结论：`allow-hosts` 模式技术风险高。**
**建议第一阶段只实现 `deny` 与 `allow-all` 两档** —— 它们语义清楚、实现确定。
`allow-hosts` 留在设计里但标记为**未实现**，而不是假装做了。

> **这一条我要写得非常明确**：分两档不是"砍能力"，是因为
> `allow-hosts` 的正确实现需要解决 DNS/IP 漂移/提权三个问题，
> 而在解决之前做出来的东西**会让人误以为安全**。

### 6.4 与沙箱的关系

网络过滤**在沙箱进程内**做（沙箱知道自己起的是哪个令牌），而不是在 Node 侧。
理由：Node 侧过滤会被绕过（agent 可以直接调 curl，不经过我们的 HTTP 层）。

---

## 6.5 ★ 并发、配额、审计完整性（自查补上的四项）

**这四条是我写完后自查发现的遗漏**（第一版没有）。它们都属于"权限"的范畴，
漏了会让系统在多人/多 agent 下出现难以解释的行为。

### 6.5.1 ★ 并发写同一个文件

**问题**：两个 agent 同时 `apply_patch` 同一个文件。

```text
时间   agent A                    agent B
 t1    读 a.txt（原始）
 t2                              读 a.txt（原始）
 t3    补丁定位成功，写 a.txt
 t4                              补丁定位成功（基于旧内容），写 a.txt  ← 覆盖了 A 的改动
```

**这就是经典的 lost update。** `apply_patch` 的注释说"补丁带上下文定位，
冲突可检测"，但**那只在 B 读到的是新内容时才成立** —— B 读的是旧内容，检测不出来。

**设计：写前校验 + 文件锁。**

```text
① 计算 beforeHash = sha256(文件当前内容)
② 应用补丁，得到 after
③ 写盘前重新读文件，比对 hash：
     仍然 == beforeHash  → 写
     变了                 → 抛 conflict，让模型重新读文件再生成补丁
④ 整个过程持有**文件级排他锁**（<workdir>/.jlc-locks/<sha256(path)>.lock）
```

**〔为什么要锁 + hash 双重〕**

| 只有 hash | 只有锁 |
|---|---|
| t1–t3 之间的窗口仍可能被插入 | 跨进程/跨机时锁失效 |
| | 锁不能跨机器 |

**两者都要**：锁防同机并发，hash 防"锁失效/跨机/沙箱内直接写"。

**〔为什么不是 git 那种三方合并〕** 模型不是人，合并冲突它处理不了。
**让它重新读文件再生成补丁**更可靠 —— 这也是 `apply_patch` 的 `not_found`/`invalid`
失败语义想表达的（模型应该 `read_file` 再试）。

**〔新增失败码〕** `conflict`（现有 `FailureCode` 里没有，要加）。

### 6.5.2 配额

**问题**：agent 写一个 10GB 文件，或起 1000 个进程。

| 配额 | 默认 | 怎么测 | 超了 |
|---|---|---|---|
| **单文件大小** | 8 MB | 写前查 `content.length` | `invalid`（模型该分块） |
| **单次补丁总量** | 2 MB | 所有 hunk 的 added 字节和 | `invalid` |
| **工作区总增量** | 不限定 | —— | **不做**（需要持续记账，见下） |
| **命令执行时间** | 120 s | 工具 `timeoutMs` | `transient` |
| **命令输出** | 20 KB stdout / 8 KB stderr | 边读边截断 | 标记 truncated |
| **并发命令数** | 每 agent 1 | 令牌桶 | 排队 |

**〔工作区总增量为什么不做〕** 要持续记账（每次写都累加），
而记账本身会被沙箱内直接写绕过（agent 可以用 `run_command` 写）。
**做不完整还不如不做** —— 磁盘满了可以用工作区 `status()` 报出来，由人处理。

### 6.5.3 审计链完整性

**问题**：`violations.ndjson` / `approvals.ndjson` 被 agent 改掉。
（`run_command` 能写工作区，但**这两个文件在 `~/.jlc/` 下，不在工作区** ——
沙箱会拒绝。**但 Node 侧的 `apply_patch` 呢？**）

**设计：审计文件不在 agent 可写范围内。**

```text
~/.jlc/violations.ndjson      ← agent 的工作区里没有这个路径
~/.jlc/approvals.ndjson       ← 同上
```

**已有保障**：`resolveInWorkspace` 只允许工作区内相对路径，
`~/.jlc` 不在任何工作区里（工作区是用户注册的项目目录）。

**〔要不要做链式哈希（每个条目带前一条的 hash）〕**
**不做。** 理由：

> 链式哈希防的是"**外部**攻击者改日志"。
> 但这里 agent 是**我们的子进程**，它改不了（沙箱 + 路径校验）。
> 而能改 `~/.jlc` 的人是**用户自己** —— 用户改自己的日志，链式哈希也挡不住
> （他可以直接重算整条链）。
>
> **链式哈希在这个威胁模型下没有收益。**

### 6.5.4 沙箱内的"直接写"与 Node 侧的"校验"是两套

**真问题**：`apply_patch` 走 Node 侧的 `resolveInWorkspace`（进程内校验，**弱**），
`run_command` 走沙箱（OS 级，**强**）。

```text
apply_patch  →  Node 进程内校验 + 直接 writeFile
                 ↑ 如果 Node 侧有 bug，就绕过了一切

run_command  →  jlc-sandbox.exe
                 ↑ 沙箱兜底
```

**设计：`apply_patch` 也要能走沙箱吗？**

**不做。** 理由：

| 为什么不做 | 说明 |
|---|---|
| 补丁需要原子性 | 沙箱是一次进程调用，把补丁应用放到沙箱里要传整个补丁 + 读回结果，两阶段原子性会破 |
| 补丁的定位/应用是纯函数 | `applyHunks` 已在 Node 侧，移到沙箱等于重写 |
| 风险已被别的层挡住 | `resolveInWorkspace` + `denyWrite` + `writeScope` 三层 |

**但要做一件事**：`apply_patch` 的路径校验**必须和沙箱用同一套规则**
（同一个 `denyWrite` 判定函数），否则会出现"沙箱挡住但 apply_patch 放行"的裂缝。

**〔这是本节最重要的一条〕**

```text
共享一个纯函数：checkWriteAllowed(relPath, policy) → allow | deny(reason)
  · apply_patch 调用它（Node 侧）
  · run_command 不需要（沙箱用 ACL 兜底），但 policy.json 由它生成
```

---

## 7. 违规上报（S2）

### 7.1 什么算违规

| 事件 | 来源 | 记什么 |
|---|---|---|
| 沙箱拒绝（退出码 126） | `run_command` | argv、被拒的操作类型 |
| 路径越界（`resolveInWorkspace` 抛 forbidden） | 所有工具 | 请求的路径、工具名 |
| denyWrite 命中 | 权限判定 | 路径、规则 |
| 工具不在白名单 | 权限判定 | 工具名 |
| 命令不在白名单 | 权限判定 | argv[0] |
| 审批被拒 / 超时 / 不可用 | 审批 | 请求内容、结局 |

### 7.2 存储

```text
~/.jlc/violations.ndjson
{ "seq": 3, "ts": "...", "agentId": "a-code", "conversationId": "c1",
  "kind": "sandbox-denied" | "path-escape" | "deny-write" | "tool-denied"
        | "command-denied" | "approval-denied",
  "detail": { "argv": [...], "path": "...", "rule": ".git/**" } }
```

**〔为什么要记成功之外的失败〕** 文档 §8.2：
「出站过滤 —— 被拦下的内容与原因（**被拦的也要记**）」。
没有这条，就无法回答"它试过什么"。

### 7.3 违规要不要影响记忆/信任

**不做自动降级。** 理由：违规可能是模型误用（比如猜错路径），
不必然是恶意。**自动降级会让一次误判永久影响 agent。**

**但要把违规计数暴露给人**：`jlc agent status` 里显示。

---

## 8. 沙箱：完整设计

> **本节是 v1.1 重写。** v1.0 时我以为"545 行够了"，那是错的。
> 实测对照后：codex Windows 沙箱 **11,937 行 / 35 文件**，
> easyCode **21,677 行 / 73 文件**，我们 **545 行 / 1 文件**。

### 8.0 ★ 先把规模说清楚（实测数据）

| 实现 | Windows | Linux | 抽象层 |
|---|---|---|---|
| codex | **11,937 行 / 35 文件** | 7,046 行 / 13 文件 | 6,898 行 / 16 文件 |
| easyCode | **21,677 行 / 73 文件** | 8,534 行 / 20 文件 | — |
| **jl（现在）** | **545 行 / 1 文件** | 无 | 无 |

#### codex 那 11,937 行里，核心只有 1,312 行

| 文件 | 行数 | 是不是"沙箱核心" |
|---|---|---|
| `token.rs` | 510 | ✅ 创建受限令牌 |
| `acl.rs` | 802 | ✅ ACL 授权/拒权 |
| `setup.rs` | **2,181** | ❌ 一次性环境搭建（含提权 helper、沙箱账号、防火墙） |
| `spawn_prep.rs` | 719 | ❌ 启动前准备（capability SID 组装） |
| `helper_materialization.rs` | 566 | ❌ 把 helper exe 物化进沙箱 |
| `resolved_permissions.rs` | 489 | ❌ 权限档解析 |
| `wfp.rs` | 422 | ❌ 网络过滤（WFP） |
| `identity.rs` | 406 | ❌ 就绪检查 |
| `deny_read_resolver.rs` | 384 | ❌ 禁止读路径解析 |
| `allow.rs` | 380 | ❌ 允许路径计算 |
| `audit.rs` | 366 | ❌ 违规上报 |
| `process.rs` | 356 | ❌ 进程管理 |
| `setup_error.rs` | ~330 | ❌ 32 种错误码分类 |
| 其余 22 个文件 | ~4,800 | ❌ logging / wrapper / stdio_bridge / dpapi / desktop / hide_users / cap / env / path_normalization / ssh_config_dependencies … |

> **结论：1,312 行是"沙箱"，其余 10,625 行是"让沙箱成为产品"。**
> 我们的 545 行大约相当于那 1,312 行的 **40%** —— 而且缺的全部是产品化部分。

### 8.1 ★ 架构：四层 seam（照 DSH）

**DSH 把沙箱拆成四个独立 npm 包 + 三层 seam**，这是本文采纳的架构：

```text
ctx.sandbox            提供方 provider  —— 决定用哪个平台 runner
  └─ dsh-sandbox-local    bwrap / Landlock / Seatbelt

ctx.sandboxPolicy      策略 —— mode + workspaceRoot
  └─ dsh-sandbox-policy

ctx.sandbox.confine(argv) → 受限 argv     ★ 只包装，不执行

执行器                  dsh-bash-sandbox / dsh-pwsh-sandbox
  └─ 继承 dsh-bash-local 的进程机制
```

#### ★★ `confine()` 只返回新 argv，不执行

```text
命令 → confine(['bash','-c',cmd]) → 受限 argv → 由进程层 spawn
```

**DSH 原文**：

> 本执行器是 `ctx.shell` seam 的沙箱 Service Provider：它**继承 `dsh-bash-local`
> 的进程机制**，通过 `ctx.sandbox.confine()` 等待每条命令的精确
> `['bash','-c',command]` argv 完成限制准备，**再直接 spawn 返回的 argv**。

| 好处 | 说明 |
|---|---|
| **职责单一** | 沙箱不碰进程管理、stdio、超时、信号 |
| **可替换** | 换 runner（bwrap→受限令牌）不影响执行器 |
| **可测试** | `confine` 近似纯函数：argv 进，argv 出 |
| **失败关闭容易实现** | 没有 runner 就直接不返回 argv |

#### 我们的对应映射

| DSH | jl |
|---|---|
| `ctx.sandbox` provider | `SandboxProvider` 接口 |
| `dsh-sandbox-local` | `WindowsRestrictedTokenProvider`（现有 `jlc-sandbox.exe`） |
| `ctx.sandboxPolicy` | `SandboxPolicy`（来自 §1.3 的 `WorkspacePolicy`） |
| `confine(argv)` | `confine(argv, policy): ConfinedCommand` |
| `dsh-bash-sandbox` | `run_command` 工具 |
| `dsh-bash-local` | 我们的进程层（`spawn` + 超时 + 输出截断） |

### 8.2 ★ 三种模式（比 `write_scope` 更清楚）

| 模式 | 文件影响 | 网络 |
|---|---|---|
| **`read-only`（默认）** | 任何位置都不可写；仅允许 `\\.\nul`（对应 `/dev/null`） | 由 §6 策略 |
| **`workspace-write`** | 只能写工作区根 + **私有临时目录** | 由 §6 策略 |
| **`danger-full-access`** | 不作限制；**不咨询 provider** | 不受限 |

**〔为什么默认 `read-only` 而不是 `workspace-write`〕**

v1.0 的默认是 `workspace`。改成 `read-only` 的理由：

> **大多数命令只是读**（`git status`、`ls`、`cat`、`grep`、`npm ls`）。
> 默认给写权限，等于让"只读命令"也带着写能力 —— 没有任何收益，只有风险。
>
> 需要写时显式升到 `workspace-write`，**那是一次决定**。

**〔`danger-full-access` 为什么"不咨询 provider"〕**
DSH 原文：它是**显式无约束模式，不是更宽的沙箱 profile**。
咨询 provider 会让"没有 runner"变成"不能全开"——语义颠倒。

### 8.3 ★★ 拒绝怎么被识别（DSH 承认的坑，我们必须正面解决）

#### DSH 的诚实承认

> **拒绝从失败命令的 stderr 推断** —— 后端特征使该推断可跨平台使用，
> 但**包含相同特征的应用错误可能被分类为拒绝**，也可能**遗漏未出现在保留尾部中的拒绝**。

**这是真空洞**：如果靠"看 stderr 有没有 Access denied"来判断，
那应用自己打印 `Access denied` 就会被误判成沙箱拒绝。

#### 我们的设计：**不用 stderr 猜，用退出码 + 显式标记**

现有 `jlc-sandbox.exe` 已经这么做了：

```text
0    命令成功
n    命令自己的退出码
125  沙箱自身失败（SandboxFailed）
126  被沙箱拒绝（SandboxDenied）   ← 这是"真拦截"的信号
```

**但 126 还不够细**，因为"被拒"可能是：

| 情况 | 应该映射成 |
|---|---|
| 沙箱无法创建令牌 | `SANDBOX_UNAVAILABLE`（**不是命令失败**） |
| 命令被 ACL 拒绝 | `SANDBOX_DENIED` |
| 命令自己失败 | `COMMAND_FAILED`（带退出码） |

#### ★ 三路信号，取优先级

```text
① 沙箱进程退出码（最强，先看）
     125 → SANDBOX_UNAVAILABLE
     126 → SANDBOX_DENIED
② 受限令牌创建失败（沙箱内部，写 stderr 的特定前缀）
     "jlc-sandbox: " 开头 → 沙箱问题，不是命令问题
③ 命令的退出码（前两者都不成立时才是命令失败）
```

**〔为什么这样就不会误判〕** 因为沙箱的失败走**独立退出码**，
命令的正常失败走**命令自己的退出码**。两者不在同一个信号上竞争。

**〔stderr 只用于"沙箱失败的原因"，不用于"判定是否被拒"〕**

这与 DSH 的做法不同，**是我们改进的地方** —— DSH 没有独立退出码通道
（它靠 bwrap/Landlock 的 stderr 方言），我们有自己的沙箱进程，可以给干净信号。

### 8.4 ★★ 拒绝后给模型的提示（照 DSH 的精确文案）

DSH 的三条标记（原文）：

```text
[sandbox: file access denied under <mode> mode]

[sandbox: escalation available — retry this exact command once with
 sandbox_permissions (the narrowest wider mode that suffices) + justification;
 the approval prompt asks the user]

[sandbox: the sandbox runner itself failed under <mode> mode —
 the command did not run; this is a sandbox problem, not a command failure]
```

**三条各自的作用：**

| 标记 | 作用 |
|---|---|
| 第一条 | 告诉模型"被拒了"（不是命令本身错） |
| 第二条 | 告诉模型**怎么恢复**：用最窄的充分宽模式重试**同一条命令一次** |
| 第三条 | 区分"沙箱坏了"与"命令失败"——**重试命令没有意义** |

**〔第二条的"一次"很重要〕** 限制一次，防止模型反复升权试探。

#### 我们的文案（中文为主，保留英文标记便于解析）

```text
[sandbox: 在 <mode> 模式下该文件操作被拒]

[sandbox: 可以升权重试 — 用最窄的充分宽模式（workspace-write）
 加上 justification 重试这条命令一次；审批会询问用户]

[sandbox: 沙箱自身在 <mode> 模式下失败 — 命令没有运行；
 这是沙箱问题，不是命令失败]
```

**〔为什么保留英文前缀 `[sandbox: …]`〕** 它可被机器解析（用于分类与统计），
中文部分给人读。**DSH 也是这个结构。**

### 8.5 ★ 升权流程

```text
模型调用 run_command，带：
  argv: ['npm', 'install']
  sandbox_permissions?: 'workspace-write' | 'danger-full-access'
  justification?: '需要用 npm 装依赖'
```

**规则：**

| 条件 | 结果 |
|---|---|
| 未指定 `sandbox_permissions` | 用策略默认（`read-only`） |
| 指定了，但**更窄或相同** | 忽略（不需要升权） |
| 指定了**更宽**，且有 `justification` | 走审批 |
| 指定了更宽，**没有 justification** | `invalid`（模型必须说明理由） |
| 升权被拒 | 命令不执行，返回 `SANDBOX_DENIED` + 第二次标记 |
| **同一条命令已升权过一次** | 第二次请求 → `forbidden`（防试探） |

**〔为什么 justification 是必填〕** 审批时要给人看"它为什么要升权"。
没有理由的升权请求，人无法判断。

### 8.6 ★ 三条不变式（照 DSH）

```text
1. 失败关闭
   没有可用 runner / 无法创建受限令牌 → SANDBOX_UNAVAILABLE，
   绝不静默无隔离运行。

2. seam 只报告拒绝，从不授予权限
   沙箱不决定"能不能"，只决定"包不包得住"。
   批准流程在工具层（§4），不在沙箱。

3. 只约束文件影响
   模式词汇（read-only / workspace-write）只声称文件影响。
   网络（§6）与进程可见性（§8.7）**另行声明**，不混进同一句话。
```

**第三条是我们 v1.0 犯的错** —— 我们写"沙箱"时隐含了"网络也被管"，
但实际没有。**必须分开说。**

### 8.7 进程约束：Job Object（我们完全没有）

**问题**：

```text
agent 跑 `node server.js &`
  → 沙箱进程退出（命令"成功"）
  → server.js 还在跑，继承了受限令牌但**不再受管控**
```

**设计**：

```text
CreateJobObject(NULL, NULL)
SetInformationJobObject(JobObjectExtendedLimitInformation,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK?)
AssignProcessToJobObject(job, 子进程)
```

| 限制项 | 值 |
|---|---|
| `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` | 沙箱退出时杀掉整棵进程树 |
| `JOB_OBJECT_LIMIT_ACTIVE_PROCESS` | 最多 32 个进程 |
| `JOB_OBJECT_LIMIT_PROCESS_MEMORY` | 单进程 2 GB |
| `JOB_OBJECT_LIMIT_JOB_MEMORY` | 整树 4 GB |

**〔为什么要限进程数〕** 否则 fork bomb 一个命令就能拖死机器。

**〔为什么要限内存〕** 一个 `npm` 编译可能吃几 GB；不限会 OOM 整机。

### 8.8 网络过滤：WFP（我们完全没有）

**codex 的实现**：`wfp.rs` 422 行 + `wfp_setup.rs` 211 行，
用 `FwpmEngineOpen0` / `FwpmFilterAdd` 给沙箱身份装阻断过滤器。

**我们的两档**（§6.3 已说明为什么不做 `allow-hosts`）：

```text
deny       装一条 BLOCK 全出站过滤器
allow-all  不装过滤器
```

**实现要点（照 codex）**：

```text
① FwpmEngineOpen0(NULL, RPC_C_AUTHN_WINNT, NULL, NULL, &engine)
② FwpmSubLayerAdd0(...)  建子层
③ FwpmFilterAdd0(...)    BLOCK 规则：条件 = 沙箱 SID，动作 = FWP_ACTION_BLOCK
④ 用 WFP 的 persistent 模式，进程退出后规则仍生效（避免竞态）
```

**〔为什么 persistent〕** 如果是进程内规则，沙箱进程一退规则就没了，
子进程会在那之后获得网络 —— 这正是"后台进程逃逸"的变种。

### 8.9 沙箱环境搭建（codex 的 `setup.rs` 2181 行，我们完全缺）

**codex 的做法**（从 `setup_error.rs` 的 32 个错误码反推）：

```text
① 检查是否已装好（identity.rs 的 sandbox_setup_is_complete）
② 未装好 → 提权启动 helper（ShellExecuteExW + UAC）
③ helper 创建：
     · 沙箱专用用户账号（SandboxUserRecord）
     · 沙箱用户本地组
     · 用 DPAPI 保护密码，写 secrets 文件
     · 用 ACL 锁死沙箱目录
     · 装防火墙规则
④ 写 setup marker（版本号，版本不符要重装）
```

**我们的取舍**：**不采用沙箱专用账号**，继续用受限令牌（`jlc-sandbox.exe` 已验证）。

| 方案 | 优点 | 缺点 |
|---|---|---|
| 受限令牌（我们） | **无需提权、无需建账号** | 强度略低（同一用户上下文） |
| 沙箱专用账号（codex） | 更强隔离（不同用户） | **要 UAC 提权、要管理密码、要处理账号生命周期** |

**〔为什么我们选受限令牌〕** DSH 的 `sandbox-windows-acl` 也是这条路，
而且**我们的 S1 已经实测跑通**（§0.1 的六条验收）。
换成专用账号要重做全部实测，收益不足以抵。

**但必须补**：
- **就绪检查**（`sandbox_setup_is_complete` 的等价物）：启动时就知道沙箱能不能用
- **错误分类**：至少照 codex 分出 8 类（不是 32 类，但要够诊断）

### 8.10 ★ 错误分类（照 codex 的 32 类，缩到 8 类）

| 我们的码 | 对应 codex | 触发 |
|---|---|---|
| `sandbox_unavailable` | `OrchestratorElevationRequired` 等 | 无法创建受限令牌 |
| `sid_resolve_failed` | `HelperSidResolveFailed` | 拿不到 logonSid / Everyone |
| `workspace_sid_failed` | — | 工作区 SID 派生失败 |
| `acl_grant_failed` | `HelperSandboxLockFailed` | 授予工作区权限失败 |
| `spawn_failed` | `OrchestratorHelperLaunchFailed` | `CreateProcessAsUserW` 失败 |
| `policy_invalid` | — | policy.json 格式错 |
| `path_not_found` | — | 工作区不存在 |
| `internal` | `HelperUnknownError` | 未映射 |

**〔为什么要分类〕** 否则"沙箱坏了"和"命令被拒"混在一起，
用户看到的是"命令失败"——**那会让人去调试命令，而问题在沙箱**。

### 8.11 ★ 临时目录

**问题**：`npm` / `tsc` / `git` 会写临时文件。
若不放开 `%TEMP%`，这些命令全部失败。

**DSH 的做法**：

> `workspace-write` 模式下可写「策略的工作区根目录加 `/tmp`」
> （bwrap 下为临时目录，Landlock 下为宿主 `/tmp`，Seatbelt 下为 `/private/tmp` 加每用户临时目录）

**我们的设计**：**私有临时目录**，不是系统 `%TEMP%`。

```text
<~/.jlc/sandbox-tmp/<agentId>-<pid>/
  → GRANT workspaceSid 完全权限
  → 传给子进程的 TMP / TEMP / TMPDIR 都指向它
  → 命令结束后删除
```

**〔为什么不用系统 `%TEMP%`〕** 那是**共享面**：
agent A 写进去的文件能被 agent B 读到，也能被同机其他进程读到。
**私有目录不会有这个问题。**

### 8.12 ★ 拒绝从 stderr 推断 vs 独立退出码（我们的改进）

| | DSH | 我们 |
|---|---|---|
| 判定"被拒" | **stderr 方言特征** | **退出码 126** |
| 可能的误判 | 应用打印相同文字 → 误判为拒绝 | 无 |
| 可能的漏判 | 特征不在保留尾部 → 漏判 | 无 |
| 沙箱失败 | 同一通道 | **退出码 125，独立** |

**这一条我们比 DSH 强**，因为 DSH 必须兼容 bwrap/Landlock/Seatbelt
三种后端（它们只有 stderr），而我们**有自己的沙箱进程**，可以给干净信号。

**〔但要如实说〕** 如果将来加 Linux 后端（Landlock/bwrap），
那部分仍要靠 stderr 推断 —— **限制会回来**。那时要么接受，要么学 codex
用独立 helper 进程（有退出码）。

### 8.13 要补的完整清单

| # | 内容 | 参考 | 预估行数 |
|---|---|---|---|
| S2 | 违规上报（`audit.rs` 等价） | codex 366 | 300 |
| S5 | 网络过滤 WFP | codex 422+211 | 450 |
| S6 | Job Object 进程约束 | codex `process.rs` | 250 |
| S7 | 就绪检查（identity） | codex 406 | 200 |
| S8 | 错误分类（8 类） | codex `setup_error.rs` | 250 |
| S9 | 临时目录授予 | DSH | 150 |
| S10 | 日志（沙箱内） | codex `logging.rs` | 150 |
| S11 | 路径规范化 | codex 814B | 100 |
| S12 | 禁止读解析 | codex 384 | 300 |
| S13 | capability SID 体系 | codex `resolved_permissions.rs` 489 | 400 |
| S14 | 私有桌面/窗口站 | codex `desktop.rs` | 200 |
| 抽象层 | 四层 seam（TS 侧） | DSH | 800 |
| 执行器 | `run_command` 工具 | DSH | 400 |

**合计约 3,950 行 Rust + 1,200 行 TS ≈ 5,150 行**，
加上现有 545 行 → **约 5,700 行**。

> **比 codex 的 11,937 小，因为我们不做沙箱专用账号（省掉 setup.rs 的 2,181 行）
> 和 helper 物化（566 行）。但要承认：我们的隔离强度低于 codex。**

### 8.14 与 codex 的强度差异（必须如实说）

| 维度 | codex | 我们 |
|---|---|---|
| 身份 | **独立沙箱用户账号** | 当前用户的受限令牌 |
| 提权 | 需要（一次性 setup） | **不需要** |
| 文件隔离 | ACL + capability SID | ACL + workspaceSid |
| 能否被绕过 | 更难（不同用户） | 稍易（同用户的其他令牌） |
| 部署复杂度 | 高（UAC + 账号生命周期） | **低** |

**〔结论〕** 我们选受限令牌是**工程取舍**，不是"更强的方案"。
**必须在文档里承认这一点**，不能声称"和 codex 一样安全"。

## 9. 验收标准

### 9.1 ★ 方法论（照 `audit-response.md:114`）

> 验收条件必须是「**有/无沙箱会得到不同结果**」的用例。

**反例（假阳性）**：用 `C:\Windows` 测写权限 —— 普通用户本来就写不了。
**正例**：用 `%USERPROFILE%\probe.txt` —— 无沙箱能写，有沙箱被拒。

### 9.2 逐条验收

| # | 标准 | 怎么验 |
|---|---|---|
| 1 | 沙箱内能跑外部 exe | `node -e "console.log('OK')"` → OK |
| 2 | ★ 写工作区外被拒 | 同一命令两遍：无沙箱 WROTE / 有沙箱 EPERM |
| 3 | ★ 写工作区成功 | 工作区内写文件 |
| 4 | 写 denyWrite 路径被拒 | 写 `.git/config` → 被拒 |
| 5 | 读工作区成功 | `readFileSync` |
| 6 | 命令不在白名单被拒 | `argv=['rm','-rf','/']` → forbidden |
| 7 | 参数模式生效 | `git push` 不在白名单 → forbidden；`git status` → 通过 |
| 8 | ★ 环境变量不含密钥 | 沙箱内 `process.env` 无 `*KEY*` `*TOKEN*` |
| 9 | 审批不可用时拒绝 | `approvalAvailable=false` + ask → forbidden |
| 10 | ★ 网络默认禁 | 沙箱内 `fetch('https://example.com')` → 失败 |
| 11 | 进程树被杀 | 起后台进程，命令结束后它不存在 |
| 12 | 违规落盘 | 每次拒绝在 `violations.ndjson` 里有一条 |
| 13 | 输出截断 | 输出 100KB → 返回截断标记 |
| 14 | agent 只能收紧 | 工作区 read-only + agent read-write → 仍 read-only |
| 15 | ★ 并发写同一文件不丢更新 | 两个 agent 同时改同一文件 → 一个成功、一个 conflict |
| 16 | 单文件超 8MB 被拒 | 写 9MB → invalid |
| 17 | 审计文件不可被 agent 触达 | 尝试写 `~/.jlc/violations.ndjson` → forbidden |
| 18 | ★ apply_patch 与沙箱共用同一 denyWrite 判定 | 同一路径两者结论一致 |
| 19 | ★ **默认模式是 read-only** | 不带 sandbox_permissions 的写命令 → 被拒 |
| 20 | ★ **拒绝用退出码而非 stderr** | 命令自己打印 "Access denied" → **不算**沙箱拒绝 |
| 21 | ★ **沙箱失败与命令失败可区分** | 杀掉沙箱 exe → SANDBOX_UNAVAILABLE，不是 command failed |
| 22 | **升权需 justification** | 带更宽模式但无理由 → invalid |
| 23 | **同一条命令只能升权一次** | 第二次升权请求 → forbidden |
| 24 | **私有临时目录可写** | `npm` 类命令能写 TEMP |
| 25 | **系统 %TEMP% 不可写** | 写系统 TEMP → 被拒（共享面不开放） |
| 26 | **进程数与内存受限** | fork bomb → 被 Job Object 挡住 |
| 27 | **沙箱就绪检查** | 未装好时启动就报 sandbox_unavailable，不是运行时才炸 |
| 28 | **错误码可区分 8 类** | 每种失败路径返回对应码 |

### 9.3 破坏验证（每条都必须让测试挂）

```text
① 去掉 logonSid            → 验收 1 挂（exe 无法执行）
② GRANT 授给用户 SID        → 验收 3 挂（工作区写不了）
③ 去掉 denyWrite 判定       → 验收 4 挂
④ env 不裁剪                → 验收 8 挂
⑤ 去掉 fail-closed          → 验收 9 挂
⑥ 去掉 Job Object           → 验收 11 挂
⑦ allow 盖住 deny           → 验收 4 挂（deny 优先被破坏）
⑧ 去掉写前 hash 校验          → 验收 15 挂（lost update）
⑨ 去掉文件锁                  → 验收 15 挂（同机并发）
⑩ apply_patch 与沙箱用两套规则 → 验收 18 挂（裂缝）
⑪ 默认模式改回 workspace-write → 验收 19 挂
⑫ 拒绝改回 stderr 推断        → 验收 20 挂（应用自己打印被误判）
⑬ 去掉 Job Object             → 验收 26 挂（fork bomb）
⑭ 放开系统 %TEMP%             → 验收 25 挂
```

---

## 10. 实现顺序（依赖顺序，不是难度裁剪）

**全部都要做。以下只是"什么必须先于什么"。**

| 步 | 内容 | 依赖 | 验收 |
|---|---|---|---|
| **1** | 四层 seam 抽象（provider / policy / confine） | — | 结构可测 |
| **2** | `run_command` 执行器（argv + spawn + 输出） | 1 | 9.2 的 1、2、3、13 |
| **3** | 权限五维判定（§2.2 七步） | 2 | 4、6、7、14 |
| **4** | denyWrite 判定函数共享（apply_patch 与沙箱） | 3 | 18 |
| **5** | 环境变量策略（§5） | 2 | 8 |
| **6** | 退出码三路判定（§8.3） | 2 | 20、21 |
| **7** | 三种模式 + 默认 read-only（§8.2） | 2 | 19 |
| **8** | 升权流程 + justification + 一次限制（§8.5） | 7 | 22、23 |
| **9** | 审批连接（§4） | 8 | 9 |
| **10** | 违规上报（§7） | 3 | 12 |
| **11** | Job Object 进程约束（§8.7） | 2 | 26 |
| **12** | 网络过滤 WFP 两档（§6.3） | 2 | 10 |
| **13** | 私有临时目录（§8.11） | 2 | 24、25 |
| **14** | 沙箱就绪检查（§8.9） | 2 | 27 |
| **15** | 错误分类 8 类（§8.10） | 14 | 28 |
| **16** | 并发控制（文件锁 + 写前 hash）（§6.5.1） | 3 | 15 |
| **17** | 配额（§6.5.2） | 2 | 16 |
| **18** | capability SID 体系（§8.13 S13） | 7 | 多工作区分别授权 |
| **19** | 禁止读解析（§8.13 S12） | 3 | denyRead 生效 |
| **20** | 私有桌面 / 窗口站（§8.13 S14） | 7 | 无 UI 泄漏 |
| **21** | 沙箱内日志（§8.13 S10） | 2 | 可诊断 |
| **22** | `allow-hosts` 网络 | 12 | **未实现，明确标注** |

**依赖链：**

```text
1 抽象 ─→ 2 执行器 ─→ 3 权限判定 ─→ {4 共享判定, 5 env, 6 退出码, 7 模式}
                                        └─→ 8 升权 ─→ 9 审批
                     └─→ 10 违规、11 Job、12 WFP、13 临时目录、14 就绪 ─→ 15 错误码
3 ─→ 16 并发、17 配额、19 禁止读
7 ─→ 18 capability、20 桌面
```

**为什么 1 和 2 在最前**：四层 seam 决定了后面所有接口的形状。
先写执行器再改 seam，等于重写。

---

## 11. 本文的不确定处（如实标注）

| 项 | 不确定什么 |
|---|---|
| **`allow-hosts` 的实现** | DNS 解析位置、IP 漂移、是否需提权。**未验证** |
| **WFP 是否需要管理员** | codex 的 `install_wfp_filters_for_account` 命名暗示需要，**未核实** |
| **`npm test` 在沙箱内的实际行为** | 需要 `TEMP` 写权限。**未实测** |
| **claudeCode 的六个 permission-mode 语义** | 只有 `--help` 的枚举名，**没有实现细节**（255MB 二进制，无源码） |
| **codex 的 `Granular` 审批何时用** | 读到枚举，没读到判定逻辑 |
| **Job Object 与受限令牌的交互** | 未实测 |
| **并发写同一文件的实际冲突率** | 未实测。多个 agent 同时改同一文件在我们的场景里多常见，还不知道 |
| **`confine()` seam 在 Windows 上的形状** | DSH 是 Linux/macOS 的 bwrap/Landlock/Seatbelt。Windows 受限令牌能不能同样"只包装 argv 不执行"，**未验证** |
| **capability SID 体系是否值得做** | codex 用它做多级授权（`resolved_permissions.rs` 489 行）。我们现在的单一 workspaceSid 够不够，未验证 |
| **私有桌面/窗口站是否必需** | codex 用了（`desktop.rs`）。不用的风险（UI 泄漏/剪贴板）我们没评估 |
| **Job Object 与沙箱进程的时序** | 沙箱进程是父，命令是子。Job 应该建在沙箱里还是 Node 里，未验证 |
| **我们与 codex 的强度差距有多大** | 受限令牌 vs 独立账号，**没有量化对比**。只能说"稍弱"，说不出差多少 |

**这些都必须写进实现日志，不能当成已知。**

---

## 12. 与被否决设计的对照（避免重新提出）

| 被否决 | 本文怎么避 |
|---|---|
| **§17 #44 一维权限阶梯** | §2 用五个正交维度 |
| **§17 #45 审批用布尔** | §4.1 用四态（allow/deny/timeout/unavailable） |
| **§17 #46 审批不可用放行** | §4.3 fail-closed |
| **§17 #49 只靠进程内路径校验** | §3 所有命令过沙箱 |
| **§17 #15 打断原语** | 无关，未涉及 |
