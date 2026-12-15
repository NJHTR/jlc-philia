# 09 · api + protocol：SQ/EQ 双向事件协议（第 10 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 10 轮
**子系统**：`api` + `protocol`
**性质**：逐函数对齐
**本轮核心结论**：**`protocol.rs` 不是「类型定义」，是「SQ/EQ 双向事件协议」——`Op` 28 种操作 + `EventMsg` 84 种事件。**

---

## 一、本轮要回答的四个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `codex protocol` 35,305 行是什么？ | 见 §2。**SQ/EQ 双向事件协议 + 权限模型 + 模型能力目录** |
| 2 | `dsh api` 73,625 行与它的对应关系？ | 见 §3。**INCONCLUSIVE**：dsh 的 `api` 是另一个东西 |
| 3 | 我方 `index.ts` 44 个 `export *` 与它们差在哪？ | 见 §4。**不是契约，是模块导出** |
| 4 | 「三方都有 api」具体指什么？ | 见 §3.3。**INCONCLUSIVE** |

---

## 二、★ `protocol.rs` 的真实结构

### 2.1 头部声明了架构

参考：`codex:codex-rs/protocol/src/protocol.rs:1`

```rust
//! Defines the protocol for a Codex session between a client and an agent.
//!
//! Uses a SQ (Submission Queue) / EQ (Event Queue) pattern to asynchronously communicate
//! between user and agent.
```

**★★★ 这是「用户」与「Agent」之间的异步通信协议，用 SQ/EQ 模式。**

**注意措辞：「between user and agent」** —— 这与我方判据 1「人和 Agent 是同一类参与者」是同一件事，只是 codex 用「客户端 ↔ Agent」表达。

### 2.2 `Op`：28 种操作（客户端 → Agent）

参考：`codex:codex-rs/protocol/src/protocol.rs:698`

| # | 变体 | 意图 |
|---|---|---|
| 1 | `Interrupt` | 中断 |
| 2 | `InterruptAgent` | 中断某个 Agent |
| 3 | `InterruptIfNoPendingInput` | 无待处理输入时中断 |
| 4 | `CleanBackgroundTerminals` | 清理后台终端 |
| 5–9 | `RealtimeConversation{Attach,AttachStream,Close,End,Detach,ListVoices}` | 实时语音 6 种 |
| 10 | `RecoverTurn` | 恢复 turn |
| 11 | `SuspendTurnAndShutdown` | 挂起并关闭 |
| 12 | `ThreadSettings` | 线程设置 |
| 13 | `ReplaceDynamicTools` | 替换动态工具 |
| 14 | `TurnSettings` | turn 设置 |
| 15 | `InterAgentCommunication` | ★ Agent 间通信 |
| 16 | `ExecApproval` | 执行审批 |
| 17 | `PatchApproval` | 补丁审批 |
| 18 | `ResolveElicitation` | 解决征询 |
| 19 | `UserInputAnswer` | 用户输入回答 |
| 20 | `RequestPermissionsResponse` | 权限请求响应 |
| 21 | `DynamicToolResponse` | 动态工具响应 |
| 22 | `DynamicToolResult` | 动态工具结果 |
| 23 | `RefreshMcpServers` | 刷新 MCP |
| 24 | `ReloadUserConfig` | 重载配置 |
| 25 | `Compact` | ★ 压缩 |
| 26 | `Shutdown` | 关闭 |
| 27 | `RunUserShellCommand` | 跑用户 shell 命令 |

**〔★★★★★ 三个重要观察〕**

1. **`Compact` 是一个「操作」** —— 压缩不是自动触发的，是客户端可以显式发起的操作
2. **`InterAgentCommunication` 在 Op 里** —— Agent 间通信走同一协议
3. **审批类有 4 种**（`ExecApproval` / `PatchApproval` / `RequestPermissionsResponse` / `UserInputAnswer`）

### 2.3 `EventMsg`：84 种事件（Agent → 客户端）

参考：`codex:codex-rs/protocol/src/protocol.rs:1550`

**84 个变体，按族分组（前 40 个）：**

| 族 | 事件 |
|---|---|
| **错误/警告** | `Error` / `Warning` / `GuardianWarning` |
| **认证** | `AuthRecoveryStarted` / `AuthRecoveryCompleted` |
| **实时语音** | `RealtimeConversationStarted` / `Realtime` / `Closed` / `Sdp` |
| **模型** | `ModelReroute` / `ModelVerification` / `TurnModerationMetadata` / `SafetyBuffering` |
| **上下文** | `ContextCompacted` / `ThreadRolledBack` |
| **Turn 生命周期** | `TurnStarted` / `TurnComplete` / `ThreadSettingsApplied` |
| **用量** | `TokenCount` |
| **消息** | `AgentMessage` / `UserMessage` |
| **推理** | `AgentReasoning` / `AgentReasoningRawContent` / `AgentReasoningSectionBreak` |
| **会话** | `SessionConfigured` |
| **环境** | `EnvironmentConnected` / `EnvironmentDisconnected` |
| **目标** | `ThreadGoalUpdated` / `ThreadQueueChanged` |
| **MCP** | `McpStartupUpdate` / `McpStartupComplete` / `McpToolCallBegin` / `McpToolCallEnd` |
| **网络** | `WebSearchBegin` / `WebSearchEnd` |
| **图像** | `ImageGenerationBegin` / `ImageGenerationEnd` |
| **执行** | `ExecCommandBegin` / `ExecCommandOutputDelta` / `TerminalInteraction` |

