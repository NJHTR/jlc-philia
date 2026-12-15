# 源码级复刻：子系统盘点与路线图（第 1 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 1 轮
**产出**：子系统并集清单、覆盖状态、分轮计划
**性质**：路线图（不含实现）

---

## 一、三个参考源的实测规模

| 项目 | 路径 | Rust | TypeScript | 子系统数 |
|---|---|---|---|---|
| **codex** | `D:\refs\codex\codex-rs` | **6,220 文件 / 2,326,759 行** | 832 / 10,629 | 132 |
| **dsh** | `D:\refs\dsh\packages` | — | **7,474 文件 / 1,498,618 行** | 56 |
| **easyCode** | `C:\Users\NJHTR\IdeaProjects\easyCode\easycode-rs` | **5,352 文件 / 1,952,463 行** | 772 / 9,849 | 119 |

**归一化后子系统总数：185**（去掉厂商前缀与 `-rs` 后缀）。

---

## 二、★ 关键发现：easyCode 是 codex 的演进版，不是分支

### 2.1 证据：`execpolicy` 三方对照（小样验证）

| 项目 | 文件数 | 行数 | 文件清单 |
|---|---|---|---|
| **codex** | 8 | 1,058 | `amend.rs` `error.rs` `execpolicycheck.rs` `lib.rs` `main.rs` `parser.rs` `sandbox_migration.rs` `sandbox_migration_tests.rs` |
| **easyCode** | **12** | **1,804** | 上述全部 **+ `decision.rs` `executable_name.rs` `policy.rs` `rule.rs`** |
| **dsh** | — | — | 无同名子系统（用 `guard` / `extensions` 承担相关职责） |

**easyCode 是 codex 的超集**：同样的 crate 名，但内部拆得更细（`decision` / `policy` / `rule` / `executable_name` 独立成文件）。

### 2.2 ★★★★★ 这条发现改变了复刻策略

```text
❌ 原计划：三家并列对照，取共同点
✅ 修正后：easyCode 优先（它是演进版），codex 作对照看演进差异，
           dsh 提供不同视角（它是 TS/Node 体系，不是 Rust 衍生）
```

**理由**：如果 easyCode 是 codex 的超集，那么「照 codex 复刻」会漏掉 easyCode 新增的部分——而那些新增部分恰恰是最新的设计判断。

### 2.3 ★★★★★ 证据：三条可核验的源码引用

上面「easyCode 是超集」的判断，证据在这三处：

| 事实 | 引用 |
|---|---|
| codex 的 `execpolicy` 没有独立的 `decision` 模块 | `codex:codex-rs/execpolicy/src/lib.rs:1` |
| easyCode 把 `Decision` 独立成文件 | `easyCode:easycode-rs/execpolicy/src/decision.rs:9` |
| easyCode 的决策解析入口 | `easyCode:easycode-rs/execpolicy/src/decision.rs:19` |

〔★★★ 关于「我方已有的对照点〕上下文预算的驱逐优先级，我方只抄了 `BudgetPriority`，
来源在 codex 的 `guardian-context`：`codex:codex-rs/guardian-context/src/enforcement.rs:1`
（该文件首行注释即说明预算驱逐规则）。我方对应实现：`self:local/src/assemble.ts:37`。

**所以阶段一的分轮顺序应该是：**

```text
第一优先：easyCode 独有的、codex 没有的（新增设计）
第二优先：三家共有的核心（必需底座）
第三优先：codex 独有的（easyCode 删掉的，要判断为什么删）
第四优先：dsh 独有的（不同体系，选读）
```

---

## 三、子系统分布

| 分类 | 数量 | 说明 |
|---|---|---|
| **三方都有** | **5** | `api` / `client` / `core` / `feedback` / `mcp` |
| **两家有** | **112** | 主要是 codex ∩ easyCode（CE），少数 dsh ∩ easyCode |
| **一家有** | **68** | dsh 独有 43、codex 独有若干 |

### 3.1 「三方都有」只有 5 个 —— 这本身是信息

```text
api      三家都有 → 说明「对外 API 面」是共识必需
client   三家都有 → 客户端宿主层
core     三家都有 → 内核
feedback 三家都有 → 反馈通道
mcp      三家都有 → MCP 协议支持
```

**我方这 5 个全部缺失**（`api` 只有 44 个 `export *` 不算正式 API 面；`client` 无；`core` 散在 77 个模块里无边界；`feedback` 无；`mcp` 无）。

---

## 四、我方覆盖状态（诚实）

| 状态 | 子系统数 | 说明 |
|---|---|---|
| **有对应实现** | **9** | `apply-patch→patch` / `compaction` / `context→assemble` / `tools` / `tools-fs` / `tools-write` / `tools-taskboard` / `sandbox*` / `model→model-provider` |
| **缺失** | **176** | |

**覆盖率约 5%。** 这个数字必须写在最前面，因为它决定了工作量级。

---

## 五、分轮计划（阶段一）

按「依赖顺序 + 价值密度」排。每轮产出一份 `docs/replication/<子系统>.md`。

