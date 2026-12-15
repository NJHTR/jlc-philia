# 06 · K1 工具与执行：`tools/` 是运行时框架，不是工具集合（第 7 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 7 轮
**子系统**：K1 工具与执行（codex 64,291 行 / 156 文件 / easyCode 59,743 行）
**性质**：逐函数对齐
**本轮核心结论**：**`tools/` 134 文件里，只有约 40 个是「工具」，其余是「工具运行时框架」。**

---

## 一、本轮要回答的五个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `exec` 是目录，多大？ | **不是目录，是单文件 1,247 行** |
| 2 | `unified_exec` 与 `spawn` 的区别？ | 见 §3.2 |
| 3 | `exec_policy` 的判定链在哪一层？ | 见 §3.3 |
| 4 | `apply_patch` 的定位算法我方有吗？ | 见 §3.4 |
| 5 | `function_tool.rs` 25 行做什么？ | 见 §3.5（答复 I15） |

---

## 二、K1 的真实规模（实测）

| 模块 | codex | easyCode | 形态 |
|---|---|---|---|
| **`tools`** | **dir 134 文件 / 53,813 行** | dir 133 / 49,493 | ★ 占 K1 的 84% |
| `unified_exec` | dir 16 文件 / **7,190 行** | dir 16 / 7,028 | 统一执行 |
| `exec_policy` | **1,293 行** | 1,195 | 策略判定 |
| `exec` | **1,247 行** | 1,278 | 执行器 |
| `shell` | 179 行 | 179 | shell 解析 |
| `spawn` | 152 行 | 138 | 进程启动 |
| `exec_env` | 113 行 | 113 | 执行环境 |
| `network_policy_decision` | 107 行 | 107 | 网络判定 |
| `apply_patch` | **80 行** | 95 | ★ 只是转发 |
| `user_shell_command` | 49 行 | 49 | 用户 shell 命令 |
| `command_canonicalization` | 43 行 | 43 | 命令规范化 |
| `function_tool` | 25 行 | 25 | ★ 类型定义 |
| **合计** | **64,291 行** | **59,743 行** | |

**我方**：`tools` 737 + `tools-fs` 418 + `tools-run` 259 + `tools-write` 326 + `tools-taskboard` 384 + `patch` 294 + `process` 225 = **2,643 行**。

**差 24 倍。**

---

## 三、逐函数对齐

### 3.1 ★★★ `tools/` 的真实分层（134 文件）

**这不是「工具的集合」，是「工具运行时框架 + 工具实现」。**

```text
框架层（约 20 文件 / 15,000 行）
  registry.rs              1,316  ← 注册表
  spec_plan.rs             1,698  ← ★ 规格计划（最大非测试文件）
  parallel.rs              1,242  ← ★ 并行执行
  network_approval.rs      1,473  ← ★ 网络审批
  executed_tool_calls.rs   1,126  ← 已执行调用记录
  approvals.rs             1,010  ← 审批
  events.rs                  876  ← 事件
  context.rs                 667  ← 上下文
  sandboxing.rs              609  ← 工具级沙箱
  orchestrator.rs            586  ← 编排器
  router.rs                  525  ← 路由
  lifecycle.rs               189  ← 生命周期
  multi_agent_tool.rs        148  ← 多 Agent 工具

工具实现（handlers/，约 40 文件）
  multi_agents_spec.rs       944  ← 多 Agent 规格
  mcp.rs                   1,030  ← MCP 工具
  extension_tools.rs         680
  tool_search.rs             671
  apply_patch.rs             639
  mcp_resource.rs            617
  request_plugin_install.rs  578
  view_image.rs              554
  unified_exec/exec_command.rs 428
  shell_spec.rs              329
  request_permissions.rs     262
  request_user_input.rs      155
  sleep.rs                   165
  multi_agents/{spawn,wait,close_agent,resume_agent,send_input}.rs
  ...

运行时（runtimes/）
  unified_exec.rs            897
  apply_patch.rs             283
  mod.rs                     863

代码模式（code_mode/）
  mod.rs                     613
  delegate.rs                500
  execute_handler.rs         256
  wait_handler.rs            253
  telemetry.rs               175
```

**〔★★★★★ 关键判断〕框架层约 15,000 行，工具实现约 38,000 行（含测试）。**

### 3.2 `unified_exec` 与 `spawn` 的区别

| | 行数 | 职责 |
|---|---|---|
| **`spawn`** | 152 行 | 进程启动（单文件，薄） |
| **`unified_exec`** | **7,190 行 / 16 文件** | ★ **统一执行**：交互式命令、stdin 写入、沙箱、超时、输出捕获 |

参考：`codex:codex-rs/core/src/tools/runtimes/unified_exec.rs:1`

`unified_exec` 是一个 **runtime**（不是 handler）——它在 `runtimes/` 目录下，与 `apply_patch.rs` 并列。

**含义**：codex 把「执行」和「工具」分开了：
- `handlers/unified_exec/exec_command.rs`（428 行）是**工具入口**
- `runtimes/unified_exec.rs`（897 行）是**执行机制**
- `unified_exec/` 目录（7,190 行 / 16 文件）是**底层实现**

