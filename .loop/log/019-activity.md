# 第 19 轮：把工具轨迹显示到界面

| 项 | 值 |
|---|---|
| 任务 | 让人看见 agent 在读什么、调了什么 |
| 策略 | `FIRST`（先读观测与展示的文档） |
| 结果 | **PASS** |
| 测试 | 342 → 367（+25） |

---

## 文档决定了这里的每一个取舍

**范式 §2.1 表现层**（三层展示）：

| 层 | 内容 |
|---|---|
| **L1 任务摘要** | 做完没有、用了多久 |
| **L2 步骤时间线** | 做了什么、成功失败 |
| **L3 单步证据** | 输入输出摘要、来源 |

**不展示：**

> "原始 CoT、系统提示词、密钥、其他项目数据、无意义的模型参数。"

**理由（原文）：**

> "CoT 不是真实推理过程（会被当证据误用）、泄露带来注入风险、
> 对使用者没有决策价值。**他要的是「依据」和「证据」，不是「内心独白」。**"

**反模式 #10**：展示原始 CoT 当证据 → 正确做法是**展示依据与证据指针**。

**运行时 §8.1**：turn / step / wake 三层记录。
**运行时 §8.2**："它为什么没回我"必须能立刻回答。

---

## 做了什么

新建 `local/src/agent-activity.ts`（约 250 行）+ 25 个测试。

```text
toStepView(step)          → L2 步骤视图
digestToolResult(...)     → L3 证据指针
digestArgs(...)           → L2 参数摘要
toActivityView(...)       → L1 摘要 + L2 时间线
toWakeViews(traces)       → wake 层
```

两个端点：

```text
GET /api/v1/agents/activity        所有常驻 agent 的活动
GET /api/v1/agents/:id/wakes       唤醒痕迹（含沉默原因）
```

前端 `AgentActivityPanel.vue` 挂在会话列表上方，**每 3 秒刷新**。

---

## 三个刻意的决定

### ① `reasoning` / `reasoningTokens` 不进任何对外结构

这不是"忘了"，是**设计**。

```ts
outputTokens: step.usage?.completionTokens ?? 0,   // 只给输出 token
```

`TraceStepView` 的**类型里根本没有** `reasoningTokens` 字段——所以
把它加进去会直接编译失败。

**测试钉住：**

```ts
for (const banned of ['reasoning', 'reasoningTokens', 'reasoningContent', 'CoT', 'thinking']) {
  assert.ok(!json.includes(banned));
}
```

**还有一条专门验证**：`completionTokens: 42, reasoningTokens: 999` → 视图里只有 42，
**999 一个字符都不出现**。

### ② L3 证据是**指针**，不是内容

```ts
digestToolResult('read_file', {...30 行...}, content)  →  "local/src/tools.ts 第 1-30 行 / 共 495 行"
digestToolResult('grep', {...})                        →  "2 条命中，涉及 2 个文件，扫了 17 个文件"
digestToolResult('list', {...})                        →  "3 个条目（1 目录 / 2 文件）"
```

**为什么不能给全文**：`read_file` 一次 200 行，塞进界面等于**让人读第二遍代码**。

**人要看的是"它读了哪一段"**——文件 + 行范围才是可复核、可寻址的。

### ③ 失败给结构化错误码，不给人猜

```ts
{ name: 'read_file', ok: false, code: 'forbidden', digest: '...' }
```

`forbidden` / `not_found` / `invalid` / `output_invalid` / `transient` / `unknown`
——前端按码上色，不靠文案匹配。

---

## 两次破坏验证

| 破坏 | 结果 |
|---|---|
| **把 `reasoningTokens` 加进视图** | ✅ **4 条挂**（含端到端那条） |
| **证据摘要改成 dump 全文** | ✅ **6 条挂** |

**第一次同时触发编译错误**——因为类型里没这个字段，`TS2353` 直接拦住。
**类型本身就是一道防线。**

---

## 实测：面板显示的真实内容

```text
L1: 2 次工具 · 471 token · 2917ms · 空闲
 步骤1 tool (62tok 704ms)
   → list(path=local/src recursive=true) ✓ | 31 个条目（0 目录 / 31 文件）
 步骤2 tool (235tok 1088ms)
   → grep(pattern=. path=local/src maxMatches=1) ✓ | 1 条命中，涉及 1 个文件（已截断）
 步骤3 decided (174tok 1125ms)
wake: BURST
CoT 泄漏检查: reasoning=false
```

**看 `31 个条目（0 目录 / 31 文件）`——这就是证据指针。**
人一眼能判断"它确实扫了目录"，而不需要读 31 个文件名。

---

## 验证汇总

```text
local 编译          exit 0
agent-activity      25/25，exit 0
local 全量          367 tests / 366 pass / 0 fail / 1 skipped
前端类型            0 错误
前端构建            ✓ built in 865ms
端到端              vite → serve → 面板数据正确
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **面板在会话列表上，不在对话里** | 更好的位置是每条 agent 消息旁边（"它说这话前读了什么"） |
| 没有流式 | 状态靠 3 秒轮询，不是推送 |
| wake 记录要手动展开 | 可以默认显示最近 3 条 |
| 没有历史轮次 | 只有"最近一轮"的步骤，看不到前面几轮 |
| 没有成本汇总 | 只有 token 数，没有折算 |

---

## 下一个任务：任务板

**这是本产品最核心、也还没接的能力。**

`local/src/taskboard.ts` 写好了（330 行），`claim` / `decline` / `complete`
都有测试，但 worker 里 `canWriteTasks` **一直是 `false`**。

用户最早的要求：

> "我希望的是一个真实的多 agent，他们之间可以任务给某单个接，也可以协作接，
> 也可以竞争，也可以不接——而不是全部都是协作。"

**这三样（单接 / 协作 / 竞争 / 不接）现在一行产品代码都没有。**
