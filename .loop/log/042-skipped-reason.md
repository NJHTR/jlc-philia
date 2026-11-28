# 第 42 轮 · 补齐 `skippedReason` 留痕 + 阶段 C 复测

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 依据

运行时 §3.2：

> **〔为什么"没说话"也要记〕** 这是唯一能回答"它刚才为什么不出声"的方式。
> 没有这条，调参（体系 §10.6 策略）就没有依据。

## ① 上一轮的缺口，以及为什么它没被修好

第 41 轮结束时我记了"`skippedReason` 还是空的"。本轮去修，发现**两层问题**：

### 第一层：runtime 只给 WATCH 填，WAIT 留 null

改成 WAIT 也填，且带上被推迟的 seq：

```text
稍后回（seq 47）：这条先放一放
```

〔为什么 WAIT 更该填〕真实会话里 WAIT 比 WATCH 常见——agent 更倾向"先不回、等下看"。
只填 WATCH 等于漏掉绝大多数沉默。

### 第二层（真正的坑）：worker 自己又算了一遍

`worker.ts` 里有一段独立实现：

```ts
const skippedReason =
  step.trace?.state === 'SKIPPED'
    ? `校验未通过：${...}`
    : undefined;   // ← 只算 SKIPPED，WAIT/WATCH 全丢
```

**我在 runtime 里改好了，worker 里那份还在，而且它才是写盘的那个。**

这是本轮最重要的发现：**同一件事有两份实现，修了一份另一份照样生效**。
上一轮我"修好了"却验证不到，就是因为这个。

修法：`RuntimeStep` 暴露 `skippedReason`，worker 直接取用，不再重算。

## ② 测试暴露的自身缺陷

我先写了四条测 `describeDeferredReason` 的纯函数测试，**全绿**。

然后做破坏验证——把 runtime 的 WAIT 分支删掉——**测试依然全绿**。

因为纯函数测试测的是"函数算得对不对"，不是"runtime 有没有调用它"。
**测了一个不被使用的东西。**

补了两条真正测接线的测试：

```text
★ runtime：WAIT 决策会写入 skippedReason（含被推迟的 seq）
★ runtime：说话时不写 skippedReason
```

这两条用真实的 `AgentRuntime` + `WakeQueue` + `createWakeLog` 跑一遍 `step()`，
断言留痕记录里的字段。破坏后立刻挂。

## ③ 可执行验收

```text
node --test local/dist/test/wake-trace.test.js  → 7/7
node --test local/dist/test/*.test.js           → 521 tests / 520 pass / 0 fail
```

真实服务重启后，等心跳产生留痕：

```text
WATCH | 任务板已核对：仍只有 t-letter，revision 4、状态 stalled，
        我和 a-writer 都因边界和缺要件明确拒绝过，不必…
WATCH | 任务板只有 t-letter 一封催款函，仍是 stalled、revision 4 未变，
        我和 a-writer 都已明确不接…
WATCH | 任务板只有 t-letter 仍 stalled，我和 a-writer 都已说明不接的理由，
        没有新信息可行动…
```

**这就是文档要的"能回答它为什么不出声"。**
（前几条为空是旧代码产生的历史记录，新记录都有值。）

## ④ 阶段 C 复测：结果更清楚了，但结论没变

有了等待时机与留痕后重新测 3 条无 @ 的群聊消息：

```text
「随便聊一句：今天适合干什么」→ a-code, a-writer
「有谁在吗」                  → a-code, a-writer
「说一句关于天气的话就行」    → a-code, a-writer

全员回 3 / 一人回 0 / 无人回 0
```

**但决策分布揭示了新信息：**

```text
a-code  : {"WATCH":24, "BURST":4, "WAIT":2}   最近 30 条
a-writer: {"WATCH":26, "BURST":3, "WAIT":1}
```

**它们在绝大多数唤醒中选择沉默（24/30、26/30）。**

所以问题不是"它不会沉默"，而是：**当人说话时，它几乎必然选择说。**

这和阶段 C 的定位一致——「别人也在场」不足以对抗「有人跟我说话」。
本轮把留痕补齐了，**意味着后续可以定量研究这件事**，而不是靠猜。

## ⑤ 破坏验证

删掉 runtime 的 WAIT 分支：

```text
not ok 5 - ★ runtime：WAIT 决策会写入 skippedReason（含被推迟的 seq）
→ 1 条立刻挂，恢复后全绿
```

## ⑥ 遗留

- 仍有若干历史留痕是空的（旧代码产物），不回填——那不是真相。
- `取 skippedReason` 时 WATCH 用的是 `decision.reason`，这是模型自己写的一句话。
  它有时很具体（"没有新信息可行动"），有时很含糊。**要不要结构化，留给记忆阶段决定**——
  阶段 E 要统计"反复搁置"的模式，含糊的理由无法统计。

## 结果

**PASS**。521 tests / 520 pass / 0 fail；
两层缺口都修掉（runtime 分支 + worker 重复实现）；
真实服务里留痕已能回答"为什么不出声"。