**〔★★★★★ 关键设计〕**

**每个工具执行都有 Begin/End 或 Begin/Delta 配对事件。**
这是「一切留痕」在协议层的体现 —— **协议本身就要求上报开始与结束**。

### 2.4 `models.rs`（4,198 行）

参考：`codex:codex-rs/protocol/src/models.rs:1`

按名字与 import，这是**模型输入/输出的数据结构**（`ResponseItem` / `ContentItem` 等），并用 `ts_rs` 生成 TypeScript 类型。

**★ `ts_rs` = 从 Rust 类型生成 TS 类型。** 这是「单一真相源」的做法：协议定义在 Rust，自动同步到 TS。

**判定：缺**。我方没有类型生成机制。

### 2.5 `permissions.rs`（2,728 行）与 easyCode 的 4,688 行

参考：`codex:codex-rs/protocol/src/permissions.rs:1`

**easyCode 的 `permissions.rs` 有 4,688 行，比 codex 的 2,728 行多 72%。**

**这又是一个「easyCode 不是超集、也不是子集，而是各自演进」的证据**（约束 A）。

**判定：需单独对照**（属于 K5，第 4 轮已做概念对照）。**INCONCLUSIVE（I25）**。

---

## 三、三方对照

### 3.1 规模

| 项目 | protocol / api | 说明 |
|---|---|---|
| **codex** | **92 文件 / 35,305 行** | `protocol.rs` 6,997 + `models.rs` 4,198 + `permissions.rs` 2,728 + ... |
| **easyCode** | **79 文件 / 33,061 行** | `protocol.rs` 6,573 + `models.rs` 4,758 + `permissions.rs` **4,688** |
| **dsh** | `packages/api` **★不存在** | 有 `packages/api` 吗？本轮未找到 |

### 3.2 ★ dsh 的 `api` 是什么

**第 1 轮测出 dsh 有 56 个包，`api` 不在其中。**

第 1 轮的 56 包清单：`account acp api attachment boot browser-use bundle client compaction computer-use connector context core credentials deliverables document experimental extensions feedback fs goal guard host identity interaction jobs llm lsp mcp plan preset ptc-runtime sandbox schedule sdk session session-query settings shared-texture shell skill spill ssh storage subagent subprocess team telemetry terminal test-support todo typert util web workflow workspace`

**`api` 在清单里！** 但本轮查 `D:/refs/dsh/packages/api/src` 不存在。

**INCONCLUSIVE（I26）**：
- 为什么推不出：`api` 包存在但 `src` 目录不存在（可能是 `packages/api/index.ts` 直接暴露）
- 需要什么才能推出：查 `packages/api` 的实际结构
- 本轮处理：标 INCONCLUSIVE

### 3.3 「三方都有 api」的具体含义 —— **INCONCLUSIVE**

第 2 轮说「三方都有 `api`」，但：
- codex 有 `core-api`（1 文件 / 165 行，薄）—— 真正的协议在 `protocol/`
- easyCode 同 codex
- dsh 的 `api` 结构未确认

**所以「三方都有 api」可能只是名字相同。**

**INCONCLUSIVE（I27）**：
- 为什么推不出：三家的 `api` 含义可能完全不同
- 需要什么才能推出：读 codex `core-api/src/lib.rs`（165 行）与 dsh `packages/api`
- 本轮处理：标 INCONCLUSIVE

---

## 四、逐函数对齐：我方现状

### 4.1 `index.ts` 的 44 个 `export *` **不是契约**

参考：`self:local/src/index.ts:1`

```typescript
export * from './fsx.js';
export * from './paths.js';
...
```

**这是「把模块的内部 API 全部暴露」**，不是契约：
- 没有版本
- 没有稳定性承诺
- 没有类型生成
- 改任何内部函数都会破坏外部

**对比 codex**：`protocol/` 是一个**独立 crate**，只导出协议类型，内部实现在别处。

**判定：缺**。

### 4.2 12 项契约特征，我方命中 3 项（且都缺关键部分）

| 特征 | 我方 | 说明 |
|---|---|---|
| SQ/EQ 模式 | ❌ | |
| 单向操作枚举（Op） | ❌ | |
| 双向事件枚举（EventMsg） | ❌ | |
| turn 级事件（TurnStarted/Complete） | ❌ | |
| 流式增量（OutputDelta） | ❌ | 我方有 `stream-split.ts` 但无协议事件 |
| token 计数事件 | ✅ | 但只是 usage 对象，不是事件 |
| 上下文压缩事件 | ❌ | |
| 沙箱策略枚举 | ✅ | 但有 3 档，缺 `ExternalSandbox` |
| 审批模式枚举 | ❌ | 我方有四态 `GateResult`，不是 `AskForApproval` 三态 |
| `ExternalSandbox` 变体 | ❌ | ★ **codex 有第 4 档** |
| `WritableRoot` 结构 | ✅ | |
| `ts_rs` 类型生成 | ❌ | |

