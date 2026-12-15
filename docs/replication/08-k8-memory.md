# 08 · K8 记忆：第 2 轮的低估与真实架构（第 9 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 9 轮
**子系统**：K8 记忆
**性质**：对照补齐 + **修正第 2 轮的重大低估**
**本轮核心结论**：**第 2 轮测出「K8 = 270 行」是严重低估。真实规模 6,883 行（25 倍），且架构是「两阶段管道 + 巩固 Agent」。**

---

## 一、本轮要回答的五个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `agents_md_manager` 是什么？ | 见 §3.1。**指令快照管理，不是记忆** |
| 2 | `memory_usage` 是什么？ | 见 §3.2。**记忆用量指标，52 行** |
| 3 | 我方 6 个 memory 模块里哪些是 codex 没有的？ | 见 §5 |
| 4 | codex 的记忆为什么这么薄（270 行）？ | **★ 因为它不在 core 里，在独立 crate `memories/`（6,883 行）** |
| 5 | （补 I19/I20/I21） | 见 §8 |

---

## 二、★ 修正第 2 轮：K8 真实规模

### 2.1 第 2 轮的错在哪里

第 2 轮的模块清单从 `core/src/lib.rs` 的 `mod` 声明里读，只找到：
- `agents_md_manager`（218 行）
- `memory_usage`（52 行）

**合计 270 行。**

**错误**：这两个都**不是记忆本体**。真正的记忆在**独立 crate** 里，而第 2 轮只扫了 `core/`。

### 2.2 真实的记忆分布（实测）

| 位置 | 文件 | 行数 |
|---|---|---|
| **`memories/write/`** | 24 | **6,212** |
| **`memories/read/`** | 5 | **297** |
| `core/src/agents_md.rs` | 1 | **656** |
| `core/src/agents_md_manager.rs` | 1 | **218** |
| `core/src/memory_usage.rs` | 1 | **52** |
| **合计** | **32** | **7,435** |

**（非测试文件：`memories/` 21 文件 / 3,884 行）**

**第 2 轮报 270 行，实际 7,435 行 —— 低估 27 倍。**

---

## 三、逐函数对齐

### 3.1 `agents_md_manager.rs`（218 行）—— 是指令快照，不是记忆

参考：`codex:codex-rs/core/src/agents_md_manager.rs:1`

原文：

> `//! Resolves global, thread, and repository instructions into one validated snapshot.`
> `//! Refreshes are serialized; the state lock is never held while calling providers.`
> `//! Isolated reviewers can pin a captured repository snapshot without executor discovery.`

**三条重要信息：**

| 事实 | 含义 |
|---|---|
| **三层指令合成**：global / thread / repository | 与第 6 轮 A14「指令分层」对应 |
| **刷新串行化**（`Refreshes are serialized`） | 用 `Semaphore` 保证不并发刷新 |
| **调用 provider 时不持锁**（`the state lock is never held while calling providers`） | ★ 避免锁跨 await |

参考：`codex:codex-rs/core/src/agents_md_manager.rs:23`（`AgentsMdManager`）
参考：`codex:codex-rs/core/src/agents_md_manager.rs:69`（`refresh`）

**★ 第三条是最值得抄的工程细节**：持锁期间不调外部 provider。

**判定：缺**。我方 `identity` 是单层，且没有「快照 + 刷新」概念。

### 3.2 `memory_usage.rs`（52 行）—— 指标，不是记忆

参考：`codex:codex-rs/core/src/memory_usage.rs:9`

```rust
pub(crate) fn emit_metric_for_tool_read(invocation: &ToolInvocation, success: bool) {
    let Some(command) = shell_script_for_invocation(invocation) else { return };
    ...
    for (kind, version) in memories_usage_from_command(&command) {
        invocation.turn.session_telemetry.counter(MEMORIES_USAGE_METRIC, 1, &[...]);
    }
}
```

**它做的是**：从工具调用里认出「这次调用了 memories 命令」，然后发一个指标。

参考：`codex:codex-rs/core/src/memory_usage.rs:5`（`use codex_memories_read::usage::MEMORIES_USAGE_METRIC`）

**判定：缺**。我方没有任何记忆用量统计。

### 3.3 ★★★ 真实架构：两阶段管道 + 巩固 Agent

参考：`codex:codex-rs/memories/write/src/lib.rs:1`

原文：

> `//! This crate owns the startup memory pipeline, file-backed memory artifact helpers, Phase 1 and Phase 2 prompt rendering, extension pruning, and workspace diffing.`

**模块清单（从 `lib.rs` 的 `mod` 声明）：**

```rust
mod control;          // 控制（清空记忆根）
mod extensions;       // 扩展剪枝
mod guard;            // 守卫
mod metrics;          // 指标
mod phase1;           // ★ 阶段一
mod phase1_output;    // 阶段一输出
mod phase2;           // ★ 阶段二
mod prompts;          // 提示词
mod rollout_input;    // rollout 输入
mod runtime;          // 运行时
mod start;            // 启动
mod storage;          // 存储
pub mod workspace;    // 工作区
mod workspace_lock;   // 工作区锁
```

