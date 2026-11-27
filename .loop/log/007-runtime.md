# 第 7 轮：运行时主循环

| 项 | 值 |
|---|---|
| 任务 | 把 5 个模块串起来跑 |
| 策略 | `FIRST` |
| 结果 | **PASS** |
| 测试 | 181 → 195（+14） |

---

## 为什么这一轮值得做

前 6 轮做完，5 个模块（`patch` / `taskboard` / `turn` / `wake` / `assemble`）**只在测试里被调用**——
没有一行产品代码把它们串起来。

**没有这一层，接模型也没有地方接。**

---

## 做了什么

新建 `local/src/runtime.ts`（约 230 行）+ `local/test/runtime.test.ts`（14 个测试）。

```ts
class AgentRuntime {
  step(): Promise<RuntimeStep>              // 跑一轮
  drain(maxSteps): Promise<{ steps, hitLimit, idle }>
  pending(): number
}
```

一轮 step 的顺序：

```text
① 取唤醒     takeNext；没有 → 返回 IDLE（去睡，不空转）
② 标记在跑   beginTurn（turn 期间到来的唤醒会合并）
③ 装配       watermark = 唤醒那条的 seq
④ 装配失败   CONTEXT_TOO_SMALL → 不跑 turn，但写留痕
⑤ 决策       注入的函数（真实实现调模型，测试用桩）
⑥ 跑 turn    校验 + 提交
⑦ 留痕       写 WakeRecord，包括沉默
⑧ 结束       endTurn（合并的唤醒下次 step 拿到）
```

**`decide` 是注入的**——这样运行时能独立测试，也能换模型而不改这里。

---

## 三个我认为最重要的设计点

### ① 没有唤醒就返回 IDLE，不空转

```ts
const wake = this.deps.wakeQueue.takeNext(this.deps.agentId);
if (wake === null) {
  return { wake: null, context: null, trace: null, skipped: 'IDLE', error: null };
}
```

**并明确警告不要写 `while(true) step()`**——那会烧 CPU。调用方应该根据 `IDLE` 决定去睡。

**测试钉住：** `drain(100)` 在没有唤醒时**只跑 1 次**就返回，不是跑满 100 次。

### ② 装配失败不跑 turn，但必须留痕

```ts
if (!context.ok) {
  this.deps.wakeLog.append({ ... decision: 'WATCH',
    skippedReason: `装配失败（${context.reason}），本轮不动手` });
  return { ... skipped: 'CONTEXT_TOO_SMALL' };
}
```

**理由：** 信息不全的 agent 比不动的 agent 更危险。但**不动也要能解释**——
否则人只看到"它没反应"，不知道为什么。

### ③ 决策抛错也留痕，且不卡死

```ts
try { decision = await this.deps.decide(...) }
catch (e) { 记 WATCH + skippedReason `决策失败：${message}`; 返回 DECISION_FAILED }
```

**关键：** 抛错后队列已经清空，下一次 step 能继续处理别的唤醒——
**一次模型超时不等于这个 agent 挂了。**

测试钉住：决策抛错后 `pending() === 0`，下一次 step 返回 `IDLE`。

---

## 三次破坏验证

| 破坏 | 结果 |
|---|---|
| **装配失败仍跑 turn**（`if (false)`） | ✅ `装配失败不跑 turn` 挂（另有 3 个 TS 错误） |
| **不调用 endTurn** | ✅ **4 条**挂：合并、drain 两条、失败隔离 |
| **WATCH 不写留痕**（提前 return） | ✅ 沉默留痕 + 校验失败留痕，2 条挂 |

**第二次破坏最有说服力**——忘记 `endTurn` 会让 agent 永远卡在 inTurn，
合并的唤醒永远取不到。**4 条测试同时挂**说明这个不变量被多角度守着。

---

## 一条测试是我自己写错的

`turn 期间到达的唤醒被合并` 第一次跑挂了：

```text
只醒一次，不是三次
1 !== 0
```

**根因：我的 `decide` 桩每次调用都塞 3 条唤醒**——包括第二轮。
于是第二轮结束后队列里自然又有一条。**那是正确行为，不是 bug。**

修法：桩函数加 `firstCall` 守卫，只在第一次塞。

**〔这条值得记〕** 测试失败时先分清"实现错"和"测试错"。
这次如果直接去改实现，会把正确的合并语义破坏掉。

---

## 验证汇总

```text
编译                      exit 0
runtime 验收              14/14，exit 0
重复跑 20 次              0 次失败
全量                      195 tests / 194 pass / 0 fail / 1 skipped
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **`decide` 还没有真实实现** | 现在是注入点。接模型是下一轮（任务 #8） |
| `collectSegments` 也是注入的 | 它决定"给模型看什么"，需要从 `message.ts` + `taskboard` 读真实数据。留给装配那轮 |
| 没有常驻调度 | `step` 是手动调用的。真实运行时需要"没活时等待，有活时唤醒"的事件循环 |
| 没有并发多 agent | 一个 `AgentRuntime` 实例对应一个 agent。多 agent 需要多个实例 + 各自的队列（模块本身支持） |
| `drain` 的 `maxSteps` 只是防打转 | 没有"打转"的智能检测（比如同一 conversation 连续处理 5 次就停）。留给观测那轮 |

---

## 下一个任务

**模型接入**：OpenAI 兼容 client + 结构化决策。

**要小心：**

1. **零运行时依赖**（tech-stack D2）——自己写 HTTP client，不引官方 SDK
2. **流式**：`fetch` + `ReadableStream`，不用 `EventSource`
3. **决策必须是结构化 JSON**，且能被 `validateShape` 校验
4. **模型返回非法 JSON 时不重试**（试同样的 prompt 大概率同样错），把错误放进下一轮上下文让它自己纠正