### 4.3 ★ `SandboxPolicy` 有 4 档，我方只有 3 档

参考：`codex:codex-rs/protocol/src/protocol.rs:1268`

```rust
pub enum SandboxPolicy {
    DangerFullAccess,   // :1271
    ReadOnly,           // :1275
    ExternalSandbox,    // :1285  ★ 我方没有
    WorkspaceWrite,     // :1294
}
```

**`ExternalSandbox` 是第 4 档**：用户已经在外部隔离好的环境里跑，codex 不再加自己的沙箱。

**我方 `sandbox-mode.ts` 只有 read-only / workspace-write / danger-full-access 三档。**

**判定：缺第 4 档。** 这是一个真实的能力缺口（第 4 轮 K5 也提到 `sandbox_policy.rs` 386 行讲这个）。

---

## 五、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A34** | ★ **SQ/EQ 双向协议**：操作枚举 + 事件枚举分离 | `codex:codex-rs/protocol/src/protocol.rs:1` | 3（无中央调度器）+ 6（留痕） | 判据 3 要求无中央调度器，SQ/EQ 正是「无调度器的异步通信」 |
| **A35** | ★ **工具执行 Begin/End 配对事件** | `codex:codex-rs/protocol/src/protocol.rs:1665` | 6 | 协议层强制上报开始与结束 = 留痕的结构保证 |
| **A36** | ★ **`SandboxPolicy` 第 4 档 `ExternalSandbox`** | `codex:codex-rs/protocol/src/protocol.rs:1285` | 2（本地厚） | 尊重「外部已隔离」的场景 |
| **A37** | **`Compact` 作为 Op**（客户端可显式发起压缩） | `codex:codex-rs/protocol/src/protocol.rs:902` | — | 压缩不只自动触发，也可显式 |
| **A38** | **`ts_rs` 单一真相源**（Rust 定义 → 生成 TS） | `codex:codex-rs/protocol/src/models.rs:1` | — | 避免两侧漂移 |

---

## 六、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| 实时语音 6 种 Op / 4 种 Event | 外围簇 |
| `AskForApproval` 三态 | 我方 `GateResult` 四态（allow/deny/cancel/ask）语义更细；**INCONCLUSIVE（I28）**是否合并 |
| `Op` 的 28 个变体全抄 | 我方动作闭集只有 8 个；先做协议骨架，再逐条补 |
| `EventMsg` 84 个变体全抄 | 分批 |

---

## 七、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I25** | easyCode `permissions.rs` 4,688 行的内容 | 只测行数，未读 | 读该文件 | 阶段二 K5 时补 |
| **I26** | dsh `packages/api` 的真实结构 | 包存在于清单但 `src` 目录不存在 | 查 `packages/api` 实际结构 | 标 INCONCLUSIVE |
| **I27** | 「三方都有 api」是否指同一件事 | codex 的 `core-api` 只有 165 行，真正协议在 `protocol/` | 读 codex `core-api/src/lib.rs` 与 dsh `packages/api` | 标 INCONCLUSIVE |
| **I28** | 我方 `GateResult` 四态与 codex `AskForApproval` 三态是否该合并 | 语义粒度不同 | 实测两种语义在真实场景的表现 | 阶段二评估 |

---

## 八、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 建 `protocol/` 目录：`op.ts`（操作枚举）+ `event.ts`（事件枚举） | 破坏「事件缺 End」→ 测试断言配对缺失 |
| **2** | 事件加 Begin/End 配对约束（编译期或运行时校验） | 破坏「只有 Begin」→ 测试抓到未配对 |
| **3** | `SandboxPolicy` 加第 4 档 `ExternalSandbox` | 破坏「只认三档」→ 测试断言第 4 档被拒 |
| **4** | `Compact` 加为显式 Op | 破坏「不响应 Compact」→ 测试断言压缩未触发 |
| **5** | `index.ts` 改造：不再 `export *`，改为显式契约清单 | 破坏「导出内部模块」→ 测试断言公开面只有契约 |

---

## 九、下一轮（第 11 轮）预告

**阶段一还剩：`mcp`（外围但三家共识）+ `K2 配置与环境`（38,601 行）。**

**第 11 轮做 `mcp`**：三家都有（第 2 轮测出「三方都有」的 5 个之一），我方零覆盖。

- codex `core/src/tools/handlers/mcp.rs` 1,030 行 + `codex-mcp` crate 70 文件 / 34,775 行 + `rmcp-client` 125 文件 / 47,513 行
- easyCode 同 codex
- dsh `packages/mcp` 66 文件 / 15,281 行

**第 12 轮做 K2 配置**（按计划最后）。

---

## 十、本轮核验

`node .loop/fusion/verify-replication.cjs 09` 必须全绿。
