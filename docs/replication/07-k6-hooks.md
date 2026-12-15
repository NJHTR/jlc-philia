# 07 · K6 钩子与技能：10 种 hook 事件，我方只有 2 种（第 8 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 8 轮
**子系统**：K6 钩子与技能（codex hooks 41 文件 / 18,683 行 + skills 17 文件 / 2,830 行 + hook_runtime 1,493 行）
**性质**：逐函数对齐
**本轮核心结论**：**codex 有 10 种 hook 事件，我方只有 2 种（且 1 种是巧合）。**

---

## 一、本轮要回答的五个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `hook_runtime` 的 hook 有几种？触发点在哪？ | 见 §2。**10 种事件** |
| 2 | hook 能返回什么（allow/deny/cancel/ask）？ | 见 §3。**不是四态，是 `should_block` + `block_reason` + `additional_contexts`** |
| 3 | 我方 `pre-execute.ts` 与它的差距？ | 见 §5 |
| 4 | `skills` 17 文件 2,830 行是什么机制？ | 见 §4 |
| 5 | （补 I16）`apply_patch` 的 `seek_sequence` 我方有吗？ | 见 §6 |

---

## 二、★ 10 种 hook 事件（实测，从文件名与 import）

参考：`codex:codex-rs/hooks/src/registry.rs:1`（import 列表列出全部 Request/Outcome）

| # | 事件 | 文件 | 行数 |
|---|---|---|---|
| 1 | **`PreToolUse`** | `hooks/src/events/pre_tool_use.rs` | **873** |
| 2 | **`PostToolUse`** | `hooks/src/events/post_tool_use.rs` | **671** |
| 3 | **`SessionStart`** | `hooks/src/events/session_start.rs` | **617** |
| 4 | **`SessionEnd`** | `hooks/src/events/session_end.rs` | 未在 top22 里（较小） |
| 5 | **`Stop`** | `hooks/src/events/stop.rs` | **738** |
| 6 | **`PreCompact` / `PostCompact`** | `hooks/src/events/compact.rs` | **566** |
| 7 | **`UserPromptSubmit`** | `hooks/src/events/user_prompt_submit.rs` | **506** |
| 8 | **`PermissionRequest`** | `hooks/src/events/permission_request.rs` | **387** |
| 9 | **`ModelRequest`** | `hooks/src/events/model_request.rs` | **336** |
| 10 | **`Interrupt`** | `hooks/src/events/interrupt.rs` | **192** |

**〔★★★★★ 这是 Claude Code 的 hook 模型〕**

参考：`codex:codex-rs/hooks/src/registry.rs:1`

```rust
use crate::engine::ClaudeHooksEngine;
```

**codex 直接复用了 Claude Code 的 hook 引擎语义。** 这些事件名（`PreToolUse` / `PostToolUse` / `SessionStart` / `Stop` / `UserPromptSubmit` / `PreCompact` / `PermissionRequest`）**与 Claude Code 的 hook 名称一一对应**。

---

## 三、★ hook 的返回语义：不是四态，是三个字段

参考：`codex:codex-rs/hooks/src/events/pre_tool_use.rs:43`

```rust
pub struct PreToolUseOutcome {
    pub hook_events: Vec<HookCompletedEvent>,
    pub should_block: bool,
    pub block_reason: Option<String>,
    pub additional_contexts: Vec<crate::HookContext>,
}
```

**三个关键字段：**

| 字段 | 作用 | 我方对应 |
|---|---|---|
| **`should_block`** | 是否阻止 | ❌ 我方是 `GateResult`（allow/deny/cancel/ask 四态） |
| **`block_reason`** | 阻止原因（文本，给模型看） | ⚠️ 有 `denialReason`，但语义不同 |
| **`additional_contexts`** | ★ **追加上下文** | ❌ **完全没有** |

**〔★★★★★ `additional_contexts` 是最大差异〕**

**hook 不只是「拦不拦」，还能「补充信息给模型」** —— 这让 hook 从「门禁」变成「信息注入点」。

例：`PreToolUse` hook 可以说「这个命令会改 3 个文件，注意」—— 不需要阻止，只需告知。

**我方 `pre-execute.ts` 只有门禁语义，没有注入语义。**

### 3.1 hook 的输入：`PreToolUseRequest`（13 个字段）

参考：`codex:codex-rs/hooks/src/events/pre_tool_use.rs:25`

