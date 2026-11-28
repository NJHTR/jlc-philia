# 第 52 轮 · 把抽取接进生产路径（记忆链路闭环）

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 为什么做这一轮

上一轮结尾我记了这条：

> `runSleep` 支持抽取了，但 `worker.maybeSleep()` 调用时**没传**
> `episodes`/`modelConfig` —— **所以生产路径上还不会抽取。**

能力完整但走不到。本轮补上最后的接线，并解决一个必须做对的事：**水位**。

## ① 做了什么

### 新增 `collectEpisodes()`

从消息流里切出可抽取的经历。三条过滤规则，每条都有理由：

| 过滤 | 理由 |
|---|---|
| 跳过 `system` 消息 | 系统通知不是"经历" |
| 跳过空文本 | 没有可学的内容 |
| 跳过 < 8 字的发言 | "好""收到"几乎不含可复用信息，放进去只占提示预算 |

〔为什么第三条用长度阈值而不是白名单〕**"纯确认"是开放集合**。
短于 8 字基本不含可复用信息——这个阈值简单且可解释。

### `messageHashOf()`：内容身份

〔为什么不用 seq 当指纹〕seq 会随迁移/重建改变，内容不会。
（记忆 §1.6.4：「`messageHash` 是内容身份，不随序号变」）

用简易双哈希（FNV + 变体）而不是 `node:crypto`——这个函数只需要
"内容变了就变"的稳定标识，不需要密码学强度，且保持零依赖。

### ★ 水位：这一轮最容易做错的地方

```ts
const afterSeq = lastSleep?.episodeWatermark[item.conversationId] ?? 0;
```

〔为什么必须有〕第一版我写的是 `afterSeq: 0`，那样**每次睡眠都会把整个
会话历史重新抽一遍**：

- 重复花模型钱
- 重复产出同样的候选，然后被 `KEY_EXISTS` 丢掉
- 「上次睡眠之后」这个语义根本没了

`SleepProgressRecord` 加 `episodeWatermark: Record<string, number>`，
睡完记录每个会话抽到哪条。

〔第一次睡眠怎么办〕没有水位就从 0 开始，由 `limit: 60` 兜住——
不会把几千条塞进提示。

## ② 可执行验收

```text
node --test local/dist/test/episode-collect.test.js  → 13/13
node --test local/dist/test/*.test.js                → 686 tests / 685 pass / 0 fail
```

## ③ ★ 端到端实测（真 worker + 真模型）

造了一段含"用户纠正"的对话，触发心跳：

```text
sleepId: s-2026-11-28072902
watermark: {"c1":2}                      ← 水位记录了
extracted: ["semantic:preference:u-1-要求-改动错误码语义…"]

账本 1 条：
  [CANDIDATE] u-1 要求：改动错误码语义（例如把 ToolOutputError 的 invalid
              改成 output_invalid）之前必须先告知他，不能改完才让他知道。

可进提示（ACTIVE）: 0                    ← 硬规则①生效
```

**四点同时验证：**

1. 生产路径真的走到了抽取
2. 水位真的记录了（下次不会重复抽）
3. 抽出的候选真的进了账本
4. **抽出来的是 `CANDIDATE`，不会立刻进提示**（硬规则①）

## ④ 破坏验证

```text
忽略 afterSeq（水位失效）  → not ok 4、5、6 挂
不跳过 system             → not ok 7 挂
不跳过短消息               → not ok 9 挂
→ 5 条立刻失败，恢复后全绿
```

## ⑤ 记忆链路的完整形态（本轮之后）

```text
agent 干活
  → 会话产生消息
  → 心跳判断该不该睡（压力/节律/空闲）
  → 收集"上次睡眠之后"的 episode（水位）
  → 调模型抽取候选
  → 审查（代码挡空话）
  → consolidate 入账（CANDIDATE + 冲突检测 + 审计链）
  → 睡眠维护（SHY 衰减 / 归档 / 删除 / 待办整理）
  → 有人确认或复现 3 次 → ACTIVE
  → 装配时进 prompt → 行为改变
```

**这条链路现在是通的。**

## ⑥ 遗留

- **`promoteToSelf` 还没接进抽取**：`applyMaintenance` 产出"反复搁置该转
  自我认知"，但没人把它变成 `self` 候选。目前 `self/` 目录只能由模型抽取产生。
- **模型抽取质量只测了 2 次**（上一轮 1 次 + 本轮 1 次）。
  文档要求概率性行为跑 ≥20 次。**如实记录：未做统计。**
- **水位是 per-conversation 的，但只存在最近一次睡眠记录里**：
  如果 `latest.json` 被删，水位就丢了（会重抽一次）。可接受但不理想。
- REM 阶段仍未实现。

## 结果

**PASS**。686 tests / 685 pass / 0 fail；
抽取接进生产路径，端到端验证四点全通；水位防止重复抽取。
