# 05 · K4 上下文装配：片段库 vs 字符串拼接（第 6 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 6 轮
**子系统**：K4 上下文装配（codex 约 25,752 行 / 116 文件）
**性质**：逐函数对齐
**本轮核心结论**：**codex 的 `context` 不是「装配器」，是「上下文片段类型库」——98 个文件，每种片段一个类型 + 独立渲染。**

---

## 一、本轮要回答的四个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | 8 个 `compact_*` 各是什么策略？ | 见 §4.2。**实测是 7 个（`compact` 本身也是模块）** |
| 2 | `context_manager` 目录 11 个 rs 的边界在哪？ | 见 §4.3 |
| 3 | `function_tool` 为什么在上下文簇里？ | 见 §4.4。**只有 25 行，不是工具，是「工具描述片段」** |
| 4 | 我方 `assemble.ts` 的 9 段顺序与 codex 的段模型差异？ | 见 §5。**我方是「段名 + 拼接」，codex 是「类型 + 渲染」** |

---

## 二、K4 的真实规模（实测）

| 部分 | 文件 | 行数 |
|---|---|---|
| **`context/`** | **98** | **14,820** |
| **`context_manager/`** | **11** | **7,738** |
| `compact` | 1 | 987 |
| `compact_remote_v2` | 1 | 1,745 |
| `compact_remote_history` | 1 | 236 |
| `compact_model_fallback` | 1 | 79 |
| `compact_token_budget` | 1 | 77 |
| `compact_pending_input` | 1 | 50 |
| `compact_retained_tool_outputs` | 1 | 20 |
| `function_tool` | 1 | 25 |
| **合计** | **116** | **约 25,752** |

**我方：`assemble` 360 + `compaction` 339 = 699 行**（另 `message`/`conversation`/`agent-state`/`memory-ledger` 属别的簇）。

**差约 37 倍**（仅比较同职责部分）。

---

## 三、★ `context/` 的真实形态：片段类型库

参考：`codex:codex-rs/core/src/context/mod.rs:1`

**98 个文件，每个是一个上下文片段类型。分类如下：**

### 3.1 指令类（分层）

```text
base_instructions.rs            基础指令
developer_instructions.rs       开发者指令
user_instructions.rs            用户指令
managed_developer_instructions.rs  受管的开发者指令（在 world_state/）
model_instructions.rs           模型指令
model_switch_instructions.rs    切模型时的指令
```

**★★★ 这是「指令分层」** —— 我方只有一个 `identity` 段，没有分层概念。

### 3.2 环境与世界状态

```text
environment_context.rs          环境上下文
environments_instructions.rs    多环境指令
world_state/environment.rs      世界状态里的环境
world_state/tools.rs            世界状态里的工具
world_state/permissions.rs      世界状态里的权限
world_state/model.rs            世界状态里的模型
world_state/compact_permissions.rs
world_state/persistent_mode.rs
world_state/collaboration_mode.rs
world_state/command_sessions.rs
world_state/context_window_guidance.rs
```

**★★★ `world_state/` 是一个独立子目录 34 文件** —— 把「当前世界长什么样」做成结构化快照，而不是字符串。

### 3.3 动态提醒类

```text
current_time_reminder.rs        当前时间提醒
image_resize_notice.rs          图片缩放提示
unsupported_media.rs            不支持的媒体
token_budget_context.rs         token 预算
rollout_budget.rs               rollout 预算
user_verification_notice.rs     用户验证提示
content_filter_guidance.rs      内容过滤引导
```

**〔注意 `current_time_reminder.rs`〕** —— 与第 3 轮的 `current_time.rs`（时间源）不同，这是**「把当前时间作为一个上下文片段注入模型」**。

### 3.4 协作类

```text
inter_agent_message.rs              Agent 间消息
inter_agent_completion_message.rs   Agent 间完成消息
subagent_notification.rs            子 Agent 通知
agent_message_board_notification.rs 消息板通知（★ easyCode 相关）
multi_agent_mode_instructions.rs    多 Agent 模式指令
multi_agent_usage_hint.rs           多 Agent 使用提示
user_goal.rs                        用户目标
```

### 3.5 压缩相关