### 3.4 阶段一（`phase1.rs` 821 行）

参考：`codex:codex-rs/memories/write/src/phase1.rs:1`

import 列表暴露职责：

```rust
use crate::build_stage_one_input_message;        // 构建阶段一输入
use crate::metrics::MEMORY_PHASE_ONE_E2E_MS;     // 端到端耗时指标
use crate::phase1_output::StageOneOutput;        // 阶段一输出类型
use crate::phase1_output::output_schema;         // ★ 输出 schema
use crate::rollout_input::sanitize_response_item_for_memories;  // ★ 脱敏
use crate::runtime::StageOneRequestContext;
use codex_rollout::INTERACTIVE_SESSION_SOURCES;   // ★ 只处理交互式会话
```

**阶段一做三件事：**
1. 从 rollout 读历史（只读 `INTERACTIVE_SESSION_SOURCES`）
2. **脱敏**（`sanitize_response_item_for_memories`）
3. 调模型生成 `StageOneOutput`（**有 output_schema，结构化输出**）

### 3.5 阶段二（`phase2.rs` 637 行）—— ★ 启动「巩固 Agent」

参考：`codex:codex-rs/memories/write/src/phase2.rs:1`

import 列表暴露核心：

```rust
use crate::runtime::SpawnedConsolidationAgent;   // ★★★ 启动的巩固 Agent
use crate::prompts::build_consolidation_prompt_for_version;
use crate::workspace::memory_workspace_diff;     // 工作区 diff
use crate::workspace::prepare_memory_workspace;  // 准备工作区
use crate::workspace::validate_consolidation_artifacts_for_version;  // ★ 校验产物
use crate::MemoryWorkspaceLock;                  // ★ 工作区锁
use crate::extensions::prune_old_extension_resources;  // 剪枝
```

**阶段二做的事：**

```text
① 准备 memory workspace（独立目录）
② 拿 workspace 锁（MemoryWorkspaceLock）
③ 启动一个【巩固 Agent】（SpawnedConsolidationAgent）
④ 巩固 Agent 在 workspace 里读原始记忆、写巩固后的记忆
⑤ 校验产物（validate_consolidation_artifacts_for_version）
⑥ 算 workspace diff（memory_workspace_diff）
⑦ 写回（write_workspace_diff）
⑧ 剪枝旧扩展资源（prune_old_extension_resources）
```

**★★★★★ 最重要的发现：记忆巩固是「另一个 Agent 在独立工作区里干的活」。**

**不是我方那种「一个函数遍历记忆做衰减」。**

### 3.6 `memories/read/src/citations.rs`（86 行）—— ★ 引用

参考：`codex:codex-rs/memories/read/src/citations.rs:1`

**记忆读取时要带「引用」** —— 说明记忆条目要能溯源到原始记录。

**判定：缺**。我方 `memory-ledger.ts` 有账本，但**没有引用/溯源机制**。

---

## 四、三方对照

| 维度 | codex | easyCode | 我方 |
|---|---|---|---|
| 记忆位置 | **独立 crate `memories/`** | 同 codex（33 文件 / 6,400 行） | 6 个模块在 `local/src` |
| 规模（非测试） | **3,884 行** | 未测非测试 | **约 2,900 行** |
| 架构 | **两阶段管道 + 巩固 Agent** | 同 | 账本 + 抽取 + 巩固 + 衰减 + 睡眠 |
| 引用/溯源 | ✅ `citations.rs` | ✅ | ❌ |
| 脱敏 | ✅ `sanitize_response_item_for_memories` | ✅ | ❌ |
| 工作区隔离 | ✅ `MemoryWorkspaceLock` + diff | ✅ | ❌ |
| 产物校验 | ✅ `validate_consolidation_artifacts_for_version` | ✅ | ❌ |
| 剪枝 | ✅ `extensions/prune.rs` | ✅ | ❌ |
| 用量指标 | ✅ `memory_usage.rs` | ✅ | ❌ |
| **资历派生** | ❌ | ❌ | **✅ 我方独有** |
| **记忆衰减/睡眠** | ⚠️ 在 `write/` 里（`prune`） | ⚠️ | **✅ 我方有独立模块** |

**〔★★★★ 关键判断〕**

**我方并不比 codex 厚** —— 我方 2,900 行 vs codex 3,884 行（非测试）。

**第 2 轮说「我方厚 10 倍」是错的**，因为第 2 轮只数了 core 里的 270 行。

**我方真正独有的只有两样：**
1. **资历派生**（`consolidationLevel`，判据 7）
2. **记忆衰减/睡眠**（独立模块）

---

## 五、我方独有 vs codex 独有

### 5.1 我方独有（codex 没有）

| 能力 | 我方实现 | 判据 |
|---|---|---|
| **资历派生**（`consolidationLevel` 从记忆算） | `memory-decay.ts` | **判据 7** |
| **睡眠机制**（`shouldSleep` / `runSleep`） | `memory-sleep.ts` | — |
| **记忆账本**（append-only ledger） | `memory-ledger.ts` 910 行 | 判据 6 |

### 5.2 codex 独有（我方没有）

