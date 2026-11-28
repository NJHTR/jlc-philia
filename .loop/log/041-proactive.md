# 第 41 轮 · PROACTIVE 骨架（心跳）—— 为阶段 C 补上"等待时机"

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。
> 本轮**调整了顺序**：先做 F 的骨架，再回来验证 C。理由见下。

## ⓪ 为什么调顺序

第 40 轮（阶段 C）把"在场事实"放进了上下文，但行为实测仍是 5/5 全员回。
A/B 对照证明：**明确说"不用回"时它真的沉默了**——所以不是 bug、不是提示缺失，
是**弱信号不足以对抗强信号**。

本轮的推论：**抢答的根因不只是"不知道别人在场"，而是"没有等待这个选项"。**
它必须当场决定说或不说，没有"等下看看有没有人接"的时机。
`pendingSet` 阶段 B 已经有了，但没有触发它被重新审视的时机。

所以先做心跳（F 的骨架），让"等待"成为可行路径。

## ① 读代码发现的三个致命缺口

心跳骨架一直存在（`heartbeatMs`、`HEARTBEAT` 唤醒源、`setInterval`），
但**从来没真正工作过**，因为三个缺口叠在一起：

### 缺口 ①：心跳用 `conversationId: ''`

```ts
this.notifyWith({ agentId, conversationId: '', source: 'HEARTBEAT', ... })
```

`collectSegments` 在会话为空时直接返回 `[]` → **醒了等于没醒**。

### 缺口 ②：`conversations()` 恒为 `[]`

`worker-factory` 里写的是 `conversations: async () => []`，
所以 worker 根本不知道自己参与了哪些会话。

### 缺口 ③：装配的 watermark 用 `wake.seq ?? 0`

心跳的 `seq` 是 `null`（运行时 §3.1），于是 `?? 0` 让 `visible = []`——
**所有消息都落在"未来"**。即使前两个缺口修好，它仍然什么都看不到。

**这三个缺口在"被动应答"时代都看不出来**，因为没人靠心跳做事。
主动巡视一开始，它们是致命的。

## ② 做了什么

| 改动 | 位置 | 为什么 |
|---|---|---|
| 新增 `listConversationsFor(root, actorId)` | `conversation.ts` | PROACTIVE 得先知道"我在哪些会话里"。扫目录而不是维护索引——索引会与实际不一致，而文件系统本身就是权威 |
| `conversations()` 真扫目录 | `worker-factory.ts` | 填补缺口② |
| 心跳按会话排唤醒（每次最多 3 个，字母序轮转） | `worker.ts` | 一次唤醒只能服务一个会话；不设上限会让队列瞬间变长 |
| 心跳的 watermark 用**消息流末尾** | `agent-chat.ts` | 填补缺口③ |
| 装配 watermark 与 collectSegments 同步 | `runtime.ts` | 否则出现"段被收集了又被滤掉"的空上下文 |

### 心跳**不伪造 seq**

`wake.seq` 保持 `null`。给心跳塞一个假 seq 会污染唤醒留痕——
心跳不是被某条消息触发的，写个假 seq 会让人误读因果。

## ③ 可执行验收

```text
node --test local/dist/test/heartbeat.test.js  → 7/7
node --test local/dist/test/*.test.js          → 514 tests / 513 pass / 0 fail
```

真实 API 端到端（开 `heartbeatMs=15000`）：

```text
心跳唤醒记录：conversationId=c1 | decision=WAIT
装配失败: 无
空会话 id: 无
```

## ④ ★ 关键行为结果：等待时机出现了

要求 agent defer 一条消息，然后观察它的心跳决策序列：

```text
心跳决策序列: WAIT → WAIT → WAIT → BURST
```

**它自己睡了三次心跳（选择不说话），第四次才开口。** 它说的是：

> "心跳醒了，看了任务板：还是只有那封客户催款函（t-letter），状态 stalled——
> 缺客户名、合同号……我和 a-writer 都拒了，也没人认领……
> seq 144 这条本身只是让我 defer 的指令，没有实质内容，我这就结掉。"

**三件事同时被验证：**

1. **它能自己醒来**（不依赖人叫）
2. **它能选择不说话**（连续 3 次 WAIT），而不是每次都抢答
3. **它在自主巡视**（"看了任务板"）

这就是阶段 C 缺的那一环：**"现在不说话、等下再看"成了可行路径。**

## ⑤ 破坏验证

把心跳 watermark 退回 `wake.seq ?? 0`：

```text
not ok 4 - ★ 心跳唤醒时能看到最新消息（seq=null 不能导致空上下文）
not ok 5 - ★ 心跳的装配结果非空
→ 2 条立刻挂，恢复后全绿
```

## ⑥ 一个写注释时踩的坑（值得记）

给 `listConversationsFor` 写注释时提到 `` `mirror/*/meta.json` ``。
注释里这个 **`*/` 提前关闭了块注释**，后面的文字被当成代码，
其中的反引号开启了模板字面量，最终报 `TS1160: Unterminated template literal`
在文件**末尾**（离真正原因 30 行远）。

排查走了三步弯路：数反引号（配平）→ 查块注释配对（发现 `*/` 多一个）→ 定位到那一行。

**教训：注释里不要写含 `*/` 的路径通配符。** 报错位置和原因位置可以毫无关系。

## ⑦ 遗留

- **`skippedReason` 还是空的**：WAIT 的留痕里没有"为什么不说"。
  文档 §3.2 说这是"唯一能回答'它刚才为什么不出声'的方式"。留给后续轮次。
- 心跳间隔与上限（3 个会话/次）是常量，未做成配置。
- 本轮的 BURST 是在心跳里发言——**agent 主动发起话题**了。
  这比"被动应答"进了一步，但也意味着可能出现"没人问它也说话"，
  需要观察是否会变成噪音（文档 §18.2「退化闲聊」风险）。

## 结果

**PASS**。514 tests / 513 pass / 0 fail；心跳三缺口全修；
行为上首次观察到 `WAIT → WAIT → WAIT → BURST`——agent 自己选择了等待。