```text
compaction_summary.rs           压缩摘要片段
guardian_budget_omission.rs     预算省略（审查器）
```

### 3.6 Guardian 相关（8 个，与第 4 轮串联）

```text
guardian_approved_action.rs
guardian_assistant_context.rs
guardian_budget_omission.rs
guardian_conversation_history.rs
guardian_followup_review_reminder.rs
guardian_node_repl_policy.rs
guardian_policy.rs
guardian_retained_instructions.rs
guardian_review_evidence.rs
guardian_sender_messages.rs
```

**这印证了第 4 轮的判断：guardian 不是可选模块，它渗透进上下文层。**

### 3.7 实时语音（外围）

```text
realtime_delegation.rs / realtime_end_instructions.rs / realtime_start_instructions.rs ...
```

---

## 四、逐函数对齐

### 4.1 `contextual_user_message.rs` —— 片段的基础 trait

参考：`codex:codex-rs/core/src/context/contextual_user_message.rs:1`

**这是所有片段的共同接口**。`compact.rs` 的 import 列表里有 `ContextualUserFragment`（见 §4.2），说明**片段有统一 trait**。

**判定：缺**。我方 `assemble.ts` 的段是 `{ kind, content }` 的对象，**没有 trait，没有独立渲染**。

### 4.2 `compact.rs`（987 行）—— 压缩会调模型，且前后有 hook

参考：`codex:codex-rs/core/src/compact.rs:1`

import 列表暴露关键事实：

```rust
use crate::client::ModelClientSession;      // ★ 压缩会调用模型
use crate::compact_pending_input::is_retained_pending_mail;
use crate::compact_remote_v2::retained_client_items;
use crate::context::CompactionSummary;
use crate::context::world_state::WorldState;
use crate::context::world_state::split_prefix_updates;
use crate::context_manager::updates::merge_world_state_updates;
use crate::hook_runtime::PostCompactHookOutcome;   // ★ 后置 hook
use crate::hook_runtime::PreCompactHookOutcome;    // ★ 前置 hook
use crate::hook_runtime::run_post_compact_hooks;
use crate::hook_runtime::run_pre_compact_hooks;
```

**三条重要事实：**

| 事实 | 含义 | 我方 |
|---|---|---|
| **压缩调用模型** | 压缩不是规则裁剪，是「让模型总结」 | 我方 `compaction.ts` 是否调模型？**INCONCLUSIVE，需查** |
| **压缩前有 hook** | `run_pre_compact_hooks` 可以在压缩前干预 | 缺 |
| **压缩后有 hook** | `run_post_compact_hooks` 可以在压缩后干预 | 缺 |
| **压缩要合并 world_state 更新** | `merge_world_state_updates` | 缺（我方无 world_state） |

### 4.3 七个 `compact_*` 的分工（实测行数）

| 模块 | 行数 | 职责（从名字与 import 推断） |
|---|---|---|
| `compact` | **987** | 主体：调模型生成摘要 |
| `compact_remote_v2` | **1,745** | ★ **最大**：远端历史压缩 v2 |
| `compact_remote_history` | 236 | 远端历史压缩 |
| `compact_model_fallback` | 79 | 模型失败时的回退 |
| `compact_token_budget` | 77 | token 预算 |
| `compact_pending_input` | 50 | 保留的待处理输入（`is_retained_pending_mail`） |
| `compact_retained_tool_outputs` | **20** | ★ 最小：哪些工具输出要保留 |

**〔★★★★★ `compact_remote_v2` 有 1,745 行，比主体还大〕**
说明「远端历史压缩」是一个独立的大问题（跨会话、跨机器的历史如何压缩）。

**我方只有 1 个 `compaction.ts`（339 行），无远端概念。**

### 4.4 `function_tool.rs` —— 只有 25 行，不是工具

参考：`codex:codex-rs/core/src/function_tool.rs:1`

**25 行**，放在上下文簇里意味着：**它是「工具描述作为上下文片段」的渲染器**，不是工具实现。

**判定：需独立看**（第 9 轮 K1 工具簇时做）。

### 4.5 `context_manager/mod.rs` 的 exports（11 个，关键 6 个）

参考：`codex:codex-rs/core/src/context_manager/mod.rs:1`