| 能力 | 参考 | 价值 |
|---|---|---|
| **★ 两阶段管道**（阶段一脱敏生成 → 阶段二巩固） | `memories/write/src/phase1.rs:1` | 结构化、可校验 |
| **★ 巩固 Agent**（记忆巩固由另一个 Agent 干） | `memories/write/src/phase2.rs:1` | 与「Agent 协作」一致 |
| **★ 引用/溯源**（`citations.rs`） | `memories/read/src/citations.rs:1` | 记忆可追溯 |
| **脱敏**（`sanitize_response_item_for_memories`） | `memories/write/src/phase1.rs:8` | 隐私 |
| **工作区隔离 + diff** | `memories/write/src/workspace.rs:1` | 可回滚 |
| **产物校验** | `memories/write/src/phase2.rs:14` | 防脏数据 |
| **指令三层快照** | `core/src/agents_md_manager.rs:1` | 与 A14 对应 |
| **用量指标** | `core/src/memory_usage.rs:9` | 可观测 |

---

## 六、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 | 理由 |
|---|---|---|---|---|
| **A28** | ★ **两阶段记忆管道**：阶段一脱敏生成结构化输出，阶段二巩固 | `codex:codex-rs/memories/write/src/phase1.rs:1` | 6 + 7 | 结构化、可校验，比我方单函数衰减更可靠 |
| **A29** | ★ **巩固由独立 Agent 在独立工作区干** | `codex:codex-rs/memories/write/src/phase2.rs:1` | 1（同构） | 巩固 Agent 也是参与者，与判据 1 一致 |
| **A30** | **记忆引用/溯源**（`citations`） | `codex:codex-rs/memories/read/src/citations.rs:1` | 6（留痕） | 记忆必须可追溯 |
| **A31** | **脱敏**（`sanitize_response_item_for_memories`） | `codex:codex-rs/memories/write/src/phase1.rs:8` | — | 隐私 |
| **A32** | **指令快照：三层合成 + 刷新串行化 + 持锁不调 provider** | `codex:codex-rs/core/src/agents_md_manager.rs:1` | 5 | 第三条是工程细节，值得抄 |
| **A33** | **记忆产物校验** | `codex:codex-rs/memories/write/src/phase2.rs:14` | 8（幂等） | 防脏数据 |

---

## 七、不采纳及理由

| 不采纳 | 理由 |
|---|---|
| memory workspace 的 symlink 机制（`remove_memory_symlinks`） | Windows 上 symlink 需特权；我方用目录复制 |
| `extensions/prune.rs`（扩展剪枝） | 依赖「扩展资源」概念，我方还没有 |
| 多版本记忆（`for_version` 系列） | 我方还不需要版本迁移 |

---

## 八、补 I19 / I20 / I21

### I19（外部命令 hook）—— **本轮不补**

原因：需要先做 K6 阶段二，才有 hook 点。**保持 INCONCLUSIVE。**

### I20（`apply_patch` 定位算法）—— **本轮部分补**

已确认 `memories` 不涉及。留待 K1 阶段二。

### I21（`skills` 调用链）—— **本轮不补**

留待 K6 阶段二。

---

## 九、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I22** | easyCode 的 memories 非测试行数 | 只测了 codex | 测 easyCode 的 `memories/` | 下一轮补 |
| **I23** | 我方 `memory-decay.ts` 的衰减算法与 codex `prune` 的差异 | 未逐行读两侧 | 读两个实现 | 阶段二做 A28 时补 |
| **I24** | 巩固 Agent 的成本（每次巩固一次模型调用） | 未实测 | 需要真实跑一次巩固 | 阶段二实测 |

---

## 十、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 加记忆引用（`citations`）：每条记忆记来源 seq | 破坏「不记来源」→ 测试断言引用缺失 |
| **2** | 加脱敏：写入前过滤敏感字段 | 破坏「不脱敏」→ 测试断言敏感值落盘 |
| **3** | 加两阶段：阶段一产出结构化 `StageOneOutput` | 破坏「无 schema」→ 测试断言非法输出被拒 |
| **4** | 加巩固 Agent：独立工作区 + 锁 + 产物校验 | 破坏「不校验产物」→ 测试断言脏数据落盘 |
| **5** | 加指令三层快照（与 A14 合并实施） | 破坏「持锁调 provider」→ 测试断言死锁 |

**不含**：symlink、扩展剪枝、多版本记忆。

---

## 十一、下一轮（第 10 轮）预告

**阶段一的八簇已覆盖 7 个（K7/K5/K3/K4/K1/K6/K8），只剩 K2 配置与环境（38,601 行）。**

但按 LOOP.md 的顺序，K2 是**最后做**（配置依赖全部功能）。

**所以第 10 轮应该补「外围三簇」里还没做的：`api` / `protocol` / `mcp`。**

这三个是三家共识（第 2 轮测出「三方都有」只有 5 个），且我方零覆盖。

**第 10 轮：`api` + `protocol`**（codex 35,327 + easyCode 33,083 + dsh 73,625）。

---

## 十二、本轮核验

`node .loop/fusion/verify-replication.cjs 08` 必须全绿。
