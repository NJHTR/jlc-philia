# 第 21 轮：claim/decline 改成工具 —— 假设验证成功

| 项 | 值 |
|---|---|
| 任务 | 验证"改工具形态"能否让 agent 主动接活 |
| 策略 | `NEW_APPROACH`（上一轮已 FAIL 两次改提示词） |
| 结果 | **PASS** |
| 测试 | 395 → 421（+26） |

---

## 上一轮的缺口

给它一个明确可做的任务，它用 `list` / `grep` 把活干完了，
但**任务板上仍是 `pending`**——它做了事却没认领。

我改了两轮装配文本（"接 = 输出 claim 动作"、解释 claim 的用途），**都无效**。

**然后停手了**，因为范式 §7 写得很清楚：

> 反模式 #4：「提示词里写额度/次数 → 模型可以无视，且会忘记」
> 反模式 #5：「后端正则解析模型输出再改判 → 变成第二个决策者」

**改两轮无效就该换手段，不该继续加措辞。**

---

## 换的形态：动作 → 工具

| | 动作（actions） | 工具（tools） |
|---|---|---|
| 模型怎么用 | 输出 JSON 里的一个字段 | 主动调用 |
| 结果何时可见 | **turn 结束后才落盘** | **立刻回到模型眼里** |
| 失败能否纠正 | ❌ 它不知道自己失败了 | ✅ 看到错误就能改 |

**第二、三行才是真正的收益**——不只是"更容易触发"。

---

## 实测：它主动走完了完整流程

```text
list_tasks → ok
list        → ok
claim_task  → ok  {"taskId":"t-doc","revision":2,"state":"active"}
decline_task→ ok  {"taskId":"t-letter","stalled":true}
complete_task→ ok {"taskId":"t-doc","state":"completed"}
```

**板上结果：**

```text
t-doc    [completed] revision=3  参与者: a-1/done
t-letter [stalled]   revision=2  参与者: 无
  拒绝(a-1): 起草给客户的律师函属于对外发函/法律文书，超出我的边界
            （我不能代表公司对外发函），且律师函需要法务或负责人签字
```

**它自己挑了能做的、拒了不该做的、认领了、完成了。**

---

## ★ 过程中发现的两个真 bug

### ① 同轮 `claim` + `complete` 被误判 `NOT_PARTICIPANT`

**现象：** 唤醒痕迹显示 `CLAIM`，但 `skippedReason: 校验未通过：NOT_PARTICIPANT`。
板上什么都没发生。

**根因：** 动作是**按顺序执行**的，但校验只看**轮次开始时**的参与者快照。

```ts
claim  → 把它变成参与者
complete → 校验时它还"不是参与者" → NOT_PARTICIPANT
```

**这不是理论问题**——agent 一次输出 `claim` + `complete` 是完全合法的操作序列，
实测就撞上了。

**修法：** 让校验**按同一份动作列表推演**，而不是各自对着旧快照判断。

```ts
const claimedThisTurn = new Set<string>();
// claim 分支里记入
// release/complete 的参与者校验里额外检查 claimedThisTurn
```

**加了 3 条回归测试**：同轮 claim+complete 通过 / 没 claim 就 complete 仍报错 /
同轮 claim 只覆盖它自己的任务。

### ② `tool-loop.ts` 里 `boardPath` 重复声明

我自己插入时写了两遍。编译直接报 `TS2300 Duplicate identifier` —— **类型系统当场拦住。**

---

## 五个任务板工具

| 工具 | 副作用 | 幂等 | 关键设计 |
|---|---|---|---|
| `list_tasks` | `none` | ✅ | 给出 `revision`——claim 要用 |
| `claim_task` | `reversible` | ❌ | `expectedRevision` **必填**（CAS） |
| `decline_task` | `none` | ✅ | 返回 `stalled`——让人知道没人接 |
| `complete_task` | `reversible` | ❌ | 要 `resultRef`，验收者能复查 |
| `release_task` | `reversible` | ✅ | 让出空位，比"接了就不管"好 |

**全部八要素填满**，且模型投影里**只有 name/description/parameters**
（权限、超时、失败码不进模型——沿用第 12 轮的规矩）。

---

## ★ 错误信息是"可执行的指导"，不是错误码

这是工具形态最重要的设计：

| 情况 | 错误消息 |
|---|---|
| revision 过期 | "任务在你看到之后被改过（revision 变了）。**先 list_tasks 拿最新的 revision**，再决定要不要接。" |
| 已满 | "这个任务的空位已经满了。**看看别的任务，或者等有人 release**。" |
| 任务不存在 | "没有这个任务。**用 list_tasks 看正确的 id**。" |
| 被挡住 | "这个任务被其它未完成的任务挡住了。**先做掉前置任务**。" |

**〔为什么这比错误码重要〕** 动作形态下，认领失败只是 turn 结束后的一条记录，
**模型永远不知道自己失败了**。工具形态下，错误立刻回到它眼里，它下一步能自己改。

**测试钉住**：断言错误消息里必须有 `list_tasks` / `release` 这类**下一步动作**。

---

## 两次破坏验证

| 破坏 | 结果 |
|---|---|
| **错误退化成裸错误码**（`'board error'`） | ✅ **4 条挂**（三条错误指导 + 一条参与者校验） |
| **`expectedRevision` 改成可选** | ✅ 1 条挂（CAS 失效） |

---

## 验证汇总

```text
local 编译          exit 0
任务板工具测试      23/23
turn 测试           34/34（含 3 条新回归）
local 全量          421 tests / 420 pass / 0 fail / 1 skipped
端到端              两次实测均成功（list_tasks→list→claim→decline→complete）
```

---

## 诚实的话：样本太少

**我跑成功了两次**，但不能说"稳定"。这两个 bug 都是在实测中偶然撞出来的，
说明**触发路径本身还不稳定**。

**下一步应该做的**：用 10 个不同任务跑一遍，统计 claim 成功率。
**低于 80% 就不能说这轮解决了问题。**

---

## 遗留

| 项 | 说明 |
|---|---|
| **触发率未统计** | 只有 2 个成功样本 |
| 竞争没有判定机制 | `acceptance.judgeId` 有了，没人执行 |
| 协作没有合并协议 | `share` 有了，没有 merge |
| 没有租约续期 | `renewLease` 有实现，worker 没定时调 |
| 前端没有任务板界面 | API 有了 |
| `stalled` 没有推送 | `stalledTasks()` 算得出来，没人通知人 |