```rust
pub struct PreToolUseRequest {
    pub session_id: ThreadId,
    pub turn_id: String,
    pub subagent: Option<common::SubagentHookContext>,   // ★ 子 Agent 上下文
    pub cwd: AbsolutePathBuf,
    pub tool_cwd: Option<PathUri>,
    pub transcript_path: Option<PathBuf>,                // ★ 完整对话记录路径
    pub model: String,
    pub permission_mode: String,                          // ★ 权限模式
    pub tool_name: String,
    pub matcher_aliases: Vec<String>,                     // ★ 匹配别名
    pub tool_use_id: String,
    pub tool_input: Value,                                // ★ 工具输入（完整 JSON）
}
```

**五个我方没有的字段：**

| 字段 | 为什么重要 |
|---|---|
| `subagent` | hook 能区分「主 Agent 调用」与「子 Agent 调用」 |
| `transcript_path` | **hook 能读全部历史**，不只看当前调用 |
| `permission_mode` | hook 知道当前权限档位，可据此调整 |
| `matcher_aliases` | hook 的匹配可以按别名 |
| `tool_use_id` | 与 `PostToolUse` 配对（同一次调用的前后） |

### 3.2 两种执行引擎

参考：`codex:codex-rs/hooks/src/registry.rs:9`（`CommandHookRuntime`）
参考：`codex:codex-rs/hooks/src/registry.rs:25`（`HookMcpExecutor`）

| 引擎 | 机制 |
|---|---|
| **`CommandHookRuntime`** | 跑一个外部命令，stdin 传 payload，stdout 读 response |
| **`HookMcpExecutor`** | 通过 MCP 调用 |

**判定：缺**。我方没有外部命令 hook。

---

## 四、`skills` 17 文件 / 2,830 行

| 文件 | 行数 | 职责 |
|---|---|---|
| `selection.rs` / `selection_tests.rs` | 205 / 433 | 技能选择 |
| `mentions.rs` / `mentions_tests.rs` | 233 / 106 | `@技能名` 提及解析 |
| `parser.rs` / `parser_tests.rs` | 226 / 120 | 技能文件解析 |
| `invocation.rs` / `invocation_tests.rs` | 161 / 217 | 技能调用 |
| `interface.rs` / `interface_tests.rs` | 202 / 166 | 对外接口 |
| `metadata.rs` | 165 | 元数据 |
| `loading.rs` / `loading_tests.rs` | 121 / 80 | 加载 |
| `model.rs` / `model_tests.rs` | 114 / 37 | 模型表示 |
| `name_counts.rs` | 26 | 名字计数 |

**关键机制**：`mentions.rs` —— 用户可以用 `@技能名` 显式调用技能。

**我方对照**：无 skills 概念。我方 `dict.ts` 是字典（标识符），不是技能。

**判定：缺**。

---

## 五、我方现状量化

### 5.1 事件覆盖：10 种只有 2 种

| 事件 | 我方 |
|---|---|
| `PreToolUse` | ✅（`pre-execute.ts` 321 行） |
| `PostToolUse` | ❌ |
| `SessionStart` / `SessionEnd` | ❌ |
| `Stop` | ✅（巧合，`exit_code` 相关） |
| `PreCompact` / `PostCompact` | ❌ |
| `UserPromptSubmit` | ❌ |
| `PermissionRequest` | ⚠️ 有 `approval.ts` 但语义不同 |
| `ModelRequest` | ❌ |
| `Interrupt` | ⚠️ 有 `interrupt-self.ts` 但语义不同 |

### 5.2 返回语义：8 项全缺

| 语义 | 我方 |
|---|---|
| `should_block` | ❌（我方是四态 `GateResult`） |
| `block_reason` | ⚠️ 有 `denialReason` |
| **`additional_contexts`** | ❌ **完全没有** |
| `HookResponse` / `HookPayload` | ❌ |
| `ConfiguredHandler` | ❌ |
| `CommandHookRuntime` | ❌ |
| `HookMcpExecutor` | ❌ |

### 5.3 规模对照

| | 行数 |
|---|---|
| codex hooks crate | 18,683 |
| codex hook_runtime | 1,493 |
| codex hook_environment_executor | 312 |
| codex skills | 2,830 |
| **合计** | **约 23,318** |
| **我方**（pre-execute + approval + mode-gate + permission-check + violation） | **约 1,908** |

**差约 12 倍。**

---

## 六、补 I16：`apply_patch` 的 `seek_sequence`

参考：`codex:codex-rs/apply-patch/src/seek_sequence.rs:1`

**读到了。** 这是 `apply-patch` 独立 crate 里的定位算法（第 1 轮测到该 crate 有 `lib.rs` 1582 行 + `parser.rs` 623 行 + `seek_sequence.rs` 152 行）。

