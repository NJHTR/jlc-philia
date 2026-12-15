# 04 · K3 Agent 循环：我方缺失整个「Agent 生命周期」层（第 5 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 5 轮
**子系统**：K3 Agent 循环（codex 29,664 行 / 87 文件）
**性质**：逐函数对齐
**本轮核心结论**：**codex 的「Agent 循环」不是我方理解的「一次 turn」，而是「Agent 的生命周期管理」。**

---

## 一、本轮要回答的四个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `agent` 目录 16 个 rs 各是什么职责？我方有对应吗？ | 见 §3。**实际 61 文件 / 18,371 行**，我方缺整层 |
| 2 | codex 的 turn 与我方 `turn.ts` 的动作闭集是否一致？ | 见 §4.2。**不在同一层** |
| 3 | `agent_communication` 与 `agent_message_board` 是什么？ | 见 §4.4。前者是通信上下文，后者是 easyCode 新增的消息板 |
| 4 | `tasks` 模块与我方 `taskboard` 的差异？ | 见 §4.5。**`tasks` 在 codex core 不存在** |

---

## 二、K3 的真实规模（实测，修正第 2 轮数据）

| 部分 | 实测 |
|---|---|
| **`agent/` 目录** | **61 文件 / 18,371 行**（第 2 轮说 87 文件是模块数误算） |
| 11 个单文件模块 | 5,800 行 |
| **合计** | **24,171 行**（第 2 轮报 29,664 行，含测试文件差异） |

### 2.1 ★ `agent/` 目录的分层结构

```text
agent/
├─ mod.rs                    21 行      入口
├─ api.rs                   262 行      API
├─ role.rs                  397 行      ★ 角色
├─ status.rs                 32 行      ★ 状态机（纯函数）
├─ registry.rs               413 行      注册表
├─ types.rs                 109 行      类型
├─ history.rs               585 行      历史
├─ turn_metrics.rs           96 行      指标
├─ child_config.rs          428 行      子配置
├─ agent_resolver.rs         31 行      解析
├─ helper_daybreak.rs        98 行
├─ helper_daybreak/goal.rs   98 行
├─ helper_daybreak/turn.rs  187 行
├─ control.rs               807 行      ★ 控制主体
├─ control/                          （28 个文件）
│   ├─ spawn.rs             1294 行    ★ 最大
│   ├─ runtime.rs            579 行
│   ├─ residency.rs          360 行
│   ├─ user_authorization.rs 286 行
│   ├─ guardian_root_evidence.rs 188 行
│   ├─ completion.rs         154 行
│   ├─ sender_context.rs     152 行
│   ├─ resume.rs             129 行
│   ├─ mailbox.rs            127 行
│   ├─ root_handoff.rs       119 行
│   ├─ execution.rs           92 行
│   ├─ legacy.rs             128 行
│   ├─ watch.rs               66 行
│   ├─ spawn_guard.rs        126 行
│   ├─ spawn_telemetry.rs     66 行
│   ├─ interrupt.rs           54 行
│   ├─ inspection.rs          33 行
│   ├─ delivery.rs            48 行
│   ├─ budget.rs              41 行
│   ├─ service_tier.rs        22 行
│   ├─ target.rs              62 行
│   └─ runtime_context.rs    140 行
├─ host/                             （12 个文件）
│   ├─ invocation.rs        292 行
│   ├─ spawn.rs             194 行
│   ├─ types.rs              99 行
│   ├─ service_tier.rs        79 行
│   ├─ ownership.rs           68 行
│   ├─ usage.rs               47 行
│   ├─ mcp_metadata.rs        43 行
│   ├─ admission.rs           33 行
│   ├─ session_reader.rs      33 行
│   ├─ mod.rs                 41 行
│   ├─ completion.rs          20 行
│   └─ guardian.rs            21 行
└─ 测试文件（control_tests.rs 6100 行 / registry_tests 601 / role_tests 827 ...）
```

**〔★★★★★ 关键观察〕`control/` 有 28 个文件，`host/` 有 12 个。**
**这不是「一次 turn 的执行」，这是「Agent 的全生命周期管理」：spawn / resume / interrupt / watch / mailbox / residency / handoff / telemetry。**

---

