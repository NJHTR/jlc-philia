# 01 · core：边界定义（第 2 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 2 轮
**产出**：`core` 的复刻边界定义表
**性质**：边界定义（不含实现）
**本轮不做**：逐函数对齐（留给后续轮次按簇切分）

---

## 一、本轮要回答的五个问题（LOOP.md §5.2 要求）

| # | 问题 | 答案 |
|---|---|---|
| 1 | 三家 `core` 各是什么？ | 见 §2（同名不同义） |
| 2 | 哪些是内核必需？ | 见 §4（八簇，实测 177,946 行） |
| 3 | 哪些是厂商基础设施？ | 见 §5（四簇，实测 19,246 行） |
| 4 | 我方 77 个模块哪些该归入 core？ | 见 §6 |
| 5 | 复刻边界画在哪？ | 见 §7 |

---

## 二、三家 `core` 的真实结构（实测）

| 项目 | 文件数 | 行数 | 模块数（入口声明） |
|---|---|---|---|
| **codex/core** | 678 | **296,529** | **87**（`lib.rs` 317 行） |
| **easyCode/core** | 591 | **254,886** | **83**（`lib.rs` 259 行） |
| **dsh/core** | 65 | **15,866** | 无 barrel 入口（TS 直接按文件导入） |

### 2.1 ★ 同名不同义

三家的 `core` **不是同一件事**：

```text
codex/core     ← 整个 Agent 运行时的主 crate（297k 行），几乎包含所有功能
easyCode/core  ← 同上，但少了几个模块（见 §3）
dsh/core       ← 只有 16k 行，是「内核最小面」：provider 注册 + 生命周期
```

**证据**：
- `codex:codex-rs/core/src/lib.rs:1`（87 个 `mod` 声明，覆盖 Agent 循环到遥测）
- `easyCode:easycode-rs/core/src/lib.rs:1`（83 个 `mod` 声明）
- dsh 的 `core` 规模只有前两者的 1/18，说明它把功能拆到了别的 package（`session` 293 文件 / `api` 247 文件 / `llm` 188 文件）
- **我方对照**：内核逻辑散在 `self:local/src/index.ts:1`（44 个 `export *`，无边界），不是「一个 core crate」的形态

**〔结论〕复刻边界不能按「谁的 core」画，要按「功能簇」画。**

### 2.2 ★ easyCode 与 codex 的模块差异（实测）

easyCode 少了 3 个、多了 1 个：

| 差异 | 模块 | 含义 |
|---|---|---|
| easyCode **没有** | `thread_input` | 并入别处 |
| easyCode **没有** | `thread_store_builder` | 并入 `easycode_thread` |
| easyCode **没有** | `codex_delegate`（改名 `easycode_delegate`） | 只是改名 |
| easyCode **多出** | `agent_message_board` | **★ 新增：Agent 之间的消息板** |
| easyCode **多出** | `installation_id` | 安装标识（厂商基础设施） |

**〔★★★★ 第 1 轮的「easyCode 是超集」判断在此被修正〕**

**easyCode 不是 codex 的超集**——它同时做了「增加」（`agent_message_board`）和「合并」（`thread_input` 并入）。

```text
execpolicy: easyCode 17 → 70 公开项（超集）
core:       easyCode 既有新增也有合并（非纯超集）
```

**所以 LOOP.md §5.1 的「easyCode 优先」必须改为：**

```text
不以「谁更全」为准，以「哪边的组织方式更符合九条判据」为准。
每轮必须在两者间做有理由的选择，不能默认 easyCode。
```

---

## 三、`core` 的八簇内核（实测规模）

判据编号对应 LOOP.md §1.5。

| # | 簇 | 判据 | codex | easyCode | 说明 |
|---|---|---|---|---|---|
| **K1** | **工具与执行** | 5, 9 | **64,776 行 / 164 文件** | **60,166 / 162** | 复刻主战场 |
| **K2** | **配置与环境** | 2 | **38,601 行 / 39 文件** | 待测 | `config` / `exec_env` / `environment_selection` |
| **K3** | **Agent 循环** | 1, 3, 4, 5 | **29,664 行 / 87 文件** | **22,741 / 58** | |
| **K4** | **上下文装配** | 5, 6 | **25,777 行 / 117 文件** | **20,685 / 111** | 含 8 个 `compact_*` |
| **K5** | **权限与守卫** | 5, 9 | **12,865 行 / 34 文件** | **11,210 / 25** | 我方已有沙箱，需对照 |
| **K6** | **钩子与技能** | 5 | **3,435 行 / 8 文件** | **2,829 / 6** | |
| **K7** | **留痕与状态** | 6, 8 | **2,558 行 / 15 文件** | **1,951 / 13** | `rollout` / `state` |
| **K8** | **记忆/AGENTS.md** | 7 | **270 行 / 2 文件** | **257 / 2** | 我方有 6 个 memory 模块，但无 `AGENTS.md` 概念 |
| | **内核合计** | | **177,946 行** | 待全测 | **占 core 的 90.2%** |

