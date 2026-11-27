# 第 13 轮：工具循环

| 项 | 值 |
|---|---|
| 任务 | 带工具的决策循环（内核强制刹车） |
| 策略 | `FIRST`（先读文档） |
| 结果 | **PASS** |
| 测试 | 290 → 306（+16） |

---

## 文档给了什么

**范式 §2.4「循环层」**：

```text
Observe → Plan → Act（工具） → Verify → Reflect → Output
```

> **Agent 可以自由，但不能没有刹车。**

刹车清单：最大步数 / 超时 / 可中断 / 可恢复 / 失败显式落库 / 每步可观测。

> "步数、超时、中断属于**内核能力**，必须由执行器强制。"

**〔为什么不能写提示词〕** "最多执行 20 步"写进提示词，模型可以无视，也可以在第 21 步"忘记"。

**范式 §7 反模式 #3**：工具清单不能拼进提示词 → 走 OpenAI 的 `tools` 参数，**结构化注入**。

**运行时 §2.3**：`actions[]` 是**终态动作**；工具调用是**过程**，所以它不在动作闭集里。

---

## 做了什么

`local/src/tool-loop.ts`（约 300 行）+ 16 个测试。

```ts
runToolLoop(context, wake, options) → ToolLoopOutcome
```

**循环体：**

```text
① 装配 messages（含历史工具结果）
② 调模型（带结构化 tools）
③ 返回 tool_calls → 执行 → append 结果 → 回 ①
   返回 actions     → 结束，交给 runTurn
④ 步数/超时到上限 → 中止并明确报告原因
```

**四种 outcome，每种都明确：**

| kind | 含义 |
|---|---|
| `actions` | 正常收敛 |
| `steps_exhausted` | 步数用尽（不是"模型忘记"） |
| `timeout` | 总超时 |
| `failed` | 模型抛错 / 动作非法 |

---

## ★ 两个真问题（都是测试逼出来的）

### ① 超时只在循环头检查，会被一次慢调用绕过

原来的实现：

```ts
for (let step = 1; step <= maxSteps; step++) {
  if (Date.now() > deadline) return timeout;    // ← 只在这里检查
  modelResult = await callModel(...);            // ← 这次可能很慢
}
```

**问题**：如果 `callModel` 花了 10 秒（超过剩余时间），循环还在等它返回。
**等它返回时已经超时了，但代码已经往下走了。**

**修法：把超时包在调用外层。**

```ts
const remaining = deadline - Date.now();
if (remaining <= 0) return timeout;
modelResult = await withDeadline(callModel(...), remaining);
```

**〔这条值得记〕** 循环头部的检查只管"要不要继续"，管不了"这一次能不能等"。

### ② 超时测试太松，破坏检查也测不出来

原来：

```ts
assert.ok(out.kind === 'timeout' || out.kind === 'failed', ...);   // ❌
```

**破坏"不检查超时"之后测试仍然通过**——因为 `failed` 也在断言范围内。

收紧：

```ts
assert.equal(out.kind, 'timeout', ...);          // ✅ 必须恰好
assert.ok(out.steps.length <= 1, '超时后不该继续跑更多步');
```

**改后破坏检查立刻被抓到。**

**〔这条比 bug 本身更重要〕** 断言写宽了，测试就失去了判别力。

---

## 三次破坏验证

| 破坏 | 结果 |
|---|---|
| **去掉 maxSteps**（改成 1000） | ✅ 2 条挂 |
| **去掉超时兜底** | ✅ 1 条挂 |
| **忽略 abort** | ✅ 1 条挂 |

---

## 容错设计

工具失败**不让整轮崩掉** —— 模型可以自己纠正：

| 情况 | 结果 |
|---|---|
| 工具不认识 | `unknown` 结果，循环继续 |
| 参数不是合法 JSON | `invalid` 结果，循环继续 |
| 参数不合 schema | `invalid`，工具不执行 |
| 权限拒绝 | `forbidden`，循环继续 |
| 工具超时 | `transient` |
| **模型抛错** | `failed`，带错误（不重试） |
| **动作非法** | `failed`（不重试，运行时 §7.1） |

**〔为什么工具失败不中断〕** 因为模型下一步能看到错误并换方法——这是"把错误告诉模型"，不是"替它改判"。

---

## 可测试性设计

`callModel` 是**注入的**：

```ts
callModel?: typeof chatComplete;
```

**为什么必须有这个注入点**：这个循环的核心是"刹车"，而刹车**必须能在没有网络的情况下被测到**。

我第一版直接调 `chatComplete`，结果测试要么走真网络、要么测不到刹车。

---

## 验证汇总

```text
编译                exit 0
tool-loop 验收      16/16，exit 0
压测 20 次（含超时） 0 次失败
全量                306 tests / 305 pass / 0 fail / 1 skipped
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **还没接进 worker** | 常驻 agent 现在还走旧路径（没有工具） |
| 工具结果没做 Retention 标注 | 结果段应该进装配的驱逐策略 |
| 没有并行执行工具 | 声明了 `isConcurrencySafe` 但没用 |
| 没有审批流 | `approvalAvailable` 永远是 false（fail-closed） |
| 工具结果没有 `shadowedSeqs` 联动 | 压缩时应该能遮蔽工具结果 |
| 没有成本上限 | 只限步数和时间，没限 token |

---

## 下一个任务

**把 tool-loop 接进 worker 和 agent-chat** —— 让常驻 agent 真的能读文件。

上一轮它说"我没有读文件的能力"。接上之后，这句话就不成立了。

**注意：**

1. worker 的 `decide` 要换成 `runToolLoop`
2. 工具结果要进 trace（可观测）
3. 需要给 agent 配工作区授权（`config.workspaces` 字段已留好）