## 三、`control.rs` 的真实职责（不是我方理解的 turn）

参考：`codex:codex-rs/core/src/agent/control.rs:1`

它的 import 列表暴露了职责：

```rust
use crate::agent::role::DEFAULT_ROLE_NAME;          // 角色
use crate::agent::role::resolve_role_config;        // 角色解析
use crate::agent::status::is_final;                 // 状态判定
use crate::agent::types::AgentMetadata;             // Agent 元数据
use crate::agent::types::LiveAgent;                 // 活着的 Agent
use crate::agent_communication::AgentCommunicationContext;  // Agent 间通信
use crate::agent_communication::MessageDelivery;    // 消息投递
use crate::context::SubagentNotification;           // 子 Agent 通知
use crate::session_prefix::format_inter_agent_completion_message;  // 跨 Agent 完成消息
use crate::thread_manager::ResumeThreadWithHistoryOptions;  // 恢复线程
use crate::turn_timing::now_unix_timestamp_ms;      // 时间
use codex_protocol::AgentPath;                      // Agent 路径
```

**这层管的是：**

```text
Agent 有角色、有状态、有活/死
Agent 之间能通信、能投递消息、能通知完成
Agent 能 spawn / resume / interrupt / watch
Agent 有驻留（residency）概念
Agent 有面包屑路径（AgentPath）—— 说明 Agent 可以嵌套
```

**我方完全没有这一层。**

---

## 四、逐函数对齐

### 4.1 `status.rs`（32 行）—— ★ 最值得抄的一个文件

参考：`codex:codex-rs/core/src/agent/status.rs:6`

```rust
pub(crate) fn agent_status_from_event(msg: &EventMsg) -> Option<AgentStatus> {
    match msg {
        EventMsg::TurnStarted(_) => Some(AgentStatus::Running),
        EventMsg::TurnComplete(ev) => Some(match &ev.error {
            Some(error) => AgentStatus::Errored(error.message.clone()),
            None => AgentStatus::Completed(ev.last_agent_message.clone()),
        }),
        EventMsg::TurnAborted(ev) => match ev.reason {
            TurnAbortReason::Interrupted | TurnAbortReason::BudgetLimited
                => Some(AgentStatus::Interrupted),
            _ => Some(AgentStatus::Errored(format!("{:?}", ev.reason))),
        },
        EventMsg::Error(ev) => Some(AgentStatus::Errored(ev.message.clone())),
        EventMsg::ShutdownComplete => Some(AgentStatus::Shutdown),
        _ => None,
    }
}
```

参考：`codex:codex-rs/core/src/agent/status.rs:24`（`is_final`）

```rust
pub(crate) fn is_final(status: &AgentStatus) -> bool {
    !matches!(status, AgentStatus::PendingInit | AgentStatus::Running | AgentStatus::Interrupted)
}
```

**★★★ 这是「状态从事件派生」的教科书实现**：
- 纯函数，32 行
- `None` 表示「这个事件不影响状态」——**显式区分「不相关」与「相关但无变化」**
- 5 个状态：`PendingInit` / `Running` / `Interrupted` / `Completed` / `Errored` / `Shutdown`
- `Interrupted` 算「非终态」（可恢复）

**与我方对照**：我方 `turn.ts` 有 `TurnState`（`QUEUED` / `RUNNING` / `DONE` / `FAILED` / `SKIPPED` / `CANCELLED`）——
**是 turn 的状态，不是 Agent 的状态。**

**判定：缺 AgentStatus**。但 `turn.ts` 的 `TRANSITIONS` 表 + `canTransition` 是同一思路，可复用。

### 4.2 `turn` 与我方 `turn.ts` 不在同一层

**我方 `turn.ts`（633 行）**：一次 turn 的动作闭集 + 状态机 + 提交顺序。

**codex 的 turn**：在 `codex_thread` / `tasks` / `thread_manager` 里，不在 `agent/` 目录。

**§2 的问题「codex 的 turn 与我方动作闭集是否一致」因此不成立** —— codex 的动作不是闭集，而是 **`EventMsg` 枚举**（事件驱动），我方是**动作闭集**（决策驱动）。

**这是一个架构级差异：**