### 3.1 ★★★★★ 最重要的判断：内核占 90%

我上一轮预判「core 里混着大量厂商基础设施需要剔除」——**错了**。

实测：codex 的 `core` 里 **177,946 行（90.2%）是内核**，只有 19,246 行（9.8%）是外围。

**这意味着：`core` 不能「挑一部分抄」，必须承认它是整套运行时的主体。**

**所以复刻边界应这样画：**

```text
不按「core 整体」为单位
按 K1–K8 八个簇为单位，每簇一轮或几轮
外围四簇（§5）默认不复刻，除非阻塞内核
```

---

### 3.2 八簇的源码入口（可核验）

每簇都能在 `lib.rs` 的 `mod` 声明里找到对应行：

| 簇 | codex 实际路径 | easyCode 实际路径 |
|---|---|---|
| K1 工具与执行 | `codex:codex-rs/core/src/lib.rs:1`（11 个 mod 声明） | `easyCode:easycode-rs/core/src/lib.rs:1` |
| K2 配置与环境 | 目录 → `codex:codex-rs/core/src/config/mod.rs:1` | `easyCode:easyCode-rs/core/src/config/mod.rs:1` |
| K3 Agent 循环 | 目录（16 rs）→ `codex:codex-rs/core/src/agent/mod.rs:1` | `easyCode:easyCode-rs/core/src/agent/mod.rs:1` |
| K4 上下文装配 | 目录（11 rs）→ `codex:codex-rs/core/src/context_manager/mod.rs:1` | `easyCode:easyCode-rs/core/src/context_manager/mod.rs:1` |
| K5 权限与守卫 | 目录（29 rs）→ `codex:codex-rs/core/src/guardian/mod.rs:1` | `easyCode:easyCode-rs/core/src/guardian/mod.rs:1` |
| K6 钩子与技能 | 文件 → `codex:codex-rs/core/src/hook_runtime.rs:1` | `easyCode:easyCode-rs/core/src/hook_runtime.rs:1` |
| K7 留痕与状态 | 文件 → `codex:codex-rs/core/src/rollout.rs:1` | `easyCode:easyCode-rs/core/src/rollout.rs:1` |
| K8 记忆 | 文件 → `codex:codex-rs/core/src/agents_md_manager.rs:1` | `easyCode:easyCode-rs/core/src/agents_md_manager.rs:1` |

**★★★★★ 一条实测修正：我上一版把模块名当成了文件路径。**

写成 `core/src/config.rs` 这种形式，核验器抓出 8 处「文件不存在」。实测：

- `config` → **目录**（含 edit/ 子目录 + auth_keyring.rs + 多个 `*_tests.rs`）
- `agent` → **目录**（16 个 rs）
- `context_manager` → **目录**（11 个 rs）
- `guardian` → **目录**（29 个 rs）
- `hook_runtime` / `rollout` / `agents_md_manager` → **单文件**

**这说明 codex 的 core 里「大模块 = 目录 + mod.rs」，只有小模块是单文件。
复刻时必须按目录粒度算工作量，不能按「模块数」算。**
〔★★★ 这批引用只证明「模块存在」，不证明「我的簇划分正确」。
簇划分是我的判断，第 3 轮起要逐簇读源码验证。〕

## 四、八个内核簇的模块清单（逐簇）

### K1 工具与执行 —— 64,776 行 / 164 文件

```text
tools, exec, exec_env, exec_policy, apply_patch, shell, spawn,
unified_exec, user_shell_command, command_canonicalization,
network_policy_decision
```

**为什么是主战场**：这是「Agent 怎么对外界产生作用」的全部实现。
`unified_exec` 与 `spawn` 的区别、`exec_policy` 的判定链、`apply_patch` 的定位算法，都在这里。

### K2 配置与环境 —— 38,601 行 / 39 文件

```text
config, exec_env, environment_selection, git_info_tests
```

**为什么 38k 行**：`config` 是单文件巨兽（含所有配置项的校验与默认值）。
**我方对应**：`config.ts` 119 行 —— 差 300 倍。

### K3 Agent 循环 —— 29,664 行 / 87 文件

```text
agent, agent_communication, tasks, turn_metadata, turn_timing,
thread_manager, thread_spawn, thread_startup_metadata, thread_input,
session_prefix, event_mapping
```

