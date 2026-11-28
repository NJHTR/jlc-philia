# 第 49 轮 · 睡眠维护入口（最后一个结构缺口）

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 为什么要做这一轮

上一轮结束时我记了这条：

> `planSleepMaintenance()` 产出计划，但没有任何调度器调用它；归档/删除也不落盘。
> **数据齐了、算法齐了，缺的是"谁来跑"。**

本轮补上入口，让记忆管线**真正闭环**：会遗忘、会归档、会删除、会整理待办。

## ① 先读文档

| 章节 | 读到了什么 |
|---|---|
| 记忆 §1.6.2 | 压力公式 `0.5×episodes/60 + 0.3×decisions/40 + 0.2×pending/10`，四个触发条件 |
| 记忆 §1.6.3 | 五阶段 N1/N2/N3/REM/WAKE |
| 「可恢复批处理」 | 分阶段提交 + 断点续跑 + 幂等键 `(sleepId, sourceHash)` |

**文档对"压力要算待办"给的理由很具体**：

> 因为悬而未决的东西最占"心理带宽"。一个 agent 如果堆了 10 条"稍后回"
> 却没回，它的上下文会一直被这些 ghost 占着。

## ② 做了什么

新增 `local/src/memory-sleep.ts`：

| 函数 | 作用 |
|---|---|
| `sleepPressure()` | 照抄文档公式 |
| `shouldSleep()` | 四个触发条件 |
| `applyMaintenance()` | **把计划写回账本与文件**（E4 只算不写） |
| `runSleep()` | N1 → N3 → WAKE，写 checkpoint |
| `loadLastSleep()` | 节律判定要用 |

### 可恢复的骨架

`sleep/<sleepId>.json` 记录 `stage` / `progress` / `checkpoints`。

**本轮只跑维护类阶段**（N1 冻结窗口、N3 遗忘与整理、WAKE）——
抽取需要调模型，属后续。但**续跑位已经留好**：将来 N3 抽取中断时，
从最后一个 `checkpoint.cursor` 续跑即可，不需要改这个函数。

## ③ 两个实测发现的 bug（都靠调试输出发现）

### bug 1：先归档再检查删除 → EPISODIC 永远删不掉

```text
实测输出：deleted: []     ← 看起来像"没到条件"
          archived: ['semantic:rule:r']   ← 但支撑删除的语义记忆被自己归档了
```

**根因**：删除闸门①要求"引用它的 SEMANTIC 是 ACTIVE"。
衰减先把那条 SEMANTIC 归档了，于是闸门永远不满足。

**修法**：在衰减**之前**拍状态快照，删除检查用快照判断。

### bug 2：重要但从未被检索的记忆被错误归档

`semantic:rule:r` 的 `importance` 是 4，`lastRecalledAt` 为 null，
到 6 月时 `exp(-0.02 × 150) ≈ 0.05 < 0.10` → 归档。**数学没错，语义错了**。

**〔为什么语义错了〕** SHY 用"距上次检索"算衰减，但一条重要规律如果
**一直没机会被用到**，会被判成"没人提"而归档——**那不是遗忘，是没来得及被验证**。

**修法**：`importance ≥ 4` 且 `lastRecalledAt === null` → 只降强度、不改状态。

## ④ ★ 破坏验证暴露了我自己的测试盲区

我加了两条回归测试（顺序 bug、重要度保护）。做破坏验证时：

```text
破坏「删除用衰减后状态」→ 只有 4 条别的测试挂，顺序 bug 那条【没挂】
```

**原因**：两个修复互相掩盖。顺序 bug 的测试用 `importance: 4` 的 semantic，
而重要度保护让它**根本不会被归档**——所以快照有没有都通过。
**那条测试名义上测顺序 bug，实际上测不到。**

补了一条真覆盖（用 `importance: 2` 的 semantic，会被衰减归档）：

```text
★ 顺序 bug 的真正覆盖：低重要度语义记忆被衰减归档，仍不该挡住删除
→ 破坏后立刻挂
```

> **教训：两条修复同时存在时，一条可能掩盖另一条的测试。
> 破坏验证是唯一能发现"测试名义覆盖、实际没覆盖"的手段。**

## ⑤ 可执行验收

```text
node --test local/dist/test/memory-sleep.test.js  → 21/21
node --test local/dist/test/*.test.js             → 641 tests / 640 pass / 0 fail
```

## ⑥ 破坏验证

```text
压力不计待办   → not ok 1、2、3 挂
节律失效       → not ok 5 挂
删除用衰减后状态 → not ok 21 挂（补的那条真覆盖）
→ 5 条失败，恢复后全绿
```

## ⑦ 遗留

- **睡眠还没有被调度**：`shouldSleep()` 与 `runSleep()` 都有了，但没人定时调用。
  接进 worker 的心跳里是最自然的位置（每次醒来顺便判断该不该睡）。
- **抽取仍未调模型**：`runSleep` 只做维护，不做 N3 的"提炼语义"。
- **REM 阶段没有实现**：文档说它只产出假设、不写记忆、幂等，优先级低。
- **冲突"醒来后问人"仍未做**（E3 遗留）。
- `sleepPressure` 的三个输入（episodes/decisions/pending）需要调用方统计，
  现在还没有统计来源。

## 结果

**PASS**。641 tests / 640 pass / 0 fail；
睡眠入口打通，维护真正落盘（归档/删除/待办整理）；
发现并修复两个顺序与语义 bug；发现并修复一处**测试盲区**。
