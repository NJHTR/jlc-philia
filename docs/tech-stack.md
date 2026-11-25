# 技术选型

| 项 | 内容 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-11-25 |
| 配套 | 五份设计文档见 [`README.md`](./README.md) |
| 状态 | 决策记录（ADR 风格） |

> **这份文档回答：实现前必须定下来的技术选择，各自选了什么、为什么、代价是什么。**
>
> 方法：**先查四个参考项目怎么做的，再看本机实际能力，最后给结论。**
> 不凭印象，每条决策都带证据。

---

## 目录

1. [决策方法](#1-决策方法)
2. [当前基线](#2-当前基线)
3. [决策总览](#3-决策总览)
4. [逐条决策](#4-逐条决策)
5. [还没定的](#5-还没定的)
6. [四个项目的设计对比（取长补短）](#6-四个项目的设计对比取长补短)

---

## 1. 决策方法

每条决策过三道：

```text
① 参考项目怎么做的        ← 它们跑在生产上，是被验证过的默认值
② 本机/本项目的实际约束    ← 版本、内置能力、已有代码
③ 代价与收益              ← 明确写"放弃了什么"
```

**〔为什么不直接抄参考项目〕** 因为它们的约束和我们不同：

| | DSH | Codex | EasyCode | Claude Code | 我们 |
|---|---|---|---|---|---|
| Node | **24+** | 无（Rust） | 无（Rust） | 未知 | **22.17** |
| 形态 | 桌面 Electron | CLI | CLI | CLI | 本地应用 + 薄服务 |
| 团队规模 | 大 | 大 | 大 | 大 | 1 人 |

**我们最像 DSH**（TS + pnpm + 桌面），但 **Node 版本低两个大版本**，这直接排除了一些选择。

---

## 2. 当前基线

**已验证的本机能力：**

```text
Node        v22.17.0
pnpm        11.1.3
TypeScript  5.9.3（项目内）
Rust        1.95.0（cargo 可用）
WebView2    158.0.4370.33（已安装）
Chrome / Edge  均已安装
```

**已验证的 Node 内置模块：**

| 模块 | 状态 | 用途 |
|---|---|---|
| `node:sqlite` | ✅ 可用（**实验性，会打 warning**） | 将来任务板升级 |
| `node:test` | ✅ | 测试（当前 56 个测试） |
| `node:http` | ✅ | 本地守护进程 |
| `node:crypto` | ✅ | 令牌、内容哈希 |
| `node:worker_threads` | ✅ | agent 并行 |
| `node:fs/promises` | ✅ | 全部文件操作 |
| `node:child_process` | ✅ | git / 外部工具 |

**已实现的代码基线：**

```text
local/          10 个源文件，零外部依赖（只用 node:* 内置）
                56 个测试，0.7 秒跑完
```

**〔这是最有价值的资产〕** 零依赖意味着：没有 `npm audit` 噪音、没有原生编译、没有版本冲突、安装即用。

---

## 3. 决策总览

| # | 决策点 | 选择 | 状态 |
|---|---|---|---|
| D1 | 本地运行时语言 | **TypeScript + Node** | ✅ 已定（已实现） |
| D2 | 运行时依赖策略 | **零运行时依赖，只用 `node:*`** | ✅ 已定 |
| D3 | 测试框架 | **`node:test`** | ✅ 已定（已用） |
| D4 | 构建方式 | **`tsc`**（不上 bundler） | ✅ 已定 |
| D5 | 桌面壳 | **Tauri**（先浏览器验证） | ✅ 已定 |
| D6 | 薄服务语言 | **TypeScript + Node** | ✅ 已定 |
| D7 | 实时推送 | **fetch + ReadableStream（SSE）** | ✅ 已定 |
| D8 | schema 校验 | **手写校验**（不引 zod） | ✅ 已定 |
| D9 | 任务板介质 | **文件 + 锁**，需要时换 `node:sqlite` | ✅ 已定 |
| D10 | 模型接入 | **OpenAI 兼容协议 + 自写 client** | ✅ 已定 |
| D11 | 搜索 | **内置遍历 + 子串匹配**，不上 ripgrep | ✅ 已定 |
| D12 | 进程模型 | **单进程 + worker_threads** | ✅ 已定 |
| D13 | 包管理 | **pnpm** | ✅ 已定 |
| D14 | 桌面壳的具体方案 | Tauri v2 vs 自建 webview | ⚠️ 待定 |
| D15 | 分发/自动更新 | — | ⚠️ 待定 |
| D16 | 文件写入 | **只走结构化补丁 `apply_patch`**，无 `write_file` | ✅ 新定 |
| D17 | 上下文预算 | **`Retention` 三态**（Required / Historical / Optional），百分比只作初始分配 | ✅ 新定 |
| D18 | 任务板隔离 | **可选 worktree**，默认 none | ✅ 新定 |
| D19 | 生命周期钩子 | **4 个事件 + 脚本**（pre_tool / post_tool / session_start / turn_end） | ✅ 新定 |
| D20 | 压缩后 | **重放 Required 段**（配合 `shadowedSeqs`） | ✅ 新定 |
| D21 | 真沙箱 | **分层做**：先给 `run_command` 套 Windows 受限令牌（S1） | ✅ 新定 |

---

## 4. 逐条决策

### D1 本地运行时语言：TypeScript + Node

**证据：**

| 项目 | 语言 | 说明 |
|---|---|---|
| Claude Code | TypeScript/Node | CLI + 桌面 |
| DSH | TypeScript/Node | 桌面（Electron） |
| Codex | Rust | CLI |
| EasyCode | Rust | CLI |

**四家里两家是 TS。** 而我们的界面是 Vue/TS，本地运行时用 TS 可以共享类型、共享工具链、共享测试方式。

**〔为什么不选 Rust〕** 因为我们的核心复杂度不在性能，在**编排与上下文管理**——那部分 Rust 不会更快，只会更慢地写。而 `local/` 目前的瓶颈是模型调用（秒级），不是文件操作（微秒级）。

**〔放弃了什么〕** 单文件二进制分发（Rust 的强项）。代价由 Tauri 打包抵消。

---

### D2 运行时依赖策略：零依赖，只用 `node:*`

**证据：** 当前 `local/` 的 import 只有 `node:` 前缀的模块。

```text
node:child_process  node:crypto  node:fs  node:fs/promises  node:http
node:os  node:path  node:url  node:util
```

**〔为什么这是硬约束，不是偏好〕**

| 收益 | 说明 |
|---|---|
| **无供应链风险** | 没有第三方包，就没有投毒 / 破坏性更新 |
| **无原生编译** | 不需要 `node-gyp`、Visual Studio、Python |
| **安装即用** | `git clone` + `node` 就能跑 |
| **测试快** | 56 个测试 0.7 秒 |
| **可审计** | 全部代码是我们自己写的 |

**〔代价〕** 所有东西都得手写。**但需要手写的东西很少**——这也是为什么这个约束成立。

**〔什么时候可以破例〕** 只有一个条件：**某个功能自己写会明显更差**。目前没有遇到。

---

### D3 测试框架：`node:test`

**证据：** 项目已用，56 个测试 0.7 秒跑完，零依赖。

**〔为什么不选 vitest〕** 虽然 DSH 用 vitest：

| | `node:test` | vitest |
|---|---|---|
| 依赖 | 0 | vite + vitest 等一批 |
| 速度（本项目） | 0.7s | 预计相近甚至更慢（启动成本） |
| 快照 / 覆盖率 | 无 | 有 |
| watch 模式 | `--watch` 支持 | 更好 |

**结论：本项目需要的是"断言 + 并发"，`node:test` 就够。** 等真需要快照或覆盖率时再加。

---

### D4 构建方式：`tsc`，不上 bundler

**证据：** DSH 用 `tsdown`（bundler），但它有 70+ 包要打包成一个分发物。我们只有 `local/`（10 个文件），**产物是给 Node 直接跑的目录，不是单文件**。

**〔为什么不上 bundler〕**

| | `tsc` | tsdown/esbuild |
|---|---|---|
| 配置 | 一个 tsconfig | 一套 bundler 配置 |
| 产物 | 一一对应的 `.js` | 打包成少数文件 |
| 调试 | 堆栈直接对应源码 | 需要 sourcemap 映射 |
| 依赖 | 已有 | +1 个 devDep |

**〔什么时候要改〕** 当要打成**单文件可执行**（`node --experimental-sea` 或 Tauri 内嵌）时。那是分发阶段的事。

---

### D5 桌面壳：Tauri（先浏览器验证）

**证据（本机实测）：**

| 方案 | 进程 | 内存 | 来源 |
|---|---|---|---|
| Electron（DSH Desktop 实测） | 6 | **1149 MB** | 本机测量 |
| Tauri（系统 WebView2） | 2~3 | 约 200 MB | 同内核估算 |
| Chrome app 模式 + `jlc serve` | 0 新增 | **serve 45 MB + 窗口 49 MB** | 本机测量 |

**本机前置条件全部具备：** Rust 1.95 + WebView2 158。

**〔为什么 Tauri 而不是 Electron〕** 省约 950MB。UI 代码（Vue）在两个壳里完全一样，所以**这个决定可以推迟到最后**。

**〔为什么先浏览器验证〕** 因为套壳会掩盖真实问题。先在浏览器里跑通数据流，确认正确，再包装——**万一 WebView2 上玻璃渲染有问题，你已经在浏览器看到正确效果，能立刻判断是内核差异而不是代码错误**。

**〔风险〕** 界面重度依赖 `<liquid-glass>`（WebGL）+ `requestVideoFrameCallback` + `mask-image`。WebView2 是 Chromium 内核，Windows 上应与 Chrome 一致；**macOS 的 WKWebView 和 Linux 的 WebKitGTK 未验证**。

---

### D6 薄服务语言：TypeScript + Node

**证据：** 薄服务只做四件事：身份、成员权威、授权、消息中转。**没有计算密集的部分。**

**〔为什么与本地同语言〕**

| 收益 | 说明 |
|---|---|
| **共享类型** | 消息格式、错误码、字典定义只写一份 |
| **共享校验** | 同一套 schema 检验两端 |
| **一套工具链** | 同 pnpm、同 tsconfig、同测试方式 |
| **一个人维护** | 不用在两种语言间切换 |

**〔为什么不是 Go/Rust〕** 薄服务的性能需求是"撑住几十个开发者"，Node 完全够。**引入第二种语言只为一个 200 行的消息转发服务，是纯粹的成本。**

**〔为什么不是复用现有的 Spring Boot〕** 因为它的消息模型是 MySQL 表（`im_message`），与设计的 append-only 文件相反。**改造成本 > 重写成本。**

---

### D7 实时推送：`fetch` + `ReadableStream`（SSE）

**证据：** 设计文档 §14 已定。

**〔为什么不用原生 `EventSource`〕** 它**无法设置 `Authorization` 头**——只能把 token 塞 query string，会进服务器日志、浏览器历史、代理日志。

**〔为什么不用 WebSocket〕** 因为我们只需要**单向推送**（服务端 → 客户端）。WebSocket 提供双向，代价是：

| | SSE（fetch 流） | WebSocket |
|---|---|---|
| 协议 | HTTP | 独立握手 |
| 代理穿透 | ✅ 天然 | ⚠️ 需要配置 |
| 重连 | 自己实现（简单） | 自己实现 |
| 双向 | ❌ | ✅ |

**我们不需要双向**——发消息走普通 POST。所以 SSE 更简单。

---

### D8 schema 校验：手写，不引 zod

**证据：** DSH 用 zod（`z.infer` 让消费方类型无需重复声明）。这是好方案，但**对一个零依赖项目是破例**。

**〔我们的替代〕** 手写校验函数，集中在一处：

```ts
// 已经在 local/src/ 里这么做
function toMessageRecord(parsed: Record<string, unknown>): MessageRecord {
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1)
    throw new Error('seq 必须是正整数');
  ...
}
```

**〔收益〕** 错误信息**可以写得更像人话**（"seq 必须是正整数"），而 zod 的默认错误是结构化的英文。

**〔代价〕** 类型与校验两处维护，可能不同步。

**〔什么时候改〕** 当校验逻辑超过约 300 行，或需要递归结构校验时，引 zod 就划算了。

---

### D9 任务板介质：文件 + 锁，需要时换 `node:sqlite`

**证据：** 设计文档体系 §12.1 已定"按域选介质"。并已验证 `node:sqlite` 在本机可用。

**〔为什么先文件〕** 因为 `jlc serve` 是唯一写者，认领只是内存一次 CAS，崩溃后从文件重建。**数据库要解决的并发写问题，单写者已经消掉了。**

**〔升级路径已确认可行〕** `node:sqlite` 是 **Node 内置**，所以将来给任务板换介质时：

- 不需要 `better-sqlite3`（要原生编译）
- 不需要 `sqlite3`（要原生编译）
- 不需要任何新依赖

**〔代价〕** 实验性 API，Node 升级时可能变。**缓解：只用 `DatabaseSync` 最基础的 API，不碰扩展特性。**

---

### D10 模型接入：OpenAI 兼容协议 + 自写 client

**〔为什么 OpenAI 兼容〕** 它已经是事实标准：DeepSeek、OpenAI、通义、Kimi、本地 vLLM/Ollama 全都提供这个接口。**写一个 client 就能接所有。**

**〔为什么自写〕** 官方 SDK（`openai` npm 包）会带来依赖树。而我们只需要三个调用：

```text
POST /chat/completions        （非流式）
POST /chat/completions (stream)（流式）
POST /embeddings              （暂不需要，见 D11）
```

**〔代价〕** 要自己处理 SSE 解析、重试、超时、usage 统计。**约 200 行。**

**〔放弃了什么〕** 官方 SDK 的便利（自动重试、类型定义）。换来零依赖。

---

### D11 搜索：内置遍历 + 子串匹配，不上 ripgrep

**证据：** 设计文档 §9.5 已定"指针 + grep"。但"grep"指的是**语义上的全文检索**，不一定是 `ripgrep` 二进制。

**〔为什么不用 ripgrep〕**

| | 内置遍历 | ripgrep |
|---|---|---|
| 依赖 | 0 | 需要安装/打包二进制 |
| 跨平台 | ✅ | ✅ 但要分发三平台二进制 |
| 速度（7 万条记忆） | 约 10~20ms | 更快（但都不构成瓶颈） |
| 正则支持 | JS RegExp | PCRE 风格（更强） |

**〔结论〕** 我们的检索量级（单 agent 记忆 < 10 万条）用内置遍历足够。**ripgrep 是给百万行代码库的，不是给几千条记忆的。**

**〔什么时候换〕** 单次检索 > 200ms 时。

---

### D12 进程模型：单进程 + `worker_threads`

**证据：** 运行时设计 §6.2 已定"逻辑上 N 个状态机，物理上共享有界线程池"。

**〔为什么不用多进程〕**

| | 单进程 + worker | 多进程 |
|---|---|---|
| 状态共享 | 内存直接共享 | 需要 IPC / 序列化 |
| 崩溃影响 | 全挂 | 隔离 |
| 复杂度 | 低 | 高 |

**〔为什么单进程可接受〕** 因为**崩溃后的恢复成本很低**——真相都在文件里，重启就好。多进程的隔离价值在于"部分崩溃继续服务"，而本地应用不需要这个。

**〔注意〕** agent 的模型调用是 IO 等待，用 `worker_threads` 其实收益有限（Node 的异步 IO 已经处理）。**worker 主要用于 CPU 密集的本地操作**（如大文件哈希、语法解析）。所以：**先单线程异步，测到瓶颈再加 worker。**

---

### D13 包管理：pnpm

**证据：** 本机已有 pnpm 11.1.3，DSH 用 pnpm 11.28.5。

**〔注意一处现状问题〕** 本项目里**同时有 `package-lock.json` 和 `pnpm-lock.yaml`**，这是历史遗留。**建议删掉 `package-lock.json`，统一到 pnpm。**

---

### D14 ⚠️ 待定：Tauri v2 vs 自建 webview

**（这一条还没定，见 §5）**

---

### D15 ⚠️ 待定：分发与自动更新

**（这一条还没定，见 §5）**


### D16 文件写入：只走结构化补丁（`apply_patch`）

**证据：** codex 与 easyCode 的 `apply-patch` crate（`lib.rs` 1582 行 + `parser.rs` 623 行 + `seek_sequence.rs` 152 行）；Claude Code 用 `Edit`/`Write` 工具 + `PreToolUse` 拦截。

**为什么：**

| 如果 agent 直接写文件 | 走补丁 |
|---|---|
| 无法审查改了哪几行 | 补丁本身就是 diff，可读 |
| 无"改之前"状态 | 反向补丁可回滚 |
| 两人改同文件互相覆盖 | 补丁带上下文定位，冲突可检测 |
| 写完才知道错 | 应用前可校验 |

**具体做法：**

```text
工具集里没有 write_file。
唯一的写入入口是 apply_patch(path, hunks)。
```

补丁格式沿用 unified diff 风格 + 上下文锚点；定位算法处理"上下文漂移"（原文件已经变了，但按附近几行仍能定位）。

**放弃了什么：** 模型要生成补丁而不是整段内容。**对长文件这是优势（省 token），对新建文件是负担**——所以新建文件允许 `apply_patch` 的 "add file" 形式，仍然是补丁。

**什么时候改：** 不会改。这是写入的基础方式，改等于推翻整个审计模型。

---

### D17 上下文预算：`Retention` 三态，不是百分比

**证据：** easyCode `guardian-context` 的 `enforcement.rs`：

```rust
enum Retention {
    Required,                  // 绝不驱逐
    Historical,                // 同优先级里老的先走
    Optional(BudgetPriority),  // 按优先级
}
```

而我们原来只有百分比（指针 ≤8%、摘要 ≤15%…）。

**为什么百分比不够：** 它只能回答"给多少"，不能回答"不够时先砍谁"。且数字是拍脑袋的，换模型就该变。

**具体做法：**

```text
每段内容带 Retention：
  Required           —— 系统约束、工具清单、被 @ 的那条
  Historical         —— 对话历史
  Optional(priority) —— 摘要、记忆索引、背景资料

驱逐顺序：Optional(low) → Optional(mid) → Historical → 绝不驱逐 Required
```

**放弃了什么：** 百分比作为"初始分配"仍保留，但**不再是裁剪依据**。多了一个字段要维护。

**什么时候改：** 不会改，除非换成完全不同的上下文模型。

---

### D18 任务板支持 worktree 隔离

**证据：** easyCode `worktree` crate（`lib.rs` 380 行 + `git.rs` 213 行）；DSH 只有 `writeScopes` 提示。

**为什么：** 我们 §9.8.4 说"冲突靠 CAS + 说话协商"。但**协商解决不了文件级冲突**——两个 agent 都改了同一行，话说完还是得合并。

**具体做法：**

```text
任务认领时可选：
  isolation: none       —— 直接改（默认，快）
  isolation: worktree   —— 分配独立 git worktree，完成后合并
```

worktree 要带 `keep_count` 自动清理（easyCode 默认 15 个）。

**放弃了什么：** worktree 有磁盘与 git 操作成本。所以**默认仍是 none**，只在检测到写范围重叠时建议升级。

**什么时候改：** 如果 worktree 的原生 `git worktree` 在 Windows 上表现不佳，改为整目录复制。

---

### D19 生命周期钩子：4 个事件 + 脚本

**证据：** Claude Code 有 14+ 事件、四种 hook 类型（`command` / `prompt` / `agent` / `http`），且 `deny` 在任何权限模式下都生效。

**为什么只做 4 个：** Claude Code 的 14 个事件覆盖 IDE 集成、配置变更、配额恢复等场景；我们是新应用，**先做"能拦、能记、能注入"三件事**。

**具体做法：**

```text
pre_tool       工具执行前，可拦（禁区在这里）
post_tool      执行后（格式化、记录）
session_start  会话开始（注入指针）
turn_end       turn 结束（触发巩固检查）
```

配套两条 Claude Code 的细节：

| 机制 | 为什么抄 |
|---|---|
| `Stop` hook 阻断上限 8 次 + `stop_hook_active` 标志 | 防 hook 无限循环（真实的坑） |
| `onFailure: block` 可配置 | 默认不阻断；关键 hook 才阻断 |

**放弃了什么：** `prompt` / `agent` 类型 hook（要额外模型调用）。

**什么时候改：** 需要"用模型判断要不要拦"时加 `prompt` 类型。

---

### D20 压缩后重放 Required 段

**证据：** Claude Code 的 `SessionStart(compact)` hook 允许压缩后重新注入关键上下文；DSH 的 `shadowedSeqs` 保证原文可回读。

**为什么两个都要：**

| 机制 | 解决什么 |
|---|---|
| `shadowedSeqs` | 「想找回原文」 |
| 压缩后重放 Required | 「不用找回也知道关键约束」 |

**具体做法：**

```text
压缩完成后：
  1. 生成摘要（遮蔽 shadowedSeqs）
  2. 立即重放所有 Retention::Required 的内容
  3. 记录本次重放了哪些
```

**放弃了什么：** 压缩后上下文会比"纯摘要"大一些。这是**有意为之**——省 token 不如保证不丢约束。

**什么时候改：** 不会改。

---

### D21 真沙箱：分层做，先给 `run_command` 套受限令牌

**证据：** codex `windows-sandbox-rs` 的 `token.rs`（480 行）用 `CreateRestrictedToken(WRITE_RESTRICTED | LUA_TOKEN | DISABLE_MAX_PRIVILEGE)` + `acl.rs` 的 `SetEntriesInAclW(DENY_ACCESS)`；`linux-sandbox/src/landlock.rs` 用 Landlock。**不需要管理员权限**。

**为什么必须做：** 我们现在的 `READ_ONLY` 只是**进程内路径校验**。而 agent 有 `run_command` 工具——它可以跑 `echo x > C:\Windows\test.txt` **绕过所有校验**。

| | 现在 | 受限令牌后 |
|---|---|---|
| 走我们的工具写文件 | ✅ 拦得住 | ✅ 拦得住 |
| 用 `run_command` 直接写 | ❌ **拦不住** | ✅ OS 拒绝 |
| 调外部程序写 | ❌ **拦不住** | ✅ OS 拒绝 |

**实现形态（已实测）：** 沙箱是**独立 exe**，不是 N-API 插件——Node 用 `spawn` 调它。**语言用 Rust**（本机实测创建出受限令牌）。详见 [`sandbox-language-choice.md`](./sandbox-language-choice.md)。

**具体做法：** 见 [`sandbox-feasibility.md`](./sandbox-feasibility.md)。分层：

```text
S1  Windows 受限令牌套 run_command   ← 先做这个
S2  deny-write ACE（工作区外只读）
S3  违规事件上报
S4  Linux Landlock
S5  网络过滤（WFP / netns）
```

**放弃了什么（三样，都要诚实接受）：**

| 代价 | 说明 |
|---|---|
| **引入独立 exe** | 破的是"Node 零依赖"——沙箱是独立二进制，**不进 Node 依赖树**，Node 侧仍零依赖 |
| **构建复杂度** | 要编译，或预编译多平台二进制 |
| **unelevated 只能防写不能防读** | `read_scope: workspace` **不是安全边界**，只是工具层便利约束 |

**〔第三条最重要〕** 它意味着我们必须诚实修改文档：不能宣称"只读工作区"是隔离的——**agent 仍能读全盘**（用 `run_command` 跑 `type C:\Users\...\.ssh\id_rsa`）。

**什么时候改：** S1 做完后评估 S2-S5。**不需要一次做到 Codex 那样（约 1 万行）。**

---

## 5. 还没定的

### ① 桌面壳的具体实现方式

三个选项，需要进一步调研：

| 方案 | 说明 | 需要确认 |
|---|---|---|
| **Tauri v2** | 成熟，有插件生态，需 Rust | 玻璃渲染在 WebView2 上的实际表现 |
| **自建轻壳**（如 `webview` C++ 库 + Node 绑定） | 更小，但没有生态 | 维护成本、跨平台 |
| **不做壳**（浏览器 app 模式） | 零成本 | 用户接受度 |

**建议：先做浏览器验证，收集实际使用两周的数据，再决定要不要套壳。** 因为"要不要壳"取决于真实使用频率，不是技术偏好。

### ② 自动更新

| 方案 | 说明 |
|---|---|
| Tauri updater | 自带，需要签名 |
| 手动下载 | 最简单 |
| 不做 | 单机工具可以先手动 |

**建议：先不做自动更新。** 本地应用更新频率低，手动替换目录即可。

### ③ 模型供应商与分级

| 场景 | 建议模型档位 |
|---|---|
| Tier 1 注意力过滤 | 便宜小模型 |
| Tier 2 决策 | 主力模型 |
| 睡眠巩固抽取 | 主力模型（质量敏感） |

**具体供应商还没定** —— 取决于你的账号与网络。**建议用 OpenAI 兼容协议抽象，随时可换。**

### ④ 多语言（i18n）

目前全中文。DSH 有几份文档带 `.i18n.yaml`。**暂不做**，等有需求。

### ⑤ 界面与本地运行时的连接方式

| 方案 | 说明 |
|---|---|
| HTTP（已实现 `jlc serve`） | 简单，可被其他工具复用 |
| Electron/Tauri IPC | 更安全（不开放端口），但绑定壳 |

**建议：保留 HTTP，但在 Tauri 里绑到随机端口 + token。** 两条路径都留。

---

## 6. 四个项目的设计对比（取长补短）

**〔先纠正上一版的错误〕** 上一版只比了**语言和库**（TS vs Rust、zod vs 手写），那是在比"用什么写"，不是比"怎么写"。真正该比的是**架构做法**。

下面八个维度，每个都说明：**四个项目怎么做 → 谁的做法最好 → 我们取谁、怎么改**。

---

### 6.1 会话日志

| 项目 | 做法 |
|---|---|
| 全部四个 | **append-only JSONL/ndjson**，无一例外 |

**取：全部一致，无争议。** 已实现。

---

### 6.2 权限：正交旋钮 vs 分级阶梯 ★

| 项目 | 做法 |
|---|---|
| **DSH** | **两个正交 knob**：`sandbox/mode`（read-only / workspace-write / danger-full-access）× `approval/policy`（ask / never）；再用 `permission-presets` 把两者**捆绑成具名预设**给人选 |
| **codex / easyCode** | **`execpolicy` 策略语言**（Starlark）：`prefix_rule(pattern, decision, justification, match, not_match)`，decision = `allow / prompt / forbidden` |
| **Claude Code** | `permissions.deny` 规则 + hook 返回 `deny`，**在任何权限模式下都生效**（连 `bypassPermissions` 也绕不过） |

**〔我们原来怎么做的〕** 五级阶梯 `READ_ONLY → WRITE_ASK → WRITE_AUTO → FULL_FS_READ → FULL_FS_WRITE`。**问题：这是一维阶梯，把两件正交的事压成一条线。**

**取长补短：**

| 抄谁 | 什么 | 改成什么 |
|---|---|---|
| **DSH** | 两旋钮正交 | 拆成 `read_scope`（workspace / fs）× `approval`（auto / ask / never） |
| **DSH** | 预设捆绑 | 保留 `READ_ONLY / WRITE_ASK / WRITE_AUTO` 作为**预设名**，底下是两个旋钮 |
| **codex** | 策略即数据 | 禁区 #1（读未授权）用**规则表**表达，不用 if |
| **codex** | 三态决策 | `allow / prompt / forbidden`，不是布尔 |
| **codex** | `match` / `not_match` | 每条策略带**加载时校验的例子**（等于策略自带单元测试） |
| **Claude Code** | `deny` 不可绕过 | 禁区级别的 deny **优先级高于任何权限模式** |
| **DSH** | fail-closed | 审批结果 `unavailable` → **拒绝**，不是放行 |

**〔为什么这是改进〕** 一维阶梯无法表达"只读 + 免审批"这种组合——而这恰恰是最常见的场景（看架构不用问）。

---

### 6.3 文件修改：结构化补丁 ★★

| 项目 | 做法 |
|---|---|
| **codex / easyCode** | **`apply-patch`**：agent 提交补丁（unified diff 风格 + 上下文定位），由 `ExecutorFileSystem` 在**沙箱上下文**里校验后应用 |
| **Claude Code** | `Edit` / `Write` 工具，`PreToolUse` hook 可拦截 |
| **我们原来** | **完全没设计这一层**——假设 agent 直接写文件 |

**这是我们设计里最大的空洞。** 直接写文件的问题：

```text
❌ 无法审查（不知道它改了哪几行）
❌ 无法回滚（没有"改之前"）
❌ 无法并发（两个人改同一文件互相覆盖）
❌ 无法校验（写完才知道错）
```

**取长补短：**

| 抄谁 | 什么 |
|---|---|
| **codex** | **补丁是唯一的写入方式**：`apply_patch(path, hunks)`，不是 `write_file(path, content)` |
| **codex** | 补丁有自己的**解析器 + 定位算法**（`seek_sequence` 处理上下文漂移） |
| **codex** | 应用前在**受控文件系统**里校验 |
| **Claude Code** | 应用前后各一个 hook 点（`PreToolUse` / `PostToolUse`） |

**〔改成什么〕** 我们的工具集里应该是：

```text
read_file / grep / list      读
apply_patch                  写（唯一写入口）
run_command                  执行
```

**没有 `write_file`。** 所有修改都走补丁——可审查、可回滚、可并发。

---

### 6.4 生命周期钩子 ★

| 项目 | 做法 |
|---|---|
| **Claude Code** | **14+ 事件**（`SessionStart` / `UserPromptSubmit` / `PreToolUse` / `PostToolUse` / `Stop` / `SessionEnd` / `ConfigChange` / `FileChanged`…），**四种类型**：`command`（shell）/ `prompt`（一次模型判断）/ `agent`（子代理验证）/ `http`（外部服务） |
| **DSH** | `cordis` 插件体系（依赖注入 + 事件总线） |
| **我们原来** | 只有 7 条写死的检查 |

**取长补短：**

| 抄谁 | 什么 |
|---|---|
| **Claude Code** | **事件点 + 脚本钩子**的形式 |
| **Claude Code** | `Stop` hook 有**阻断次数上限**（8 次），防无限循环；带 `stop_hook_active` 标志位 |
| **Claude Code** | hook 失败可以**配置为阻断**（`onFailure: "block"`），默认不阻断 |
| **不抄** | `prompt` / `agent` 类型的 hook（要额外模型调用，我们暂不需要） |

**〔改成什么〕** 先只做 **4 个事件**，够用且不做重：

```text
pre_tool      执行工具前（可拦，禁区在这里）
post_tool     执行后（格式化、记录）
session_start 会话开始（注入指针）
turn_end      turn 结束（触发巩固检查）
```

**〔为什么只做 4 个〕** Claude Code 的 14 个事件是因为它要覆盖 IDE 集成、配置变更、文件监听、配额恢复等场景。我们是个新应用，**先把"能拦、能记、能注入"三件事做对**，其余等真需要再加。

---

### 6.5 上下文预算：百分比 vs 保留策略 ★★

| 项目 | 做法 |
|---|---|
| **easyCode** | `guardian-context`：每段内容带 **`Retention` 三态**——`Required`（绝不驱逐）/ `Historical`（老先驱逐）/ `Optional(BudgetPriority)`（按优先级）；`BudgetPriority` 是 `Ord` 枚举（ToolDescription / Commentary / Tool / Image） |
| **我们原来** | **百分比预算**：指针 ≤8%、摘要 ≤15%、近 N 条 ≤50%、被 @ 的 ≤20% |

**〔为什么百分比不够〕** 因为百分比只能回答"给多少"，不能回答"**不够时先砍谁**"。而且 8% 和 15% 是拍脑袋的数字，换个模型就该变。

**取长补短：**

```text
每段内容标注：Retention
  Required              —— 绝不驱逐（被 @ 的那条、系统约束、工具清单）
  Historical            —— 同优先级里老的先驱逐（对话历史）
  Optional(priority)    —— 按优先级驱逐（摘要、背景资料、记忆索引）
```

**〔改成什么〕** 保留百分比作为**初始分配**，但补上**驱逐顺序**：

```text
超出预算时按此顺序驱逐：
  1. Optional(low)   —— 记忆索引的次要条目
  2. Optional(mid)   —— 摘要
  3. Historical      —— 最老的对话
  4. 绝不驱逐 Required
```

**〔为什么这是关键改进〕** 它把"预算不够怎么办"从**隐式行为**变成**显式规则**。我们 §5.2 现在只说"先砍近 N 条保住被 @ 的"——那就是个粗糙版的 Retention，但只针对一个特例。

---

### 6.6 压缩后如何不丢关键信息 ★

| 项目 | 做法 |
|---|---|
| **Claude Code** | 压缩后触发 `SessionStart(compact)` hook，**允许把关键上下文重新注入**（脚本 stdout 直接进上下文） |
| **DSH** | 压缩记 `shadowedSeqs`，原文留在日志里，可回读 |
| **我们** | 有 `shadowedSeqs`（抄 DSH），但**没有"压缩后重新注入"机制** |

**取长补短：**

| 抄谁 | 什么 |
|---|---|
| **DSH** | `shadowedSeqs` 权威地址表（已有） |
| **Claude Code** | **压缩后重放 Required 段**——系统约束、当前任务、被 @ 的那条 |

**〔改成什么〕** 压缩完成后：

```text
1. 生成摘要（遮蔽 shadowedSeqs）
2. 立即重放所有 Required 的内容
3. 记录本次重放了哪些
```

**〔为什么这个组合最好〕** DSH 保证"原文可取回"，Claude Code 保证"不用取回也知道关键约束"。**两个机制解决的是不同问题，都要有。**

---

### 6.7 并发改同一项目：警告 vs 物理隔离 ★

| 项目 | 做法 |
|---|---|
| **DSH** | `writeScopes` 是**提示性路径前缀，不是锁**——重叠只产生警告 |
| **easyCode** | **`worktree`**：每个会话可分配独立 git worktree（`head_sha` / `source_root` / `keep_count=15` 自动清理） |
| **我们** | 只有 `writeScopes` 警告（抄 DSH） |

**取长补短：**

| 场景 | 用什么 |
|---|---|
| 两个 agent 改**不同文件** | `writeScopes` 警告即可（DSH） |
| 两个 agent 改**同一文件** | 光警告不够——需要 **worktree 隔离**（easyCode） |

**〔改成什么〕** 任务认领时可选隔离模式：

```text
isolation: none        —— 直接在原 worktree 改（默认，快）
isolation: worktree    —— 分配独立 git worktree，完成后 merge 回主干
```

**〔为什么这是改进〕** 我们 §9.8.4 说"冲突靠 CAS + 说话协商"。但**协商解决不了文件级冲突**——两个 agent 都改了同一行，只能靠 git 合并或物理隔离。**easyCode 的 worktree 是这个问题唯一的工程解。**

---

### 6.8 存储：按域分介质

| 项目 | 做法 |
|---|---|
| **DSH** | `json` / `sqlite` **双后端**，按域各自选，不是全局决定 |
| **codex / easyCode** | `state` crate：`sqlx` + **分域迁移**（`migrations/` / `logs_migrations/` / `memory_migrations/` / `goals_migrations/`） |
| **我们** | 已抄（按域选介质，先文件） |

**取：无改动。**

---

### 6.9 汇总：八个维度各抄谁

| 维度 | 抄谁 | 为什么是它 |
|---|---|---|
| 会话日志 | 全部一致 | 无争议 |
| **权限模型** | **DSH（正交旋钮）+ codex（策略语言）** | 正交解决表达力，策略语言解决可配置 |
| **文件修改** | **codex `apply-patch`** | 唯一能做到"可审查 + 可回滚 + 可并发"的方式 |
| **生命周期钩子** | **Claude Code** | 事件 + 脚本是最小可用的确定性控制 |
| **上下文预算** | **easyCode `Retention`** | 百分比答不了"先砍谁" |
| **压缩后重注** | **DSH + Claude Code 组合** | 一个保证可回读，一个保证不丢约束 |
| **并发改同一文件** | **easyCode `worktree`** | 协商解决不了文件级冲突 |
| 存储 | DSH + codex 一致 | 按域分介质 |

**〔关键发现〕** 我们原来抄得最多的是 DSH，但**真正缺的是 codex 和 easyCode 的那三块**。

三个最该补的，按重要性：

```text
1. apply-patch          我们完全没有，而它是最基础的写入方式
2. Retention 驱逐策略    我们只有粗糙的百分比
3. worktree 隔离         我们只有警告，解决不了真冲突
```

---

### 6.10 不抄的

| 项目 | 不抄什么 | 为什么 |
|---|---|---|
| DSH | `cordis` 插件框架 | 依赖注入体系，对只有一个产品的我们太重 |
| DSH | `boot` 子系统（38KB 文档） | 覆盖多宿主启动编排，我们只有一个宿主 |
| codex/easyCode | `codex-mode` / `ptc-runtime`（JS 运行时沙箱） | 需要内嵌 JS 引擎，成本极高 |
| codex/easyCode | 平台级沙箱（landlock / Seatbelt / Windows ACL） | **可做，见 D21 与 [`sandbox-feasibility.md`](./sandbox-feasibility.md)** |
| Claude Code | `prompt` / `agent` 类型 hook | 要额外模型调用，收益待验证 |
| Claude Code | 14+ 事件全量 | 新应用先做 4 个 |

**〔关于平台级沙箱：上一版结论有误，已纠正〕**

上一版写"**我们现在做不到 OS 级隔离**，因为要平台原生代码"——**这句话不准确**。

正确结论：**能做**，而且 Windows 上比想象中容易。详见 [`sandbox-feasibility.md`](./sandbox-feasibility.md)。

| 平台 | 机制 | 需要管理员 | 规模 |
|---|---|---|---|
| **Windows** | `CreateRestrictedToken` + ACL deny ACE | **不需要** | 约 400~800 行 |
| **Linux** | Landlock（无需 root）或 bubblewrap | 不需要 | 约 200 行绑定 |
| **macOS** | Seatbelt（私有 API） | 需 entitlement | 约 700 行 |

**〔最重要的两个发现〕**

1. **Windows 受限令牌不需要管理员权限**——`WRITE_RESTRICTED | LUA_TOKEN | DISABLE_MAX_PRIVILEGE` 三个 flag 就够了。
2. **但 unelevated 只能防写不能防读**——所以 `read_scope: workspace` **不是安全边界**，只是工具层的便利约束。这一点必须在文档里诚实写明。

**〔当前真正的缺口〕** 不是"没有沙箱"，而是 **`run_command` 完全不受限**——agent 可以直接跑 `echo x > C:\Windows\test.txt`，绕过我们所有的路径校验。

**所以第一件事是给 `run_command` 套受限令牌（S1），不是做完整沙箱。**

---

## 附录：决策记录格式

以后每条新决策按这个格式追加：

```text
### D{n} 标题：选择

**证据：** 从哪来的（实测/参考项目/文档）

**为什么：** 关键理由（不超过 3 条）

**放弃了什么：** 明确写代价

**什么时候改：** 触发条件
```