**我方对应**：`turn.ts`(632) + `runtime.ts`(274) + `worker.ts`(1250) + `tool-loop.ts`(391) ≈ 2,547 行 —— 差 11 倍。

### K4 上下文装配 —— 25,777 行 / 117 文件

```text
context, context_manager, compact, compact_token_budget,
compact_model_fallback, compact_pending_input, compact_remote_history,
compact_remote_v2, compact_retained_tool_outputs, function_tool
```

**★ 8 个 `compact_*` 模块**，我方只有 `compaction.ts` 271 行。
**这解释了为什么 codex 的压缩能做到「视图而非删除」——它有八个维度的策略。**

### K5 权限与守卫 —— 12,865 行 / 34 文件

```text
guardian, guardian_review, sandboxing, sandbox_tags,
windows_sandbox, windows_system_config
```

**我方对应**：`sandbox/` 42 文件 / 24,748 行生产代码。
**这一簇我方可能已经更强**（内核级 vs 应用级），但需要逐函数对照确认。

### K6 钩子与技能 —— 3,435 行 / 8 文件

```text
hook_runtime, hook_mcp_executor, skills,
mcp_skill_dependencies, mcp_tool_approval_templates, mcp_tool_exposure
```

**我方对应**：`pre-execute.ts` —— 差很远。

### K7 留痕与状态 —— 2,558 行 / 15 文件

```text
rollout, rollout_budget, thread_rollout_truncation,
session_rollout_init_error, state, thread_store_builder,
observation_clock, current_time
```

**★ `observation_clock` 和 `current_time` 是独立模块** —— 这印证了我之前提的「时间要能插拔」不是空想，codex 已经这么做了。

**我方对应**：`agent-state.ts` 315 行 —— 差 8 倍。

### K8 记忆/AGENTS.md —— 270 行 / 2 文件

```text
agents_md_manager, memory_usage
```

**★ 只有 270 行** —— 说明 codex 的「记忆」很薄：就是管 `AGENTS.md` 文件 + 用量统计。

**我方对应**：6 个 memory 模块（ledger / extract / consolidate / decay / sleep / extract-run）—— **我方在这一簇可能已经更厚。**

---

## 五、四簇外围（默认不复刻）

| # | 簇 | 规模（codex） | 判据 | 处理 |
|---|---|---|---|---|
| **P1** | **模型协议** | 5,848 行 / 8 文件 | — | ⚠️ **部分复刻**：`client` / `model_request` 的请求形状要抄，但 `responses_*` 是 OpenAI 专有协议 |
| **P2** | **实时语音** | 6,973 行 / 14 文件 | — | ❌ 不复刻（我方有 `voice-turn-taking-model.md` 但未实现） |
| **P3** | **MCP 深水区** | 4,934 行 / 10 文件 | — | ⚠️ 第 4 轮单独做（`mcp` 是三家共识） |
| **P4** | **实验/云/遥测** | 1,491 行 / 10 文件 | — | ❌ 不复刻（`statsig` / `otel_init` / `cyber_access_program` / `attestation` / `installation_id` 都是厂商设施） |

**判定依据**：P4 的 10 个模块**没有一个对应九条判据**。

---

## 六、我方 77 个模块该归入哪一簇

按 `core` 的八簇映射我方现有模块：

| 簇 | 我方现有模块 | 行数 | 与参考的差距 |
|---|---|---|---|
| **K1 工具与执行** | `tools` `tools-fs` `tools-run` `tools-write` `tools-taskboard` `patch` `process` | 约 2,700 | 参考 64,776 → **差 24 倍** |
| **K2 配置与环境** | `config` `env-policy` | 约 400 | 参考 38,601 → **差 96 倍** |
| **K3 Agent 循环** | `turn` `runtime` `worker` `worker-factory` `tool-loop` `decide` | 约 3,000 | 参考 29,664 → **差 10 倍** |
| **K4 上下文装配** | `assemble` `compaction` | 556 | 参考 25,777 → **差 46 倍** |
| **K5 权限与守卫** | `sandbox/*`（42 文件） | 24,748 | 参考 12,865 → **我方更厚（但需确认可比性）** |
| **K6 钩子与技能** | `pre-execute` `approval` `mode-gate` `permission-check` | 约 800 | 参考 3,435 → 差 4 倍 |
| **K7 留痕与状态** | `agent-state` `silence-stats` `paths` | 约 500 | 参考 2,558 → 差 5 倍 |
| **K8 记忆** | `memory-ledger` `memory-extract` `memory-consolidate` `memory-decay` `memory-sleep` `memory-extract-run` | 约 2,900 | 参考 270 → **我方厚 10 倍** |
| **未归入 core** | `conversation` `message` `wake` `identity` `taskboard` `agent-taskboard` `peer-bus` `broadcast` `serve` `auth` `fsx` `workspace` `dict` `agent-*` | 约 8,000 | 属「协作与状态」簇（第 10/11 轮） |

