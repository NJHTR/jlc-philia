# 阶段二第 5 步：A10 / A11 AgentStatus 从事件派生

**日期**：2026-12-16
**轮次**：17（阶段二第 5 步）
**采纳点**：A10（AgentStatus 从事件派生）+ A11（is_final：Interrupted 非终态）+ A12 部分
**依据**：`docs/replication/04-k3-agent-loop.md`

---

## 一、做了什么

### 1. `local/src/agent-status.ts`（新建 ~200 行）

```typescript
type AgentStatus =
  | { kind: 'PendingInit' }
  | { kind: 'Running' }
  | { kind: 'Interrupted'; reason: 'user' | 'budget' | 'other' }
  | { kind: 'Completed'; lastMessage?: string }
  | { kind: 'Errored'; message: string }
  | { kind: 'Shutdown' };
```

| 函数 | 作用 | codex 依据 |
|---|---|---|
| **`statusFromEvent`** | 纯函数，从事件派生状态 | `status.rs:6` |
| **`isFinal`** | 终态判定（3 个非终态） | `status.rs:24` |
| `isResumable` | 只认 `Interrupted` | 由判据 8 推出 |
| `AgentStatusTracker` | 保存当前状态 + append-only 历史 | 判据 6 |

### 2. 补协议的 `TurnAborted` 事件

**实测发现缺口**：我方 `EventMsg` 只有 9 个变体，**没有 `TurnAborted`**。

而 `Interrupted` 状态**只能从中止事件派生** —— 我方原来只有 `Op::Interrupt`（客户端发起），
但**没有事件**告诉观察者「这次 turn 真的被中止了」。于是 `Interrupted` 永远推不出来。

**补上了**（`reason: 'user' | 'budget' | 'other'`，对应 codex 的 `TurnAbortedReason`）。
`EventMsg` 从 9 → **10** 个变体。

---

## 二、★ 两套状态机为什么正交（本轮最关键的设计澄清）

| | `TurnState`（已有） | `AgentStatus`（本轮） |
|---|---|---|
| 层级 | **turn 级**（一个工作单位） | **agent 级**（持久参与者） |
| 状态数 | 6（QUEUED/RUNNING/DONE/FAILED/SKIPPED/CANCELLED） | 6（PendingInit/Running/Interrupted/Completed/Errored/Shutdown） |
| 终态可否重入 | **不可**（`DONE` 不能重跑同一 turn） | **可以**（`Completed` 只表示这轮结束，agent 接下一轮） |
| 语义 | 「这个工作单位走到哪了」 | 「这个参与者现在怎么样」 |

**关键区别**：

```text
TurnState:  DONE → 不可重入（续做请开新 turn）
AgentStatus: Completed → agent 还能开始下一轮
```

**两者不打架** —— 一个 agent 可以有多次 turn，每次 turn 有自己的 `TurnState`，
而 `AgentStatus` 贯穿这些 turn。

**这一点有测试钉住**：`★ agent 状态与 turn 状态是两层：一个 agent 可有多轮 turn`。

---

## 三、★ 一个刻意的设计决定：`undefined` 而不是原状态

`statusFromEvent` 对「不影响状态」的事件返回 **`undefined`**，不是返回当前状态。

**照 codex 的 `Option<AgentStatus>`**（`status.rs:6`）。

**为什么**：若一律返回状态，调用方每次 `ToolEnd` 都要自己比较 —— 而且会误触发副作用
（每条工具事件写一条「状态未变」的日志，**噪音淹没信号**）。

**`undefined` 让「不相关」与「相关但无变化」可区分。**

---

## 四、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **26 个** |
| 测试总数 | 1972 → **1998** |
| 通过 | **1997** |
| 失败 | **0** |
| 破坏验证 | **12 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **23 项全过** |

---

## 五、★ 破坏验证的两轮自我纠错（很典型）

第一轮：12 条里 **2 条是编译错**（#6、#7）。

**原因**：我把 `isFinal` 的 `case 'PendingInit': case 'Running': case 'Interrupted': return false;`
里的某个 case 删掉 → **switch 不穷尽** → TypeScript 报编译错误 → **按规则不算抓到**。

第二轮：改成「在 `return true` 分支里加一个 case」→ **MISSED**。

**原因**：`case 'Interrupted'` 在**前一个分支**（`return false`）里已被捕获，
新加的 case 永远走不到 —— **破坏本身无效，不是测试缺陷**。

第三轮（成功）：把 `return false` 的 case 列表**减少一个**，并在 `return true` 里加回它 ——
这样 switch 仍穷尽（编译通过），但那个状态被判成终态（行为改变）。**抓到。**

**教训**：
> 破坏必须**真的改变行为**，且**真的能被走到**。
> 「删 case」→ 编译错；「加永不匹配的 case」→ 走不到。
> 正确做法：**移动 case 从一个分支到另一个分支**。

---

## 六、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/agent-status.ts` | **新建**（约 200 行） |
| `local/src/protocol.ts` | 加 `TurnAborted` 变体（9 → 10） |
| `local/test/agent-status.test.ts` | **新建**（26 个测试） |
| `local/test/protocol.test.ts` | 更新变体数断言 |
| `.loop/fusion/break-agent-status.cjs` | **新建**（12 条破坏 + 2 条无害） |
| `.loop/fusion/verify-agent-status-artifacts.cjs` | **新建**（23 项检查） |

### 未做（记录）

| 项 | 为什么 | 何时 |
|---|---|---|
| `Shutdown` 由事件派生 | 我方 `EventMsg` 无 `ShutdownComplete`（codex 有），且我方无优雅关闭流程 | **I39** |
| 协议事件实际发射 | `TurnStarted`/`TurnComplete` 仍需改 `worker`/`turn` 路径接线 | 下一轮或稍后 |
| `AgentPath`（A12） | 需嵌套 agent 场景 | 第 10 步（team）时 |

---

## 七、INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I39** | 是否加 `ShutdownComplete` 事件让 `Shutdown` 由事件派生 | 我方还没有「优雅关闭」流程，无法验证事件时机 | 先做 Shutdown 流程（`Op::Shutdown` 的完整处理） | 不派生；调用方可显式构造 `{kind:'Shutdown'}` |
| **I40** | 状态派生器要不要拦住非法迁移 | 派生器只回答「是什么」，不回答「允许不允许」（那是 turn.ts 的 `TRANSITIONS` 的职责） | 需要明确分工后再定 | 本轮不拦，注释说明分工 |

---

## 八、验证命令

```powershell
npm run local:test                                  # 1997 pass / 0 fail
node .loop/fusion/break-agent-status.cjs            # BREAK-TEST OK（12/12）
node .loop/fusion/verify-agent-status-artifacts.cjs # ARTIFACT-CHECK OK（23/23）
```
