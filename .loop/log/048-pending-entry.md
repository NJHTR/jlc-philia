# 第 48 轮 · 补齐「待办条目化」—— E4 与 B 之间的结构缺口

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 为什么要做这一轮

上一轮（E4）结束时我记了一条缺口：

> `pendingSet` 目前是 `number[]`（E2 时定的），而 `triagePending` 需要
> `deferCount` / `lastReason`。**E4 的函数写好了，但没有数据来源。**

这不是"实现遗漏"，是**阶段之间留下的结构缺口**：
阶段 B 只需要"记得有这条"，阶段 E4 需要"记住搁置了几次、为什么"。
两次设计之间没人回头升级结构，于是 E4 变成了「算得对但没人调用」。

## ① 做了什么

把 `Cursor.pendingSet` 从 `number[]` 升级为 `PendingEntry[]`：

```ts
interface PendingEntry {
  seq: number;
  since: string;        // 首次搁置时间（判断"过期"）
  deferCount: number;   // 搁置次数（判断"反复"）
  lastReason: string;   // 最近一次理由（判断"是不是同一类事"）
}
```

**三个字段都来自"醒来后要不要回它"这个决定本身**，不是额外的记账负担。

### defer 现在带理由

`defer(root, conv, actor, seq, { reason, now })`：

- 首次 → 建条目，记 `since` 与 `reason`
- 再次 → `deferCount += 1`，刷新 `lastReason`（空理由不覆盖已有理由）

### 理由从哪来

`runTurn` 在本轮把所有 `defer` 动作补上 `reason: input.decision.reason`。

〔为什么在这里附〕驱动层只有动作、没有理由。而"为什么先不回"是判断
"反复搁置"的唯一依据。**没有它，待办只能记次数、记不出模式。**

〔为什么用 decision.reason 而不是给 defer 加输出字段〕动作闭集里
`defer` 只有 `seq`；加字段会改变模型的输出契约。而"这一轮为什么这么做"
本来就是 decision 层面的信息。

**我先试过一个更差的写法**：在 `worker-factory` 里用模块级变量
`currentTurnReason` 传递。编译能过，但那个变量**从未被赋值**——
接线还是没通。改成从 `TurnAction` 带过去，依赖方向才清楚。

### 渲染也升级

待办段现在显示搁置次数与上次理由：

```text
- seq 47（已搁置 3 次） · u-1 · 3 小时前：帮我查一下验收单｜上次搁置理由：缺要件
```

〔为什么显示次数〕它是"反复搁置"的唯一可见信号，也是 agent 判断
"这条我是不是一直在躲"的依据。

## ② ★ 兼容旧格式（这一轮最容易做坏的地方）

第 35 轮 `detail` 格式变更时我踩过一次：**改了数据结构没处理历史数据，
旧消息全部渲染成空白**。这次必须避开同一个坑。

`normalizePending()` 同时接受两种形状：

| 输入 | 处理 |
|---|---|
| `number`（旧） | 补 `since = EPOCH`、`deferCount = 1`、`lastReason = ''` |
| `{ seq, since, deferCount, lastReason }`（新） | 校验后采用 |

〔为什么旧条目的 `since` 用纪元时间〕因为不知道它什么时候被搁置，
**保守地当作"很久以前"**——让整理逻辑能把它纳入"过期"判断，
而不是假装它刚被搁置（那会让它永远不被清理）。

〔为什么 `deferCount` 给 1 而不是 0〕它确实被搁置过一次，这是事实。

## ③ 可执行验收

```text
node --test local/dist/test/pending-entry.test.js  → 11/11
node --test local/dist/test/*.test.js              → 620 tests / 619 pass / 0 fail
```

改结构时波及 9 条旧测试（断言 `pendingSet` 是数字数组）。逐个改成
`pendingSet.map((e) => e.seq)` —— 那些测试本来要断言的也只是 seq 列表。

## ④ 破坏验证

```text
不兼容旧格式（只认对象）  → not ok 5、not ok 6 挂
deferCount 不累计         → not ok 2、not ok 3、not ok 8 挂
→ 5 条立刻失败，恢复后全绿
```

## ⑤ 一个端到端证据

新增的那条测试是真正的接线验证：

```text
★ 真实游标可以直接喂给 triagePending（E4 与 B 的缺口已补）

defer 三次（同理由） → loadCursor → triagePending
→ disposition = PROMOTE_TO_SELF，seq = 7
```

**这条测试就是"缺口已补"的证据**——之前这条路走不通，因为游标里没有次数。

## ⑥ 遗留

- **睡眠维护仍然没有入口**：`planSleepMaintenance()` 产出计划，
  但没有任何调度器调用它；归档/删除也不落盘。
  这是**最后一个结构缺口**：现在数据齐了、算法齐了，缺的是"谁来跑"。
- **"睡眠"这个动作本身还不存在**：只有心跳（醒来），没有入睡。
- 冲突"醒来后问人"仍未做（E3 遗留）。
- 抽取（消息 → 候选）仍未调模型（E2 遗留）。

## 结果

**PASS**。620 tests / 619 pass / 0 fail；
待办条目化且兼容旧数据；E4 的 `triagePending` 终于有真实数据来源。
