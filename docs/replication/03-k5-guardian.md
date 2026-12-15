# 03 · K5 权限与守卫：对照补齐（第 4 轮）

**日期**：2026-12-15
**阶段**：阶段一 · 设计 loop · 第 4 轮
**子系统**：K5 权限与守卫（codex 12,865 行 / easyCode 11,210 行 / 我方 24,748 行）
**性质**：**对照补齐**（非从零复刻）
**本轮核心结论**：**K5 里有两件事，我方只做了第一件。**

---

## 一、本轮要回答的四个问题

| # | 问题 | 答案 |
|---|---|---|
| 1 | `guardian` 与 `guardian_review` 的职责划分？我方有吗？ | 见 §3。**guardian = 用模型审查模型的隔离同步审查器**，我方完全没有 |
| 2 | `sandboxing` 的三档策略与我方一致吗？ | 见 §4.1。**语义一致，实现路径不同** |
| 3 | `windows_sandbox` 与我方关系？ | 见 §4.3。**同源（我方基于 codex 的 windows-sandbox-rs），我方更厚** |
| 4 | 我方哪些能力 codex 没有？ | 见 §5。**6 项我方独有** |

---

## 二、K5 六模块的真实形态（实测）

| 模块 | codex | easyCode | 形态 |
|---|---|---|---|
| **`guardian`** | **dir 29 文件 / 11,766 行** | dir 20 文件 / 10,309 行 | ★ 审查器主体 |
| `guardian_review` | 116 行 | **9 行** | 薄 wrapper |
| `sandboxing` | dir 1 文件 / 322 行 | 221 行 | 沙箱请求准备 |
| `sandbox_tags` | 115 行 | 115 行 | 诊断标签 |
| `windows_sandbox` | 510 行 | 520 行 | Windows 沙箱选择 |
| `windows_system_config` | 36 行 | 36 行 | 系统配置 |
| **合计** | **12,865 行** | **11,210 行** | |

**〔★★★★ 关键观察〕`guardian` 占了 K5 的 91%（11,766 / 12,865）。**
**K5 的主体不是沙箱，是审查器。**

---

## 三、★ `guardian` 是什么：用模型审查模型

参考：`codex:codex-rs/core/src/guardian/mod.rs:1`

原文（第一行注释）：

> `//! Hosts approval decisions and the isolated synchronous reviewer.`
> `//! The extension chooses policy and evidence; core enforces permissions and mandatory review requirements.`

**翻译**：承载审批决策与**隔离的同步审查器**。扩展层选择策略与证据；内核强制权限与**强制审查要求**。

### 3.1 29 个文件的职责分解

| 文件 | 职责 |
|---|---|
| `approval_request.rs` | 审批请求 |
| `attached_review.rs` | 附着的审查 |
| `coverage.rs` | 覆盖面 |
| `decision.rs` | 判定 |
| `inference.rs` | 推断（`GuardianInferenceContext` / `GuardianReviewerInference`） |
| `input_budget.rs` | 输入预算（含 `PendingReviewContext`） |
| `permissions.rs` | 权限（`for_tool`） |
| `prompt.rs` | 审查用提示词 |
| `recorded_tool_call.rs` | 记录的工具调用（`review_tool_call`） |
| `request_budget.rs` | 请求预算（`ExhaustedReviewBudget`） |
| `response_resampling.rs` | **响应重采样** |
| `review.rs` / `review_session*.rs`（6 个） | 审查会话 |
| `reviewer_config.rs` | 审查器配置（`guardian_policy_model` / `resolve_review_model`） |
| `routing.rs` | 路由（`ParentResponse` / `PendingReviewRouting`） |
| `runtime.rs` | 运行时 |
| `score_authorization.rs` | **打分授权**（`ScoreAuthorization` / `ServingAssessment`） |

### 3.2 这不是 ACL 沙箱，是「第二个模型当审查员」

```text
主模型想做一个动作
  → guardian 把「工具调用 + 上下文」打包
  → 送给另一个模型（reviewer）审查
  → reviewer 输出判定（allow / deny / 打分）
  → 内核据此决定放不放行
```