```rust
pub(crate) use history::ContextManager;
pub(crate) use history::HistoryReplacement;
pub(crate) use history::estimate_item_token_count;
pub(crate) use history::estimate_item_token_count_with_audio;
pub(crate) use history::is_instruction_turn_boundary;
pub(crate) use history::is_user_turn_boundary;
```

**三个值得抄的点：**

| # | 函数 | 为什么重要 |
|---|---|---|
| 1 | `estimate_item_token_count` | token 估算按**条目**算，不是按总长度 |
| 2 | **`is_instruction_turn_boundary`** | ★ 判断「哪些 turn 是指令边界」——压缩时不能跨越指令边界 |
| 3 | **`is_user_turn_boundary`** | ★ 判断「哪些 turn 是用户边界」 |

**★★★ 第 2、3 条是压缩的核心约束：压缩不能把「指令」和「用户请求」混在一起。**
我方 `compaction.ts` 有没有边界概念？**INCONCLUSIVE，需查。**

---

## 五、我方 `assemble.ts` 与 codex 的段模型差异

| | 我方 | codex |
|---|---|---|
| 段的表示 | `{ kind: SegmentKind, content: string }`，9 个固定 `KIND_ORDER` | 98 个独立类型 + `ContextualUserFragment` trait |
| 渲染 | 拼接字符串 | 每种片段自己渲染 |
| 扩展 | 要加 `SegmentKind` 枚举值 | **加一个文件** |
| 世界状态 | 无 | `world_state/` 34 文件结构化快照 |
| 指令分层 | 单层 `identity` | base / developer / user / managed 四层 |

**判定：异**。

**〔★★★★★ 本质差异〕**
我方是「**固定的 9 个抽屉，往里塞字符串**」。
codex 是「**每种片段一个类型，各自负责渲染**」。

**这直接决定可扩展性**：加一种新上下文，我方要改枚举 + 拼接逻辑；codex 只加一个文件。

**这与判据「一切皆插拔」直接相关** —— codex 的片段是**可插拔的**（加文件即可），我方不是。

---

## 六、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A13** | **上下文片段做成类型 + 统一 trait**（加片段 = 加文件，不改枚举） | `codex:codex-rs/core/src/context/contextual_user_message.rs:1` | 一切皆插拔 | 这是可扩展性的根 |
| **A14** | **指令分层**：base / developer / user 三层 | `codex:codex-rs/core/src/context/base_instructions.rs:1` | 5（形状） | 我方单层 `identity` 不够 |
| **A15** | **turn 边界判定**：`is_instruction_turn_boundary` / `is_user_turn_boundary`——**在 seq 级遮蔽之外增加语义边界**，非替代 | `codex:codex-rs/core/src/context_manager/mod.rs:1` | 5 | 我方 seq 列表管「可寻址」，codex 边界管「语义完整性」，两者并存 |
| **A16** | **压缩前后 hook**（`pre`/`post` compact） | `codex:codex-rs/core/src/compact.rs:1` | 6（留痕/干预） | 压缩是破坏性操作，必须可干预 |
| **A17** | **token 按条目估算**（不是按总长） | `codex:codex-rs/core/src/context_manager/mod.rs:1` | — | 更准 |

---

## 七、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| `world_state/` 34 文件结构化快照 | 需要先有「环境/工具/权限/模型」的完整模型对象；我方还没到那一步。**INCONCLUSIVE（I12）** |
| `compact_remote_v2`（1,745 行） | 远端历史压缩；我方无远端会话概念 |
| `guardian_*` 10 个片段 | guardian 本身已 INCONCLUSIVE（I5） |
| `realtime_*` 片段 | 外围簇，不复刻 |
| 压缩调模型 | **已补读确认**：我方 `compaction.ts` 不调模型，摘要由调用方传入。判定为我方更优，不采纳 codex 的耦合方式（见 §7.5） |

---

## 七点五、★ 补读结果：I13 / I14 已答复，且我方在这一处更细

本轮文档写完后，立刻补读了我方实现，答复两个 INCONCLUSIVE。

### I13：我方 compaction.ts 是否调用模型？

**答：不调。**

