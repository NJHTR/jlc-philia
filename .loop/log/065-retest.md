# 第 65 轮 · 实测复测：三个真实发现

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 这一轮做的事

启动真实服务，发 4 条群聊提问，检查：
1. 同题抢答记忆是否产生
2. 产生的记忆质量如何
3. `silence-stats` 指标是否变化

**三个发现，两个是 bug。**

## ① bug：话题用错来源

第一次实测产出的记忆是：

```text
在群里被问到「会话里有人说了一句，我看看要不要接」时，
我和 a-code 对同一条消息（seq 220）各自都说了一遍，内容重叠
```

**「会话里有人说了一句，我看看要不要接」是 `wake.reason`** ——
唤醒路由生成的**固定短语**，跟这条消息在说什么**毫无关系**。

**后果**：这句话既不能指导行为也无法证伪 —— **正是 §17 #34 否决的空话形状**。

### 修法

话题改为读**消息原文**：

```ts
const topic = await this.readMessageText(wake.conversationId, wake.seq);
```

加了回归测试，破坏验证精准命中（not ok 8）。

## ② ★ 真实发现：`a-code` 真的从工具失败中学到了

```text
[CANDIDATE] 在同一轮里对 `grep` 连续失败 3 次（失败码 invalid），
            出错的参数是 pattern, path, maxMatches
```

**这是第 59 轮的机制第一次在真实数据上产出。**

值得注意的是：它抓到的是**真实的 bug** —— `grep` 参数被判定为 `invalid`
三次，说明我给的参数形状有问题。**这条记忆是真的、可核对的。**

## ③ bug：`DECISION_FAILED` 占了一半

`a-writer` 最近 8 次唤醒：

```text
MESSAGE seq=245 DECISION_FAILED
MESSAGE seq=250 DECISION_FAILED
MESSAGE seq=251 DECISION_FAILED
MESSAGE seq=256 WATCH
MESSAGE seq=257 BURST
MESSAGE seq=264 DECISION_FAILED
MESSAGE seq=267 WATCH
MESSAGE seq=271 BURST
```

**4/8 是 `DECISION_FAILED`** —— 模型调用失败，连决策都没做出来。

〔为什么这是问题〕它此前被当作"可接受的偶发"。**50% 的失败率不是偶发。**
而且 `serve.err` 里**没有任何错误输出** —— 失败被静默吞掉了。

**这是本轮最重要的发现。** 它意味着：一半的唤醒什么都没做，白烧调用。

## ④ 同题抢答记忆没有新增 —— 并发不对称被实测证实

`a-code` 和 `a-writer` 在 seq 271/273 上**都 BURST 了**，
但**没有产生新的 overlap 记忆**。

原因正是第 64 轮写进注释的那个不对称：

> 两个 agent 几乎同时跑完，**谁也没有看到对方的发言记录**
> （`markSpoke` 在对方检测之后才写入）。

**这不是 bug，但它意味着这条机制在"同时抢答"这个最需要它的场景下失效。**

**这是重要的负面结论**：C 的"经验路径"在最关键的场景上不起作用。

## ⑤ 可执行验收

```text
node --test local/dist/test/overlap-wire.test.js  → 9/9
node --test local/dist/test/*.test.js             → 800 tests / 799 pass / 0 fail
破坏验证：话题改回 wake.reason → not ok 8 挂
```

## ⑥ C 阶段的最终判断（有实测支撑）

| 尝试 | 机制 | 实测结果 |
|---|---|---|
| 40 | 静态在场（谁被叫醒） | 5/5 |
| 60 | 动态在场（谁正在处理） | 5/5 |
| 63-65 | 事后经验（同题抢答记忆） | **同时抢答时用不上** |

**C 的行为目标未达成，且我找到了它是结构性的原因：**

> 所有 agent 并发运行，**"别人也在说"这个事实在任何单一 agent 的决策时刻都不成立** ——
> 要么还没发生（同时跑），要么已经过去（后跑）。
> 前者无法感知，后者已被第 61 轮证明只占 3–6%。

## ⑦ 遗留

- **`DECISION_FAILED` 50% 未修**（本轮发现，需要下一轮）。
- `pruneSpeakers` 仍没有调用方。
- `a-writer` 那条空话记忆还在账本里（`CANDIDATE`，不会进提示，但应清理或重建）。

## 结果

**PASS（实测完成）**。800 tests / 799 pass / 0 fail；
修掉一个"用唤醒理由当话题"的 bug（会让记忆变空话）；
**得到 C 阶段最重要的负面结论：经验路径在同时抢答场景下失效**；
**发现一个更严重的问题：`DECISION_FAILED` 占 50%**。