**三层分离。** 我方 `tools-run.ts`（259 行）是「入口 + 机制」混在一起。

**判定：异（我方缺分层）**。

### 3.3 `exec_policy` 的判定链

参考：`codex:codex-rs/core/src/exec_policy.rs:1`

**1,293 行**（easyCode 1,195 行）。

**注意**：这是 **core 里的 `exec_policy.rs`**，与**独立 crate `codex-execpolicy`**（第 1 轮测的 8-13 文件）是两回事。

- `codex-execpolicy` crate：**策略语言解析器**（Starlark 风格 `prefix_rule`）
- `core/src/exec_policy.rs`：**把策略应用到具体命令**

**判定：缺**。我方没有独立的策略语言，只有 `execpolicy` 相关的 `pre-execute.ts`。

### 3.4 `apply_patch` 只有 80 行 —— 只是转发

参考：`codex:codex-rs/core/src/apply_patch.rs:1`

**80 行**，而 `tools/handlers/apply_patch.rs` 有 639 行、`runtimes/apply_patch.rs` 有 283 行。

**含义**：core 的 `apply_patch.rs` 是**薄 facade**，真正的实现在 `tools/` 下。

**定位算法（`seek_sequence`）在哪？** 第 1 轮测到 `codex-apply-patch` crate 有 `parser.rs` / `seek_sequence.rs`。

**我方对照**：`patch.ts` 294 行。

**判定：需对照 `codex-apply-patch` crate**（不在 core 里）。**INCONCLUSIVE（I16）**。

### 3.5 ★ `function_tool.rs` 25 行 —— 答复 I15

参考：`codex:codex-rs/core/src/function_tool.rs:1`

25 行，从 import 看（`registry.rs` 引用了它）：

```rust
use crate::function_tool::FunctionCallError;
use crate::function_tool::OrCancelToolExt;
```

**它是两个类型的定义**：
- `FunctionCallError` —— 工具调用错误
- `OrCancelToolExt` —— **「或取消」扩展 trait**（让任意 future 可以被取消）

**判定：缺**。我方 `tools.ts` 有 `ToolArgsError` / `ToolOutputError`，但**没有「可取消」概念**。

**这解释了 `parallel.rs` 为什么能用 `CancellationToken` + `AbortOnDropHandle`** —— 基础是 `OrCancelToolExt`。

---

## 四、最重要的发现：`registry.rs` 暴露的完整管线

参考：`codex:codex-rs/core/src/tools/registry.rs:1`

它的 import 列表就是**工具执行管线**：

```rust
use crate::hook_runtime::PreToolUseHookResult;
use crate::hook_runtime::record_additional_contexts;
use crate::hook_runtime::run_post_tool_use_hooks;
use crate::hook_runtime::run_pre_tool_use_hooks;
use crate::memory_usage::emit_metric_for_tool_read;
use crate::memory_usage::shell_script_for_invocation;
use crate::tools::context::ToolCallSource;
use crate::tools::context::ToolCallState;
use crate::tools::context::ToolEnvironments;
use crate::tools::context::ToolInvocation;
use crate::tools::context::ToolOutput;
use crate::tools::context::ToolPayload;
use crate::tools::control_tool_analytics::ControlToolCallGuard;
use crate::tools::lifecycle::notify_tool_finish;
use crate::tools::lifecycle::notify_tool_start;
use crate::tools::tool_dispatch_trace::ToolDispatchTrace;
```

**管线形状：**

```text
① ToolInvocation（调用意图）
② run_pre_tool_use_hooks（前置 hook）→ PreToolUseHookResult
③ ControlToolCallGuard（控制工具守卫）
④ notify_tool_start（生命周期：开始）
⑤ 执行（可能并行，parallel.rs）
⑥ notify_tool_finish（生命周期：结束）
⑦ run_post_tool_use_hooks（后置 hook）
⑧ ToolDispatchTrace（调度追踪）
⑨ executed_tool_calls（记录到已执行列表）
⑩ emit_metric_for_tool_read（指标）
```

**我方对照**：`tools.ts` 有 `executeTool` + approval + violation，但**缺 ①②③⑤⑦⑧⑨⑩ 中的大部分**。

| 管线环节 | codex | 我方 |
|---|---|---|
| 前置 hook | ✅ `run_pre_tool_use_hooks` | ⚠️ 有 `pre-execute.ts`，但是审批不是 hook |
| 控制工具守卫 | ✅ `ControlToolCallGuard` | ❌ |
| 生命周期通知 | ✅ `notify_tool_start/finish` | ❌ |
| 并行执行 + 取消 | ✅ `parallel.rs` + `OrCancelToolExt` | ❌ |
| 后置 hook | ✅ `run_post_tool_use_hooks` | ❌ |
| 调度追踪 | ✅ `ToolDispatchTrace` | ❌ |
| 已执行调用记录 | ✅ `executed_tool_calls.rs` | ⚠️ 有 `toolSteps`，但是内存数组不是持久记录 |
| 指标 | ✅ `emit_metric_for_tool_read` | ❌ |