**我方对照**：`patch.ts` 294 行。

**判定：需逐函数对照，但本轮只确认存在。** 留给 K1 的第二轮（阶段二）。

**〔I16 部分答复〕**：`seek_sequence.rs` 确实存在且独立成文件（152 行），说明**定位算法是一个独立关注点**。我方 `patch.ts` 是否把它独立出来，需读实现。

---

## 七、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A23** | **hook 事件的 10 种分类**（至少做 5 种：PreToolUse / PostToolUse / SessionStart / UserPromptSubmit / PreCompact） | `codex:codex-rs/hooks/src/registry.rs:1` | 5 + 6 | 触发点是形状约束的落点 |
| **A24** | ★ **`additional_contexts`：hook 可追加上下文** | `codex:codex-rs/hooks/src/events/pre_tool_use.rs:43` | 5（不改判，只补充） | 把 hook 从「门禁」变成「信息注入」，**且不违反判据 5** |
| **A25** | **`PreToolUseRequest` 13 字段**（尤其 `transcript_path` / `permission_mode` / `subagent`） | `codex:codex-rs/hooks/src/events/pre_tool_use.rs:25` | 6 | hook 需要完整上下文才能判断 |
| **A26** | **`tool_use_id` 配对** | `codex:codex-rs/hooks/src/events/pre_tool_use.rs:38` | 6 | 前后 hook 必须能配对 |
| **A27** | **skills 的 `@技能名` 提及机制** | `codex:codex-rs/skills/src/mentions.rs:1` | 9（能力可组合） | 显式调用能力 |

---

## 八、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| `CommandHookRuntime`（外部命令 hook） | 安全性：让外部命令在 hook 点执行，需要沙箱；**INCONCLUSIVE（I19）** |
| `HookMcpExecutor` | MCP 属外围簇 |
| `events/model_request.rs`（336 行） | 模型请求 hook 与 guardian 重叠，guardian 已 INCONCLUSIVE（I5） |
| 完整 10 种事件 | 分批做；先做 5 种最关键的 |
| `engine/discovery.rs`（2,146 行） | 配置发现逻辑，依赖 K2 配置簇（最后做） |

---

## 九、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I19** | 是否采纳外部命令 hook（`CommandHookRuntime`） | 需要在 hook 点起进程，安全边界要重新评估 | 评估：hook 命令是否应与工具同沙箱；是否需要审批 | 标 INCONCLUSIVE，阶段二不做 |
| **I20** | `apply_patch` 的 `seek_sequence`（152 行）与我方 `patch.ts` 的具体差异 | 只确认文件存在，未逐行读 | 读两个实现的定位主循环 | 留给 K1 阶段二 |
| **I21** | `skills` 的完整调用链 | 只读了文件清单 | 读 `invocation.rs` + `selection.rs` | 阶段二做 A27 时补 |

---

## 十、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 加 `hook.ts`：5 种事件的 Request/Outcome 类型 | 破坏「Outcome 无 additionalContexts」→ 测试断言上下文丢失 |
| **2** | 加 `additionalContexts` 注入路径：hook 产出 → 装配层注入 | 破坏「注入被丢弃」→ 测试断言模型看到追加内容 |
| **3** | 加 `tool_use_id` 配对：pre 与 post 用同一 id | 破坏「id 不一致」→ 测试断言配对失败 |
| **4** | 加 `SessionStart` / `UserPromptSubmit` / `PreCompact` 触发点 | 破坏「触发点不调用」→ 测试断言 hook 未执行 |
| **5** | 加 `@技能名` 解析 | 破坏「不解析 @」→ 测试断言技能未选中 |

**不含**：外部命令 hook（I19）、MCP hook、`model_request` hook。

---

## 十一、下一轮（第 9 轮）预告

按依赖倒序，第 9 轮做 **K8 记忆**（270 行，最小）。

**但要注意**：第 2 轮测出 codex 的 K8 只有 270 行（`agents_md_manager` + `memory_usage`），**我方有约 2,900 行（6 个模块）**。

**所以 K8 是「对照补齐」而非「复刻」** —— 主要看：
- `agents_md_manager` 是什么（AGENTS.md 的加载与管理）
- `memory_usage` 是什么（用量统计）
- 我方 6 个 memory 模块是否覆盖了 codex 没有的东西

**同时补 I19/I20/I21 中能补的**。

---

## 十二、本轮核验

`node .loop/fusion/verify-replication.cjs 07` 必须全绿。