| | 我方 | codex |
|---|---|---|
| 基本单位 | **动作**（speak/defer/settle/claim/...） | **事件**（TurnStarted/TurnComplete/TurnAborted/Error/ShutdownComplete） |
| 谁产生 | 模型决策 | 运行时 |
| 状态如何变 | 动作驱动状态机 | 事件派生状态 |

**〔★★★★ 这不是「谁对谁错」，是两种范式〕**
我方动作闭集适合「Agent 主动决策」；codex 事件驱动适合「外部观察 Agent 状态」。

**可以并存**：动作产生事件，事件派生状态。

**判定：异**。采纳方式见 §6（A10）。

### 4.3 `role.rs`（397 行）—— 我方缺

参考：`codex:codex-rs/core/src/agent/role.rs:1`

原文：

> `//! Applies bounded agent-role overrides to an existing session config.`
> `//! Roles may customize the child or reduce its capabilities, but never replace the parent session's authority.`

**★★★ 关键约束**：角色可以**定制子 Agent 或削权**，但**绝不替换父会话的权威**。

参考：`codex:codex-rs/core/src/agent/role.rs:24`（`DEFAULT_ROLE_NAME`）

```rust
pub const DEFAULT_ROLE_NAME: &str = "default";
```

**与我方对照**：我方 `agent-state.ts` 有 `AgentConfig`（name/description/abilities/boundaries），但**没有「角色继承」与「权限只能收紧不能放宽」的约束**。

**判定：缺**。但注意——

**⚠️ 这与判据「角色是结果不是输入」（设计文档 §1.3）冲突！**

对方文档说：「预先给 agent 分配角色」是**被否决的设计**（§1.3）。
codex 的 `role.rs` 恰恰是「预先分配角色」。

**这是第二个判据冲突**（第一个是 guardian）。
**本轮判定：不采纳 codex 的角色体系**，见 §6。

### 4.4 `agent_communication`（263 行）与 `agent_message_board`（easyCode 新增）

**`agent_communication`**（codex 有）：Agent 间通信上下文，含 `AgentCommunicationKind` / `MessageDelivery`。

**`agent_message_board`**（easyCode 独有，codex 无）：消息板。

**我方对照**：`peer-bus.ts` + `broadcast.ts` —— **是通信通道，但没有「消息板」概念**。

**判定：部分对应**。easyCode 的 `agent_message_board` 是**unique to easyCode**，值得单独看（第 10 轮 team 时做）。

### 4.5 `tasks` 模块在 codex core 不存在

第 2 轮的模块清单里列了 `tasks`，但本轮实测：**`codex:codex-rs/core/src/agent/tasks` 不存在**（`tasks.rs` 也不在 `agent/` 下）。

**INCONCLUSIVE**：第 2 轮的模块清单可能有误（从 `lib.rs` 的 `mod` 声明里读到，但可能 `tasks` 在别的路径）。

- 为什么推不出：本轮只查了 `agent/` 目录与 core/src 根
- 需要什么才能推出：全仓搜索 `mod tasks`
- 本轮处理：标 INCONCLUSIVE（I9），不影响结论

---

## 五、我方现状量化

### 5.1 概念覆盖：19 个概念，我方命中 4 个（且 3 个是巧合）

| 概念 | 我方 |
|---|---|
| `AgentStatus` 状态机 | ❌ |
| 从事件派生状态 | ❌ |
| `LiveAgent` | ❌ |
| `SpawnAgentOptions` | ❌ |
| `AgentMetadata` | ❌ |
| `AgentRole` / `DEFAULT_ROLE_NAME` / `resolve_role_config` | ❌ |
| `child_config` | ❌ |
| `interrupt` | ✅（`interrupt-self.ts`，语义不同） |
| `mailbox` | ❌ |
| `residency` | ❌ |
| `completion` | ✅（巧合，是任务完成） |
| `delivery` | ❌ |
| `watch` | ❌ |
| `fork` | ❌ |
| `resume` | ✅（巧合） |
| `turn_metrics` | ❌ |
| `AgentPath` | ✅（巧合） |

### 5.2 规模对照

| | 行数 | 文件 |
|---|---|---|
| codex `agent/` 目录 | 18,371 | 61 |
| codex 11 个单文件模块 | 5,800 | 11 |
| **codex K3 合计** | **24,171** | **72** |
| **我方 Agent 相关** | **5,385** | **11** |

