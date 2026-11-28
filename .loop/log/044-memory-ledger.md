# 第 44 轮 · 阶段 E1：记忆账本

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。
> 三分法记忆的**地基**：状态机 + 三条硬规则 + 资历公式。

## ⓪ 先读文档

| 章节 | 读到了什么 |
|---|---|
| 记忆 §1.2 账本字段 | `key / layer / scope / scopeRef / canonicalText / status / confidence / provenance / evidence / supersedesId / expiresAt / importance / strength / lastRecalledAt` |
| 记忆 §1.3 三条硬规则 | CANDIDATE 永不进提示；confidence 只来自确认与结果；expiresAt 到期自动 EXPIRED |
| 记忆 §1.4 增量巩固 | 索引超 200 行**不拒绝写入**，返回提示要求重写 |
| 记忆 §1.5 资历 | `level = 0.40×semantic/200 + 0.30×procedural/50 + 0.20×relation/30 + 0.10×days/60` |

**一处修正**：我计划里写的状态是 `CONFLICT`，文档里是 **`SUPERSEDED`**
（被新证据取代，不是"冲突待解"）。按文档实现。

## ① 做了什么

新增 `local/src/memory-ledger.ts`：

- 账本读写（带锁、原子写）
- `addMemory` / `confirmMemory` / `supersedeMemory` / `touchMemory` / `expireDue`
- `loadForPrompt` —— **进提示的唯一闸门**
- `computeConsolidationLevel` —— 资历派生值

### 三条硬规则在代码里怎么落地

**① CANDIDATE 永不进提示**

`loadForPrompt()` 里只有一处过滤 `status === 'ACTIVE'`。

**〔为什么集中在一个函数〕** 如果各处自己 `filter(status === 'ACTIVE')`，
迟早有人漏写一次，让 CANDIDATE 混进上下文。集中在一处，测试只需盯一处。

**② confidence 只来自确认与结果**

`addMemory` 里：
```ts
if (entry.status === 'CANDIDATE' && entry.confidence > 0.5) throw FORBIDDEN
```

**〔为什么这条是硬错误而不是警告〕** "出现次数多"不等于对（文档原话：
这是 EasyCode 明确禁止的捷径）。如果允许生成时写 0.95，
那"确认"这一步就形同虚设，记忆会自我强化。

**③ expiresAt 到期自动 EXPIRED**

`expireDue()` 幂等；`confirmMemory` 时清空 `expiresAt`（ACTIVE 不该过期）。

### 一个设计决定：默认状态是 CANDIDATE

`addMemory` 的 `status` 默认 `CANDIDATE`，**不是 ACTIVE**。

〔为什么〕默认 ACTIVE 会让每一条新记忆**立刻影响行为**，
那就是自我强化的入口。必须先经过确认。

### 取代而不是删除

`supersedeMemory` 把旧的标 `SUPERSEDED`、新的带 `supersedesId`，
**旧的留在账本里**。依据：记忆 §1.6.5「只有原始证据能推翻原始证据」——
删掉旧的会让"为什么以前这么认为"变成不可追溯。

### 资历只数 ACTIVE

`computeConsolidationLevel` 只统计 `status === 'ACTIVE'`。

〔为什么〕CANDIDATE / EXPIRED / SUPERSEDED 不代表当前能力。
把 CANDIDATE 算进去会让"刚生成的猜测"立刻抬高资历——
那正是硬规则 ① 要防的自我强化。

## ② 可执行验收

```text
node --test local/dist/test/memory-ledger.test.js  → 18/18
node --test local/dist/test/*.test.js              → 548 tests / 547 pass / 0 fail
```

## ③ 破坏验证

```text
去掉 loadForPrompt 的状态过滤（CANDIDATE 会进提示）
  → not ok 1（默认 CANDIDATE 不进提示）、not ok 3（EXPIRED/SUPERSEDED 不进提示）
  → 2 条立刻挂

去掉 CANDIDATE 置信度上限
  → not ok 4（不能直接写高置信度）
  → 1 条立刻挂

恢复后全绿
```

## ④ 测试自己写错了两次（记录）

**第一次**：「EXPIRED/SUPERSEDED 不进提示」里我把 `rule:c` 也 `confirm` 了，
结果它变成 ACTIVE、`expiresAt` 被清空，当然不会到期。
**测试预期错，不是代码错。** 改成刻意不确认 c。

**第二次**：「资历分段边界」我以为 `activeDays: 60` 就该是"老员工"。
**算错了**——公式里天数只占 0.10 权重，单靠天数最多到 0.10 < 0.15，仍是"新人"。
改测试的同时补了一条更重要的测试：

```text
★ 资历不能靠"待得久"刷上来（空账本哪怕 3650 天，level 也不得超过 0.10）
```

> 这条测试防的是：将来有人把 activeDays 权重调大，
> 出现"什么都没学到但资历很高"的假象。

**第三次**：`0.4 + 0.3 + 0.2 + 0.1` 在 IEEE754 下不精确等于 1，改用容差断言。

## ⑤ 遗留

- **索引文件 `MEMORY.md` 还没生成**：本轮只做了账本（状态机），
  索引与详情文件的渲染属于 E2/E3。
- **`layer=EPISODIC` 的自动清理没做**：记忆 §1.6.6 说 EPISODIC
  提炼后应主动删除，那是 E4（SHY）的事。
- `provenance.via` 里 `TRANSFER`（跨 agent 投递）还没有产生方。
- **账本还没有接进装配**：`loadForPrompt` 写好了但没被 `collectSegments` 调用。
  这是 E3 的接线（生成索引后注入上下文）。

## 结果

**PASS**。548 tests / 547 pass / 0 fail；
三条硬规则各有测试且破坏验证有效；资历公式按文档实现。
