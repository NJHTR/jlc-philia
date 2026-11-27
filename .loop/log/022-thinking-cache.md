# 第 22 轮：思考链回传 + 缓存命中统计

| 项 | 值 |
|---|---|
| 任务 | 按官方文档补 thinking 与 cache 两件事 |
| 策略 | `FIRST`（读用户给的文档原文，不猜） |
| 结果 | **PASS** |
| 测试 | 421 → 426（+5） |

---

## 文档给了两条硬规矩

### ① 带 `tools` 时必须回传 `reasoning_content`

原文：

> "若请求**携带 tools 参数**：历史轮次的 `reasoning_content` **均应回传**给 API，
> 并会被拼接进上下文。"
>
> "携带了 `tools` 参数的请求，在后续所有请求中，**必须完整回传** `reasoning_content`
> 给 API——即使该轮模型未实际进行工具调用。"

**我们的工具循环带着 `tools`，但从不回传。**

### ② 缓存是默认开启的，但我们丢掉了统计

原文：

> "The DeepSeek API Context Caching on Disk Technology is **enabled by default**
> for all users."
>
> usage 里有两个字段：`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`。

**我们解析了 `prompt_tokens` / `completion_tokens` / `reasoning_tokens`，但把这两个丢了。**

---

## 实测一则：文档说会 400，实际不一定

**我用裸 HTTP 验证了"不回传"：**

```text
不回传 reasoning_content → status: 200   ← 没报 400
回传 reasoning_content   → status: 200
```

**API 比文档宽松。** 所以这不是"能不能跑"的问题，是**"跑得好不好"**的问题：

> 不回传 → 模型丢失自己之前的思考 → 多步工具调用时重复试探。

**〔这值得记〕** 文档写"必须，否则 400"，实测不报错——
**但"不报错"不等于"没影响"。** 静默降级比报错更难发现。

---

## 做了什么

### `model.ts`

```ts
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCallRequest[];
  /** 上一轮模型输出的思维链，带 tools 的请求必须回传。 */
  reasoning_content?: string | null;
}

export interface ModelUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cacheHitTokens: number;    // ← 新增
  cacheMissTokens: number;   // ← 新增
}
```

### `tool-loop.ts`

```ts
messages.push({
  role: 'assistant',
  content: modelResult.content === '' ? null : modelResult.content,
  tool_calls: modelResult.toolCalls,
  ...(modelResult.reasoning === null ? {} : { reasoning_content: modelResult.reasoning }),
});
```

**`reasoning === null` 时不塞字段**（而不是塞 `null`）——有测试钉住。

### `agent-activity.ts`

L1 摘要新增 `cacheHitTokens` / `cacheMissTokens` / `cacheHitRatio`；
每一步也带 `cacheHitTokens`。

---

## 一个刻意的不对称

| 字段 | 是否对外暴露 | 为什么 |
|---|---|---|
| `reasoningTokens` | ❌ **不进**对外结构 | 范式 §2.1「不展示原始 CoT」——它是思维内容 |
| `cacheHitTokens` | ✅ **进** | 它是**成本信息**，不是思维内容 |

**而且缓存命中率还有一个诊断用途：**

> 命中率突然掉到 0，通常意味着**前缀被破坏了**——
> 比如把动态内容（时间戳、随机段 id）放进了 system 消息开头。

**测试钉住这个不对称**：`assert.ok(!JSON.stringify(view).includes('reasoning'))`
但 `assert.equal(view.cacheHitTokens, 500)`。

---

## 实测：缓存真的省了钱

**裸 API 对照（同一长前缀重复两次）：**

```text
第 1 次（缓存刚建）: prompt 1290 | hit 0    | miss 1290
第 2 次（同前缀）:   prompt 1287 | hit 1152 | miss 135   → 命中率 89.5%
```

**真实 agent 一轮（3 步工具调用）：**

```text
L1: 工具2 输出609tok 耗时3771ms
    缓存命中2432 未命中1898 → 命中率 56.2%

步骤1 tool:    缓存命中 0     ← 第一轮，缓存还没建
步骤2 tool:    缓存命中 1024  ← 第二轮，前缀命中
步骤3 decided: 缓存命中 1408  ← 第三轮，命中更多
```

**命中率随轮次递增**，正是文档描述的"前缀累积"。

**CoT 检查：`false`** —— 思考内容没有泄漏到对外视图。

---

## 三次破坏验证

| 破坏 | 结果 |
|---|---|
| **不回传 `reasoning_content`** | ✅ 1 条挂（专门盯 messages 里有没有它） |
| **缓存解析改成硬编码 0** | ✅ 实测 hit/miss 都变 0（本来 1152/135） |
| 前端类型不补字段 | ✅ `vue-tsc` 直接报错 |

**第二条最有说服力**：它不是单元测试抓到的，是**用真 API 跑一遍看到数字变 0** 才确认的。

---

## 验证汇总

```text
local 编译          exit 0
tool-loop 测试      18/18（含 2 条新增）
agent-activity      28/28（含 3 条新增）
前端类型            0 错误
local 全量          426 tests / 425 pass / 0 fail / 1 skipped
真 API 实测         缓存命中率 89.5%（裸对照）/ 56.2%（真实一轮）
```

---

## 一个诚实的缺口：质量收益没测出来

**我试着做了一次对照实验**（回传 vs 不回传，看收敛步数）：

```text
[不回传] 第2步收敛，工具序列 = a.txt → b.txt
[回传]   第3步收敛，工具序列 = a.txt → b.txt → b.txt   ← 反而多一步
```

**但这个对照是无效的** —— 我的测试桩有错：两次工具调用都返回 `"a.txt 有 42 行"`，
模型读到 b.txt 得到 a.txt 的结果，困惑才重读。**差异是噪音，不是信号。**

**所以我按文档契约实现，但不宣称"质量提升了"。**
要测出质量差异，得构造正确对照（两个不同的工具结果）。

---

## 遗留

| 项 | 说明 |
|---|---|
| **质量收益未测** | 见上 |
| 前端没有显示缓存命中率 | 类型有了，UI 没有 |
| 没有成本折算 | 只有 token 数，没有金额 |
| `top_p` 在思考模式下的差异没处理 | 文档说 `deepseek-flash` 只在思考模式生效且范围 0.95–1.0；我们没传 `top_p`，默认值安全 |
| 流式没有 `reasoning_content` 拼接 | 我们用非流式，暂不需要 |
