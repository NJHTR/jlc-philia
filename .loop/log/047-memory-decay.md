# 第 47 轮 · 阶段 E4：遗忘（SHY）+ EPISODIC 删除闸门 + 睡眠整理待办

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 先读文档，发现一处**文档内部矛盾**，必须选边站

| 位置 | 说法 |
|---|---|
| 记忆 §1.6.6 | 「每次被检索: `strength += 0.2`（上限 1.0）」 |
| 记忆 §1.6.5 末 | 「上一版写"被检索则强度 +0.2"——**这是错的**：检索了但没用上也在强化。正确做法是只在 `memory_use.outcome = helpful` 时增强。」 |

**两处直接冲突。** 本轮按 §1.6.5 实现——理由是：它是**显式的自我纠正**并给了理由，
而 §1.6.6 那段是它要纠正的旧文字（文档保留了旧段落但没删，这是文档瑕疵，不是两种都对）。

**这个选择被测试钉住了**：如果有人照旧文字改回来，`memory-ledger` 的
「只被读过不改强度」「只有 helpful 才增强」两条会立刻挂。

## ① 做了什么

新增 `local/src/memory-decay.ts`：

| 函数 | 作用 |
|---|---|
| `decayedStrength()` | SHY 曲线：`strength₀ × exp(−λ × daysSinceRecall)` |
| `applyShyDecay()` | 批量衰减 + 归档判定（纯计算，不写盘） |
| `checkEpisodicDeletion()` | EPISODIC 删除的三道闸门 |
| `triagePending()` | 睡眠整理待办（丢弃/留下/转认知） |
| `repeatedDeferToShield()` | 反复搁置 → 可证伪的 shield 五段 |
| `planSleepMaintenance()` | 一次睡眠的全部计划 |

### SHY 参数（照文档）

```text
λ: EPISODIC 0.30 / SEMANTIC 0.02 / PROCEDURAL 0.01 / RELATION 0.03
归档: strength < 0.10 → ARCHIVED
删除: ARCHIVED 且 90 天未检索 → 物理删除
```

**〔为什么用"距上次检索"而不是"距创建"〕** 记忆的价值取决于**最近是否被用到**。
三年前创建但昨天还在用的规律，比昨天创建但没人提的猜测更该留下。

**〔为什么终态不衰减〕** ARCHIVED 已不在检索范围；EXPIRED / SUPERSEDED 是终态。

### EPISODIC 删除的三道闸门

```text
① 引用它的 SEMANTIC 已 ACTIVE
② 该 SEMANTIC 的 evidence 里有 excerpt
③ 距晋升已过 7 天冷却期
```

**〔为什么③〕** 文档：「刚提炼出的规律可能是错的。立刻删证据，
后来发现规律错了就**无法回溯原始情况**。」

**〔为什么不同过闸门就只是下调强度〕** 因为"暂时不该删"和"这条没价值"是两件事。
下调强度让它自然退出检索，但不销毁证据。

### 睡眠整理待办：三类处置，**没有"强制回复"**

协作 §9.1：「清理不是"超时强制回复"（那是限制），而是**整理**」。

| 处置 | 条件 |
|---|---|
| `PROMOTE_TO_SELF` | 搁置 ≥3 次且原因一致 → 变自我认知 |
| `DROP` | 超过 7 天未处理 → 承认它不再重要 |
| `KEEP` | 其余 → 留到下次醒来 |

**〔为什么要求"原因一致"〕** 三次搁置但原因各异，说明是好几件不同的事，
不该压成一条人格判断。只有同一类原因反复出现才是模式。

## ② 一个判据本身恒真的 bug（测试暴露）

闸门②第一版的判据是：

```ts
const withExcerpt = activeSemantic.filter((e) => /[:：]/.test(e.evidence));
```

**问题**：记忆 key 本身就带冒号（`episodic:q1:12`），所以**任何引用都能通过**——
这个判据**结构上恒真**，等于闸门②从未生效。

第一次测试甚至没抓到它，因为我写错了测试文本（`'episodic:q1:12 但没有任何冒号分隔的快照'`
冒号后面确实有内容）。两处都改了：

- 判据改成 `hasExcerpt()`：检查**冒号后面是否有实质内容**，纯地址形状（`q1:12`）不算
- 测试文本改成真正的"无快照"形状（只有 `episodic:q1:12`）

> 这是本轮最有价值的发现：**一个恒真的守卫比没有守卫更危险**——
> 它让人以为检查过了。

## ③ 可执行验收

```text
node --test local/dist/test/memory-decay.test.js  → 20/20
node --test local/dist/test/*.test.js             → 609 tests / 608 pass / 0 fail
```

## ④ 破坏验证

```text
λ 不分层（全用 SEMANTIC 的 0.02）  → not ok 2、not ok 6 挂
闸门②不再检查 excerpt              → not ok 10 挂
反复搁置不转认知                   → not ok 14 挂
→ 4 条失败，恢复后全绿
```

## ⑤ 遗留

- **维护还没有入口**：`planSleepMaintenance()` 产出计划，但没有调度器调用它。
  需要接进睡眠流程（目前睡眠只有心跳，没有"入睡"这个动作）。
- **归档/删除只算不写**：函数返回计划，没落盘到账本。要让它们生效需要
  一个 `applyMaintenance()` 把计划写回（本轮刻意分开，便于测试）。
- **待处理集里没有 `deferCount` 字段**：`pendingSet` 目前只是 `number[]`（E2 时定的）。
  `triagePending` 需要的 `deferCount` / `lastReason` 现在没有来源。
  **这是 E4 与 B 之间的一个真实缺口**，需要扩展游标结构。
- **冲突"醒来后问人"仍未做**（E3 遗留）。

## 结果

**PASS**。609 tests / 608 pass / 0 fail；
SHY 分层衰减与三道闸门按文档实现；
发现并修复了一个**恒真的守卫**（比没有守卫更危险）；
待办整理三类处置均不含"强制回复"。