**差约 4.5 倍。**

---

## 六、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A10** | **`AgentStatus` 状态机 + 从事件派生** | `codex:codex-rs/core/src/agent/status.rs:6` | 6（留痕） | 纯函数、32 行、`None` 显式区分「不相关」；与我方动作闭集可并存 |
| **A11** | **`is_final` 判定：`Interrupted` 算非终态** | `codex:codex-rs/core/src/agent/status.rs:24` | 8（幂等） | 中断可恢复，与「可重入」一致 |
| **A12** | **`AgentPath` 概念（Agent 可嵌套）** | `codex:codex-rs/core/src/agent/control.rs:30` | 1（同构） | 子 Agent 需要可寻址路径；与我方 `delegate` 动作配套 |

---

## 七、不采纳及理由

| 不采纳 | 理由 | 判据冲突 |
|---|---|---|
| **`role.rs` 角色体系（397 行）** | 我方设计文档 §1.3 明确把「预先给 agent 分配角色」列为**被否决的设计**：角色是结果不是输入 | **判据 1 + §1.3** |
| `residency` 驻留模型 | 我方是「常驻进程 + 唤醒队列」，不需要 residency 概念 | 判据 3（无中央调度器） |
| `spawn` 完整生命周期（1,294 行） | 我方 Agent 在进程内，无「spawn 子 Agent 进程」需求 | 判据 2（本地厚） |
| `mailbox` / `delivery` | 我方用 `peer-bus` + 消息文件，语义等价但实现不同 | — |
| `user_authorization`（286 行） | 属 K5 guardian 系列，已 INCONCLUSIVE（I5） | — |

**〔★★★★★ 特别注意 `role.rs` 的冲突〕**
codex 投 397 行做「角色」，而我方把「角色」列为**被否决**。
**这不是能力差距，是设计哲学的正面冲突。**

**本轮判定**：坚持我方 §1.3（角色涌现），**不采纳**。
但要记录：**如果将来实测发现「涌现角色」在真实使用中站不住，`role.rs` 是备选方案**。

---

## 八、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I9** | `tasks` 模块在 codex core 的真实位置 | 第 2 轮从 `lib.rs` 读到 `mod tasks`，但 `agent/tasks` 不存在 | 全仓搜 `mod tasks` | 标 INCONCLUSIVE，不影响本轮结论 |
| **I10** | codex 的 turn 在哪里实现 | 不在 `agent/` 目录；`codex_thread` / `thread_manager` 可能是 | 读 `codex:codex-rs/core/src/thread_manager.rs:1` | 第 6 轮（K4）或第 9 轮补 |
| **I11** | 我方「动作→事件」改造的代价 | 需改 `turn.ts` 的提交路径 | 评估改哪些文件 | 阶段二第一步做试验 |

---

## 九、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 加 `agent-status.ts`：`AgentStatus` 枚举 + `statusFromEvent()` 纯函数（32 行级） | 破坏 `TurnAborted` 分支 → 测试断言 `Interrupted` 与非终态 |
| **2** | 加 `isFinal()`：`Interrupted` 不算终态 | 破坏为「全部终态」→ 测试抓到「中断后无法恢复」 |
| **3** | 在 `turn.ts` 的提交路径产生事件，供 `statusFromEvent` 消费 | 破坏「不产生事件」→ 测试断言状态不更新 |
| **4** | 加 `agentPath.ts`：Agent 可嵌套路径 | 破坏「路径不含父」→ 测试断言嵌套 Agent 寻址失败 |

**不含**：role / residency / spawn / mailbox。

---

## 十、下一轮（第 6 轮）预告

按依赖倒序，第 6 轮做 **K4 上下文装配**（25,777 行 / 117 文件，含 8 个 `compact_*`）。

**关键问题**：我方 `assemble.ts`（285 行）+ `compaction.ts`（271 行）= 556 行，**差 46 倍**。
codex 有 8 个 `compact_*` 模块，我方只有 1 个 `compaction.ts`。

---

## 十一、本轮核验

`node .loop/fusion/verify-replication.cjs 04` 必须全绿。