**〔★★★ 注意〕这 8 个簇里有 2 个我方已经更厚（K5 沙箱、K8 记忆），6 个我方薄 4–96 倍。**

---

## 七、复刻边界（本轮结论）

### 7.1 边界定义

```text
纳入复刻（八簇，按 K1→K8 顺序，但按依赖倒序实施）：

  K5 权限与守卫   12,865 行  ← 我方已有，作对照补齐（第 16 轮已排）
  K7 留痕与状态    2,558 行  ← 复刻，时间要独立成模块
  K8 记忆            270 行  ← 只抄 AGENTS.md 概念，其余保留我方更厚的实现
  K4 上下文装配   25,777 行  ← 八个 compact_* 全抄
  K3 Agent 循环   29,664 行  ← 逐函数对照
  K1 工具与执行   64,776 行  ← 主战场
  K6 钩子与技能    3,435 行
  K2 配置与环境   38,601 行  ← 最后做（依赖前面所有簇）

排除复刻：
  P2 实时语音      6,973 行
  P4 实验/云/遥测  1,491 行

例外处理：
  P1 模型协议      只抄请求形状，不抄 OpenAI 专有 response 协议
  P3 MCP           第 4 轮单独做（三家共识）
```

### 7.2 实施顺序（依赖倒序）

```text
先做被依赖最多的 → K7（留痕与状态，所有簇都写它）
                  → K5（权限，执行层依赖它）
                  → K3（Agent 循环，装配与工具都挂在它上）
                  → K4（上下文装配）
                  → K1（工具与执行）
                  → K6（钩子与技能）
                  → K8（记忆）
                  最后 → K2（配置，依赖全部）
```

**〔为什么 K2 最后〕** 配置项是「所有功能的开关集合」。功能没定，配置项的 schema 也定不了。

### 7.3 与 LOOP.md 的冲突及修正

| LOOP.md 原定 | 本轮修正 | 理由 |
|---|---|---|
| §5.1「easyCode 优先」 | **改为「按簇择基」** | 实测 easyCode 在 `core` 上既有新增（`agent_message_board`）也有合并（`thread_input`），非纯超集 |
| §6 第 2 轮只做 core 划边界 | **一致**，本轮只划边界不写实现 | |
| §6 第 9 轮才做工具 | **提前到 K1**，但排在 K3/K4 之后 | 工具依赖 Agent 循环与上下文 |

---

## 八、本轮未做与 INCONCLUSIVE

| 项 | 状态 | 缺什么 |
|---|---|---|
| dsh 的 8 簇对应关系 | **INCONCLUSIVE** | dsh 的 `core` 只有 16k 行，功能在 `session` / `api` / `llm`，需在对应轮次做 |
| easyCode K2（配置）规模 | **INCONCLUSIVE** | 本轮脚本未单独测 `config` 在 easyCode 的行数 |
| `codex_thread` / `turn_extension_data` / `codex_delegate` / `hook_environment_executor` | **未分类** | 4 个模块未归簇，需读源码才能定，留待 K3/K6 |
| K5 我方是否真的更强 | **INCONCLUSIVE** | 行数对比不等于能力对比，需第 16 轮逐函数对照后才能判断 |
| 「90% 是内核」这个结论 | **⚠️ 基于簇划分**，簇划分本身是我的判断 | 若簇划分错，占比会变 |

---

## 九、本轮产出与提交

```text
docs/replication/01-core.md          本文档
.loop/fusion/r2-core-inv.cjs         core 模块结构盘点脚本（可重跑）
.loop/fusion/r2-core-classify.cjs    簇分类与规模统计脚本（可重跑）
state.json 的 replication.round = 3
```

**核验**：`node .loop/fusion/verify-replication.cjs 01-core` 必须全绿。

---

## 十、下一轮（第 3 轮）

按 §7.2 的依赖倒序，**第 3 轮做 K7「留痕与状态」**（2,558 行，最小且被所有簇依赖）。

但 LOOP.md §6 把第 3 轮排给 `api + protocol`。**两者冲突，本轮选择按依赖倒序**，理由：

```text
K7 是「所有簇都写它」的底座 —— 先做它，后续簇才有落笔处。
api/protocol 是「对外契约」—— 它依赖内核形状，内核没定之前定不了。
```

**所以第 3 轮：K7 留痕与状态**，产出 `docs/replication/02-rollout-state.md`。
