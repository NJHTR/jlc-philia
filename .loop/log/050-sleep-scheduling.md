# 第 50 轮 · 把睡眠接进心跳调度

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 为什么要做这一轮

上一轮结尾我记了两个缺口：

> 「`shouldSleep`/`runSleep` 都有，但**没人定时调用**」
> 「三个统计量（episodes/decisions/pending）没有来源」

本轮补上，让记忆**自己遗忘、自己整理**，不再需要手动触发。

## ① 做了什么

### 统计量：worker 顺手数

`WorkerStats` 加 `sinceLastSleep: { episodes, decisions }`（可选字段）。

- `episodes` —— 本轮说出的消息条数（`appendMessages` 的条数）
- `decisions` —— 每轮 +1，再加本轮工具调用数
- `pending` —— **不统计**，直接从游标 `pendingSet.length` 读

〔为什么 `pending` 不统计〕它已经是持久化的状态，再数一份就会出现
"统计值与实际不一致"的经典问题。

### 触发时机：心跳里先判断

`beatAllConversations()` 开头调 `maybeSleep()`。

〔为什么放在心跳〕心跳是唯一的"周期性空闲时刻"。睡眠需要**整理**，
而整理只在没有急事时才有意义——心跳正好是这个时机。

### 睡完要销账

`runSleep` 判定为 `DROP` 或 `PROMOTE_TO_SELF` 的待办，从游标里 `settle` 掉。

〔为什么"转认知"也要清〕它已经变成一条记忆了——继续留在待办列表里
会让 agent 以为"我还有这条没回"，而实际上它已经处理过
（判断为"这类事我不接"）。**处理完就该销账，否则待办会永远不清。**

〔为什么"留下"的不清〕它们还需要在下次醒来时被看到。

### 睡完清零计数

`this.stats.sinceLastSleep = { episodes: 0, decisions: 0 }` ——
这一批已经被整理过了。

## ② ★ 两个错误：一个是测试太弱，一个是我没恢复破坏

### 错误 1：测试只测纯逻辑，测不到 worker 接线

我先写了 5 条测试，全是纯逻辑（`triagePending`、`sleepPressure`）。
做破坏验证时把 worker 里的"销账"和"计数"都删掉——**测试全部照常通过**。

**这正是上一轮刚总结过的错误，又犯了一次**：纯逻辑测试证明"函数算得对"，
证明不了"worker 有没有调用它"。

修法：补三条真正驱动 `AgentWorker` 的测试（用 `step()` 与 `beatOnceForTest()`）。

### 错误 2：上一轮的破坏代码没恢复

修完之后测试还是挂。查了半天才发现：

```ts
const toRemove: typeof dispose = []; // 破坏：不销账
```

**这段是上一轮破坏验证留下的，我没恢复**。我恢复了 `memory-sleep.ts`，
但 `worker.ts` 的破坏忘了撤。

〔为什么会发生〕破坏验证涉及多个文件时，恢复容易漏。
**教训：破坏验证要么只改一个文件、要么恢复后立刻全局搜 `破坏：` 这个词。**

### 错误 3：断言太松，破坏没被抓到

`assert.ok(decisions > 0)` —— `decisions` 由三个分量组成，
破坏其中一个分量时它仍可能是 1，测试照样过。

改成断言**具体分量**：
- `decisions >= 1`（这一轮本身的下限）
- 另开一条测试用 `decideOverride` 强制说 2 段话，断言 `episodes === 2`

## ③ 可执行验收

```text
node --test local/dist/test/heartbeat-sleep.test.js  → 9/9
node --test local/dist/test/*.test.js                → 650 tests / 649 pass / 0 fail
```

## ④ 破坏验证（重做后）

```text
不销账            → not ok 8 挂
episodes 不累计   → not ok 9 挂
→ 2 条立刻失败，恢复后全绿
```

**注意：第一次做破坏验证时这两条都没挂**——因为测试是纯逻辑的（错误 1），
而且破坏代码没恢复（错误 2）。重做才有效。

## ⑤ 遗留

- **抽取仍未调模型**：`runSleep` 只做维护（遗忘/归档/整理），
  不做 N3 的"从 episode 提炼语义"。**记忆现在还只能靠程序写入，
  不能自己"学"到东西**。这是记忆管线最后一块。
- **REM 阶段未实现**（只产假设、不写记忆、幂等），优先级低。
- **冲突"醒来后问人"仍未做**（E3 遗留）。
- 心跳间隔是配置项，但**睡眠检查没有独立节流**：
  每次心跳都会算一次压力并可能触发 `applyMaintenance`（读账本 + 写文件）。
  心跳 15 秒一次时这是每秒 4 次的文件读写——**需要节流**。
  当前没做，记在这里。

## 结果

**PASS**。650 tests / 649 pass / 0 fail；
睡眠被心跳调度、计数有来源、睡完销账；破坏验证 2 条有效（重做后）。