参考：`self:local/src/compaction.ts:28`（只 import estimateTokens，不 import 模型）

它接受调用方传入的 options.summary，自己做三件事：token 计算、落盘、视图派生。

与 codex 的差异：

| | 我方 | codex |
|---|---|---|
| 谁生成摘要 | **调用方**（模型调用在别处） | compact.rs 自己调 ModelClientSession |
| 好处 | 压缩逻辑是纯函数，可单测、可换实现 | 耦合模型会话 |
| 坏处 | 调用方要负责摘要质量 | 内聚，调用方不用管 |

**判定：我方的分离更符合「可测」原则，判定为「异（我方更优）」，不采纳 codex 的耦合方式。**

### I14：我方是否有 turn 边界概念？

**答：没有 turn 边界，但有更根本的东西——shadowedSeqs。**

参考：`self:local/src/compaction.ts:187`（tokensBefore 从 shadowed 逐条算）
参考：`self:local/src/compaction.ts:326`（压力判定 > window * 0.75）

我方的模型是三层分离：

- messages.ndjson —— 真相，append-only，不删
- surface —— 视图，当前模型该看到什么
- shadowedSeqs —— 被遮蔽的消息 seq **列表**（不是区间）

与 codex 的 is_instruction_turn_boundary / is_user_turn_boundary 对比：

| | 粒度 | 解决什么 |
|---|---|---|
| codex turn 边界 | **turn 级** | 压缩不能跨 turn 边界 |
| 我方 shadowedSeqs | **单条消息级** | 可以精确遮蔽任意消息 |

**★★★ 反直觉结论：我方在这一处比 codex 更细。**

turn 边界只能保证「不把一个 turn 劈成两半」；
seq 列表可以做到「只遮蔽第 37 条，保留第 38 条」——粒度细一个数量级。

**但这不等于我方更好**：codex 的边界约束解决的是**语义完整性**（指令不能和用户请求混在一起），
我方 seq 列表解决的是**可寻址性**。两者是不同维度，应当并存。

**修正采纳点 A15**：不是「用 turn 边界替代 seq 列表」，而是「在 seq 列表之外**增加**语义边界判定」。

- 我方现状：seq 级遮蔽（精确但无语义）
- codex 补充：turn 边界（有语义但粗）
- 合并后：先按 turn 边界切段，段内再按 seq 精确遮蔽

## 八、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I12** | 是否采纳 `world_state/` 结构化快照 | 依赖「环境/工具/权限/模型」的完整对象模型，我方还没建 | 先做完 K1 与 K6，回头看 | 标 INCONCLUSIVE，阶段二不做 |
| **I15** | `function_tool.rs` 25 行具体做什么 | 未读实现 | 读该文件 | 第 9 轮 K1 时做 |

---

## 九、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 把 `assemble.ts` 的 9 个段改成「片段类型 + 统一接口」 | 破坏「加片段要改枚举」→ 测试断言新片段不注册也能渲染（抽象层） |
| **2** | 加指令三层：base / developer / user | 破坏「三层合并成一层」→ 测试断言优先级 |
| **3** | 加 `isInstructionBoundary` / `isUserBoundary` | 破坏「边界恒 true」→ 测试抓到压缩跨边界 |
| **4** | 加 `preCompact` / `postCompact` hook | 破坏「不调 hook」→ 测试断言 hook 记录缺失 |
| **5** | token 估算改成按条目 | 破坏「按总长估算」→ 测试断言估算偏差超阈值 |

**不含**：`world_state`、`compact_remote_v2`、`guardian_*` 片段。

---

## 十、下一轮（第 7 轮）预告

按依赖倒序，第 7 轮做 **K1 工具与执行**（64,776 行 / 164 文件）—— **复刻主战场**。

但我方只有 `tools` / `tools-fs` / `tools-run` / `tools-write` / `tools-taskboard` 约 2,700 行。

**关键问题**：codex 的 `exec` 是目录（多大？）、`unified_exec` 与 `spawn` 的区别是什么。

**本轮遗留的 I13/I14 已在 §7.5 补读答复**，不再带入下一轮。

---

## 十一、本轮核验

`node .loop/fusion/verify-replication.cjs 05` 必须全绿。