**证据**：
- `inference.rs` 有 `GuardianReviewerInference`（审查器推断）
- `reviewer_config.rs` 有 `resolve_review_model`（**解析审查模型**——说明审查用的是模型）
- `score_authorization.rs` 有 `ServingAssessment`（服务评估）
- `response_resampling.rs`（重采样——不确定时多试几次）

### 3.3 ★ 我方完全没有这一层

实测关键词覆盖：`reviewer` / `guardian` / `review_session` / `coverage` / `budget` / `resampling` —— **全部 ❌**。

**但要注意**：我方并不是没有「审查」，而是审查是**静态规则**（`permission-check.ts` / `mode-gate.ts` / `approval.ts`），不是**模型审查**。

**这是两种不同的安全哲学：**

| | 静态规则（我方） | 模型审查（codex） |
|---|---|---|
| 判断依据 | 代码里的规则 | 另一个模型的判断 |
| 覆盖面 | 只能覆盖写过的规则 | 能判「没写过的规则」 |
| 可预测性 | 高（确定性） | 低（模型会变） |
| 成本 | 零 | 每次审查一次模型调用 |
| 可审计 | 规则本身可审计 | 审查过程需要留痕 |

**〔★★★★★ 这直接关系到判据 5「结构约束形状，不约束结论」】**

模型审查**恰恰是「按内容改判」**——它根据工具调用的语义内容决定放不放行。

**所以：我方是否该采纳 guardian，是一个判据冲突问题，不是能力问题。**

---

## 四、逐函数对齐（可对照的部分）

### 4.1 `sandboxing/mod.rs` —— 语义一致，实现路径不同

参考：`codex:codex-rs/core/src/sandboxing/mod.rs:1`

职责（原文）：**「Core keeps the prepared sandbox request with its execution options until the local launcher takes ownership.」**

即：**core 只负责「准备沙箱请求」，真正的启动由 launcher 接管。**

**这与 `codex_sandboxing::SandboxManager` 的分工一致** —— core 不执行沙箱，只准备请求。

**我方对应**：`sandbox-seam.ts` 的 `confine(argv, policy) → 新 argv` —— **也是「只包装不执行」**。

**判定：同**（语义层面）。
区别：codex 在 Rust 内分 crate（`core` → `codex-sandboxing`）；我方跨语言（TS `sandbox-seam` → Rust exe）。

### 4.2 `sandbox_tags.rs` —— 我方缺失，且有一句关键约束

参考：`codex:codex-rs/core/src/sandbox_tags.rs:1`

原文：

> `//! Captures configuration-derived sandbox labels and writes them to diagnostics.`
> `//! Labels never inspect the filesystem and must not be used for authorization.`

**这是「诊断标签不得用于授权」的显式约束。**

参考：`codex:codex-rs/core/src/sandbox_tags.rs:13`（`SandboxTags` 结构 + 同样的警告注释）

**为什么重要**：标签是从配置派生的（`profile` / `cwd` / `windows_sandbox_selection`），**不查文件系统**。
如果用标签做授权判断，就是「用配置冒充事实」。

**我方对应**：无。我方 `sandbox-mode.ts` 有模式，但没有「诊断标签」这个概念。

**判定：缺**。但**这是一条「不该做什么」的约束，比功能更值得抄**。

### 4.3 `windows_sandbox.rs`（510 行）—— 与我方同源

参考：`codex:codex-rs/core/src/windows_sandbox.rs:1`

我方 `hide_users_win.rs` 的注释里有 `codex hide_...` 引用，说明**我方是基于 codex 的 `windows-sandbox-rs` 实现的**。

**判定：同源，我方更厚**（我方 `sandbox/src` 42 文件 / 24,748 行 vs codex core 内 510 行 —— 但 codex 的实现在独立 crate `windows-sandbox-rs`，不在 core）。

**〔INCONCLUSIVE〕** 需要测 `codex:codex-rs/windows-sandbox-rs` 的规模才能公平比较。

### 4.4 `guardian_review.rs` —— 薄 wrapper

codex 116 行 / easyCode 9 行。

**easyCode 把它压到 9 行**，说明它只是转发。**判定：不需要单独复刻**。

---