### 第一批：底座（必读，三家共有或必需）

| 轮 | 子系统 | 参考源 | 为什么先做 |
|---|---|---|---|
| **2** | `core` | 三家 | 内核边界在哪，是所有后续的前提 |
| **3** | `api` | 三家 | 对外契约；我方 `index.ts` 44 个 `export *` 不是契约 |
| **4** | `mcp` | 三家 | 三家都支持，我方完全没有 |

### 第二批：easyCode 独有（最新设计）

| 轮 | 子系统 | 为什么 |
|---|---|---|
| **5** | `execpolicy`（含 `decision`/`policy`/`rule`/`executable_name`） | easyCode 比 codex 多 4 文件；策略语言是权限核心 |
| **6** | `guardian-context` | 上下文预算与驱逐；我方 `assemble.ts` 只抄了 `BudgetPriority`，没抄全套 |
| **7** | `worktree` | 文档 §9.8.4 明确说「协商解决不了文件级冲突」，worktree 是唯一工程解 |
| **8** | `context-fragments` | codex/easyCode 都有，我方无 |

### 第三批：协作与运行时

| 轮 | 子系统 | 为什么 |
|---|---|---|
| **9** | `agent-loops`（`turn`/`runtime`/`tool-loop`/`decide` 对齐） | 我方有实现，但未逐函数对齐 |
| **10** | `team`（`agent-roles`/`agent-graph-store`/`message-board`） | 我方 `taskboard`+`peer-bus` 是简化版 |
| **11** | `session`（`thread-store`/`session`/`session-query`） | 我方 `conversation`+`message` 是简化版 |
| **12** | `memories`（三家都有） | 我方有 6 个模块，未对齐 |

### 第四批：插件与扩展

| 轮 | 子系统 | 为什么 |
|---|---|---|
| **13** | `plugin` / `core-plugins` / `plugin-host` | codex 50,127 行；我方只有 `ToolDefinition` 雏形 |
| **14** | `hooks` | codex 17,408 行；我方 `pre-execute` 是简化版 |
| **15** | `skills` | codex 2,465 行 |

### 第五批：沙箱深挖（我方最强，但要对照补齐）

| 轮 | 子系统 | 为什么 |
|---|---|---|
| **16** | `windows-sandbox-rs` 逐函数对照 | 我方 42 文件，要与 codex/easyCode 的版本对齐 |
| **17** | `sandboxing` / `linux-sandbox` / `bwrap` | 我方只有 Windows，缺 Linux |
| **18** | `network-proxy` / `tcp-tunnel` | 我方只有 WFP，缺代理层 |

### 后续（按需）

`code-mode` / `computer-use` / `browser-use` / `lsp` / `ssh` / `subagent` / `schedule` / `todo` / `plan` / `goal` ...

---

## 六、方法论：怎么保证「函数级」而不是「名字级」

**本文档只是路线图，不是对齐结果。** 名字对照不可靠（比如 `core` 在三家含义不同）。

每轮的具体做法必须固定为：

```text
① 读该子系统的全部源文件（不抽样）
② 拉出全部 pub fn / struct / trait 的签名清单（用脚本，不手抄）
③ 与我方模块的同名/同责函数逐条对照
④ 差距表四列：参考函数签名 | 参考文件:行号 | 我方对应 | 判定（缺/异/同）
⑤ 判定「异」的，必须指出「哪一行逻辑不同」，不能只说「实现不同」
⑥ 写进 docs/replication/<子系统>.md
⑦ 核验脚本检查：每个设计点是否有 `文件:行号`
```

**第 ② 步要用脚本**，因为手抄会漏——这正是之前 83 个破坏验证脚本踩过的坑（锚点漏行）。

---

## 七、诚实标注

| 判断 | 依据 | 强度 |
|---|---|---|
| 三家规模 | ✅ **实测文件数+行数** | 硬 |
| 子系统 185 个 | ✅ **实测目录清单归一化** | 硬 |
| easyCode 是 codex 超集 | ⚠️ **只验证了 `execpolicy` 一个子系统** | 中 |
| 我方覆盖 9 个 / 5% | ⚠️ **关键词匹配，非逐函数核对** | 低 |
| 分轮顺序 | ⚠️ **我的判断** | 中 |
| 「三家都有=共识必需」 | ⚠️ **推理** | 低 |

**三条必须说清楚：**

1. **「easyCode 是 codex 超集」我只验证了一个子系统。** 要在第 5 轮（execpolicy）和第 16 轮（沙箱）再验证两次，才能确认。若确认，复刻策略改为「easyCode 优先」。**若否证，策略要改回来。**
2. **覆盖率 5% 是关键词粗匹配的结果**，不是真实覆盖率。真实数字要逐子系统核对后才能得出。
3. **185 个子系统里有大量基础设施**（`ansi-escape` / `async-utils` / `arg0` / `build-info` / `statsig` / `otel`），**不是每个都值得复刻**。第 2 轮做 `core` 时应该先划「值得复刻的边界」。