---

## 五、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A18** | **工具执行管线五段**：pre-hook → guard → start → execute → finish → post-hook → trace | `codex:codex-rs/core/src/tools/registry.rs:1` | 6（留痕） | 这是「每个工具调用都可追溯」的机制 |
| **A19** | **`OrCancelToolExt`：任意 future 可取消** | `codex:codex-rs/core/src/function_tool.rs:1` | 8（幂等/可重入） | 取消是幂等的前提 |
| **A20** | **执行三层分离**：handler（入口）/ runtime（机制）/ 底层实现 | `codex:codex-rs/core/src/tools/runtimes/unified_exec.rs:1` | 一切皆插拔 | 换执行机制不改工具入口 |
| **A21** | **并行执行 + 取消令牌** | `codex:codex-rs/core/src/tools/parallel.rs:1` | 8 | 多工具并行需要统一取消 |
| **A22** | **`ControlToolCallGuard`：控制类工具单独守卫** | `codex:codex-rs/core/src/tools/registry.rs:26` | 5（形状） | 控制工具（如 sleep/spawn）需要不同约束 |

---

## 六、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| `handlers/` 40 个工具实现 | 我方只需要 10 个工具；按需加，不批量抄 |
| `multi_agents_spec.rs`（944 行） | 多 Agent 工具规格；我方用 `delegate` 动作，第 10 轮 team 时再定 |
| `code_mode/`（1,797 行） | 代码模式（模型写代码并在沙箱跑）；我方 `run_command` 已覆盖基本场景。**INCONCLUSIVE（I17）** |
| `mcp.rs`（1,030 行） | MCP 属外围簇，第 4 轮已排到 MCP 专项 |
| `network_approval.rs`（1,473 行） | 与 guardian 系列相关，guardian 已 INCONCLUSIVE（I5） |
| `spec_plan.rs`（1,698 行） | 它是「把 28 个 Handler 组装成工具规格」，依赖全部 Handler 存在。我方先做管线，再做规格 |

---

## 七、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I16** | `apply_patch` 的定位算法（`seek_sequence`）我方是否有 | 实现在独立 crate `codex-apply-patch`，不在 core | 读 `codex:codex-rs/apply-patch/src/seek_sequence.rs:1` | 标 INCONCLUSIVE，下一轮补 |
| **I17** | 是否采纳 `code_mode`（1,797 行） | 它是「模型写代码在沙箱跑」的完整机制，与我方 `run_command` 的定位需判断 | 读 `codex:codex-rs/core/src/tools/code_mode/mod.rs:1` | 标 INCONCLUSIVE，阶段二不做 |
| **I18** | `unified_exec` 7,190 行里「交互式」部分我方是否需要 | 需要 stdin 双向流；我方 `run_command` 是单向 | 读 `unified_exec/` 16 文件 | 标 INCONCLUSIVE，先做非交互部分 |

---

## 八、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 在 `tools.ts` 加执行管线五段（pre-hook / guard / start / execute / finish / post-hook / trace） | 破坏「跳过 post-hook」→ 测试断言 trace 缺记录 |
| **2** | 加 `OrCancel` 概念：工具执行返回可取消句柄 | 破坏「不可取消」→ 测试断言取消后仍有结果落盘 |
| **3** | 加 `ControlToolCallGuard`：控制类工具（sleep/spawn）单独守卫 | 破坏「控制工具无守卫」→ 测试断言控制工具被放行 |
| **4** | 把 `tools-run.ts` 拆成 handler / runtime 两层 | 破坏「handler 直接 spawn」→ 测试断言 runtime 可替换 |

**不含**：`code_mode` / `network_approval` / `spec_plan` / `mcp`。

---

## 九、本轮的技术债记录

本轮读到了大量 codex 的分层设计，但我方实现要**逐步**做。记录欠账：

| 欠账 | 行数量级 | 何时 |
|---|---|---|
| `unified_exec` 交互式执行（stdin 双向） | ~7,000 | 待定（I18） |
| `code_mode` | ~1,800 | 待定（I17） |
| `spec_plan` 工具规格组装 | ~1,700 | 等 Handler 齐了 |
| `parallel.rs` 并行执行 | ~1,200 | 阶段二第 4 步 |
| `network_approval` | ~1,500 | 等 guardian 决策（I5） |

---

## 十、下一轮（第 8 轮）预告

按依赖倒序，第 8 轮做 **K6 钩子与技能**（3,435 行 / 8 文件）。

**为什么现在做 K6**：本轮发现 `registry.rs` 的执行管线**重度依赖 hook_runtime**（`run_pre_tool_use_hooks` / `run_post_tool_use_hooks`）。**K6 是 K1 的依赖。**

**要回答**：
- `hook_runtime` 的 hook 有几种？
- hook 能返回什么（allow/deny/cancel/ask）？
- 我方 `pre-execute.ts` 与它的差距？

**同时补 I16**（`apply-patch` crate 的 `seek_sequence`）。

---

## 十一、本轮核验

`node .loop/fusion/verify-replication.cjs 06` 必须全绿。