## 五、★ 我方独有的六项能力（codex K5 没有）

实测我方 `sandbox/src` 里有、而 codex core 的 K5 六模块里没有的：

| # | 我方能力 | 我方文件 | codex K5 对应 |
|---|---|---|---|
| **O1** | **进程树快照与深层优先 kill** | `self:sandbox/src/process_tree.rs:1` | 无（在别处） |
| **O2** | **退出码语义分类**（125/126 + stderr 前缀） | `self:sandbox/src/exit_code.rs:1` | 无 |
| **O3** | **Windows 命令行引号三规则** | `self:sandbox/src/win_quote.rs:1` | 无 |
| **O4** | **私有桌面 / 窗口站隔离**（P3） | `self:sandbox/src/desktop.rs:1` | 无 |
| **O5** | **控制台事件处理**（stdio 接管） | `self:sandbox/src/console.rs:1` | 无 |
| **O6** | **隐藏沙箱账号与 profile**（I5） | `self:sandbox/src/hide_users.rs:1` | 无 |

**〔结论〕我方在「OS 级隔离的实现深度」上是更厚的，codex 把这类能力放在独立 crate 里（如 `windows-sandbox-rs`、`process-hardening`）。**

---

## 六、三分法判定（本轮核心产出）

### ① 我方有，但没有对应测试

| 项 | 说明 |
|---|---|
| **暂无** | 我方沙箱 1,270 测试全过，83 个破坏验证全复核 —— 这一栏为空，是上一阶段的成果 |

### ② 我方有，逻辑与参考不同，不知谁对

| 项 | 我方 | codex | 差异 | 判定 |
|---|---|---|---|---|
| **sandboxing 分工** | TS `sandbox-seam` 包 argv，Rust exe 执行 | Rust `core` 准备请求，`codex-sandboxing` 执行 | **跨语言 vs 同语言** | 我方跨语言是**架构选择**，不是错误 |
| **三档权限** | `read-only` / `workspace-write` / `danger-full-access` | 同名三档 | **一致** | 无冲突 |

### ③ 我方完全没有

| 项 | codex 规模 | 是否采纳 | 理由 |
|---|---|---|---|
| **★ `guardian` 审查器（模型审查模型）** | **11,766 行** | **⚠️ 判据冲突，见 §7** | 判据 5 说「不按内容改判」，模型审查正是按内容改判 |
| `sandbox_tags`（诊断标签） | 115 行 | **✅ 采纳「不得用于授权」的约束** | 这是一条防止误用的硬约束 |
| `response_resampling` | 在 guardian 内 | ❌ 不采纳 | 属于模型审查的配套 |
| `score_authorization` | 在 guardian 内 | ❌ 不采纳 | 同上 |
| `input_budget` / `request_budget`（审查预算） | 在 guardian 内 | ❌ 不采纳 | 同上 |

---

## 七、★ 判据冲突：guardian 与判据 5 矛盾，如何处理

### 7.1 冲突在哪

**判据 5**：结构约束形状，不约束结论 —— 校验动作类型、必填字段、权限；**不根据内容改判**。

**guardian**：把工具调用连同上下文送给另一个模型，**由它判断这个动作该不该放行**。

这**就是按内容改判**。

### 7.2 但它不必然违反判据 —— 关键在「谁承担后果」

| 情形 | 是否违反判据 5 |
|---|---|
| 运行时**擅自**改判模型的动作（如把 SPEAK 改成 WATCH） | **违反** —— 运行时成了第二个决策者 |
| **独立的审查器**给出 allow/deny，且**判定过程留痕** | **不违反** —— 它不是「改判」，是「另一次决策，且可见」 |

**区别**：
- 改判 = 静默篡改主模型的意图
- 审查 = 一个独立的、留痕的、可申诉的决策

**〔我方判据 5 的原意（`turn.ts:6` 注释）〕**：「一旦运行时开始改判，它就变成第二个决策者，而它比模型笨得多。」

**guardian 不是「比模型笨的运行时」，它是「另一个模型」。** 所以原意并不排斥它。

### 7.3 但仍有一个真问题：可预测性

