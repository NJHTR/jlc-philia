# 第 85 轮 · 修「空的过程块」——展开后什么都没有

> 用户：「明明是空的但是却还是显示：a-code / 过程 / 展开……就是点击过程的展开后是空的」

## ⓪ 根因：过程块没有渲染条件

模板里是这样的：

```html
<div class="process-block">                     ← ★ 没有 v-if，永远渲染
  <button class="process-head">                   ← 标题行：脉冲点 + 摘要 + 「展开」
  <div v-if="processOpen" class="process-body">   ← 展开容器
    <div v-if="reasoningText">…</div>             ← 没思维链就空
    <ol v-if="traceSteps.length || liveTools">…   ← 没调工具就空
  </div>
</div>
```

**外层无条件、内层两个都有条件** → 一条「纯回答、没调工具、没思维链」的消息，
会出现一行「● 展开」，点开之后**什么都没有**。

## ① 为什么以前没暴露

查了真实数据（`mirror/c1/messages.ndjson`，420 条消息）：

```text
agent 消息中：
  trace 非空     132
  reasoning 非空 124
  两者都没有     209   ← 52%
```

**一半以上的消息既无 trace 也无 reasoning。**

〔为什么之前没被看见〕早期 agent 几乎每轮都调工具（`grep` / `read_file` / `list_tasks`），
`trace` 总是非空，空壳被遮住了。这一轮出现了**不调工具的纯文本回复**
（比如那条「我这边不碰文件的活随时能交…」），空壳就露出来了。

## ② 修法：加 `hasProcess`

```ts
const hasProcess = computed(
  () =>
    reasoningText.value !== '' ||
    traceSteps.value.length > 0 ||
    (props.liveTools?.length ?? 0) > 0 ||
    props.streaming === true,
);
```

模板：`<div v-if="hasProcess" class="process-block">`

**四个条件，各有理由：**

| 条件 | 为什么必须在 |
|---|---|
| `reasoningText !== ''` | 有思维链才有东西可展开 |
| `traceSteps.length > 0` | 调过工具才有步骤可看 |
| `liveTools.length > 0` | 流式时工具还没落盘，但已经在跑 |
| **`streaming === true`** | **即使暂时空，也要让用户看到"它在动"** —— 生成中隐藏过程块会让界面像卡住 |

## ③ 验证：8 个用例逐条断言

把 `hasProcess` 的判定搬到纯函数里跑：

```text
✓ 纯回答：无思考无工具       期望 false → 实际 false   ← 用户报的那种
✓ 有思维链                   期望 true  → 实际 true
✓ 调过工具                   期望 true  → 实际 true
✓ 流式中（暂时还空）          期望 true  → 实际 true
✓ 流式中且有 live 工具        期望 true  → 实际 true
✓ trace 是 undefined          期望 false → 实际 false
✓ reasoning 是 undefined      期望 false → 实际 false
✓ 全部为空但 streaming 未定义  期望 false → 实际 false

不符合预期：0
```

**特别注意最后两条**：`undefined` 与空值要一视同仁，
否则 `trace: undefined` 会让 `.length` 抛错（已用 `?? []` 兜住）。

## ④ 顺带查清了一件事：trace 没有丢

我一度怀疑是 `trace` 落盘丢失。查了最近的几条消息：

```text
seq=415  trace=2  reasoning=3912   ← 有工具、有思维链
seq=416  trace=无  reasoning=0      ← 真的什么都没做
seq=417  trace=2  reasoning=1295
seq=418  trace=无  reasoning=0
seq=419  trace=无  reasoning=0
seq=420  trace=无  reasoning=0
```

而 `worker.ts` 里 `setMessageExtra` 是**只在该值非空时才附加**：

```ts
this.runtime.setMessageExtra({
  ...(this.toolSteps.length > 0 ? { trace: ... } : {}),
  ...(outcome.reasoning !== '' ? { reasoning: outcome.reasoning } : {}),
});
```

**所以不是丢，是那些轮次确实没调工具、模型也没产出思维链。** 落盘逻辑正确。

## ⑤ 可执行验收

```text
npx vue-tsc -b   → 0 错误
npx vite build   → 1.05s
node --test      → 861 tests / 860 pass / 0 fail（本轮只改前端，计数不变）
hasProcess 用例   → 8/8 符合预期
```

## ⑥ 遗留

- **为什么有一半的轮次没有 reasoning？** 这值得单独查：
  模型侧 thinking 是否每次都被触发、`deepseek-flash` 是否稳定返回 `reasoning_content`。
  **本轮没查**——用户的问题是"空块不该显示"，不是"为什么没有思考"。
- **过程块的"摘要"不会是空的**（我原先担心，已核实）：
  `summary` 结尾有 `|| '过程'` 兜底；有思维链时会显示「思考 N 字」，
  有工具时显示分类计数。**不存在"摘要为空"的情况。**
  我最初写这条遗留时没读到那行兜底——**这是我的疏漏，已更正**。

## 结果

**PASS**。空壳过程块不再渲染；8 条用例逐条验证；
顺带确认 `trace` 落盘逻辑没有 bug（是那些轮次真的没做事）。