**判据 8「幂等与可重入」** 要求同一件事重放得到同样结果。

**模型审查不幂等** —— 同一个工具调用，两次审查可能给不同答案（模型有随机性）。

**这是真冲突。**

### 7.4 本轮的判定：**暂不采纳 guardian，标 INCONCLUSIVE**

| 项 | 内容 |
|---|---|
| **为什么不采纳** | ① 与判据 8（幂等）冲突——模型审查非确定性；② 成本高（每次审查一次模型调用）；③ 我方已有静态规则+审批，覆盖了主要场景 |
| **为什么不否决** | ① 它能覆盖「没写过的规则」；② 它是 codex 投入 11,766 行的判断，不应轻视 |
| **需要什么才能定** | ① 实测：静态规则在真实任务里的漏检率；② 设计一个「审查结果缓存 + 留痕」方案，解决幂等；③ 与 §1.1 的对照实验一起做 |
| **本轮如何处理** | 标 **INCONCLUSIVE**，阶段二不实现；写入 `state.json` 的待决清单 |

---

## 八、采纳点（本轮定稿）

| # | 采纳什么 | 参考出处 | 判据 |
|---|---|---|---|
| **A7** | **「诊断标签不得用于授权」的硬约束** | `codex:codex-rs/core/src/sandbox_tags.rs:1` | 5（防误用） |
| **A8** | **core 只准备沙箱请求，不执行**（分工边界） | `codex:codex-rs/core/src/sandboxing/mod.rs:1` | 2（本地厚） |
| **A9** | 三档权限语义保持与参考一致 | `codex:codex-rs/core/src/sandboxing/mod.rs:1` | 5 |

**不采纳**：`guardian` 全套（INCONCLUSIVE，见 §7.4）、`response_resampling`、`score_authorization`、审查预算。

---

## 九、本轮 INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I5** | 是否采纳 `guardian`（模型审查模型） | 与判据 8（幂等）冲突；缺实测漏检率数据 | ① 静态规则漏检率实测 ② 审查结果缓存方案 | 标 INCONCLUSIVE，阶段二不实现 |
| **I6** | `windows_sandbox` 的公平对比 | codex 的真实实现在独立 crate `windows-sandbox-rs`（core 内只有 510 行选择逻辑） | 测 `codex:codex-rs/windows-sandbox-rs` 规模 | 下轮补测 |
| **I7** | 我方 6 项独有能力是否真的 codex 没有 | 只查了 core 的 K5，没查 codex 全部 132 crate | 全仓搜索 `process_tree` / `exit_code` / `desktop` | 下轮做全仓对比 |
| **I8** | `easyCode` 的 `guardian` 只有 20 文件（少 9 个），删了什么 | 未逐文件比对 | diff 两边 guardian 目录 | 不采纳 guardian，故本轮不追 |

---

## 十、阶段二实现计划（本子系统）

| 步 | 做什么 | 破坏验证 |
|---|---|---|
| **1** | 加 `sandbox-labels.ts`：诊断标签，**注释里写明「不得用于授权」** | 破坏「标签参与授权判断」→ 测试必须抓到 |
| **2** | 在 `sandbox-seam.ts` 注释里补「core 只准备请求，不执行」的分工说明 | 破坏「seam 里调 spawn」→ 测试断言 seam 无副作用 |
| **3** | 写 `tests/k5-divergence.md`：记录我方 6 项独有能力，防止将来被「对齐」掉 | — |

**不含 guardian**（INCONCLUSIVE）。

---

## 十一、下一轮（第 5 轮）预告

按依赖倒序，第 5 轮做 **K3 Agent 循环**（29,664 行 / 87 文件）。

**这一轮是真正的逐函数对齐** —— 我方有 `turn` / `runtime` / `worker` / `tool-loop` / `decide`（约 3,000 行），需与参考的 29,664 行对照。

**关键问题**：codex 的 `agent` 是**目录 16 个 rs**，我方 `turn.ts` 是**单文件 632 行**。目录 vs 单文件的粒度差异，说明 codex 把 Agent 循环拆得很细。

---

## 十二、本轮核验

`node .loop/fusion/verify-replication.cjs 03` 必须全绿。
