# 第 71 轮 · 实现 5.3 + 5.4：agent 确认只计复现，且判同源

> 设计依据：[`docs/memory-share-design.md`](../docs/memory-share-design.md) §5.3 / §5.4。
> 用户要求：「你来好好设计一下，不要猜测，参考 docs/ dsh/codex/claudecode/easyCode」，
> 设计稿经他确认后「来吧」。

## ⓪ 这一轮解决什么

用户问：「**有可能不是发给人的呢？agent 直接也可以吧**」

答案：**可以，但后果不同。**

| 收件方 | 处置 | 结果 |
|---|---|---|
| **人** | 接受 | 直接 `ACTIVE`（记忆 §1.6.5 路径①） |
| **agent** | 接受 | **只计一次复现，仍为 `CANDIDATE`** |

## ① 三条依据（不是我的偏好）

1. **记忆 §1.6.5 路径①的名字就叫「人类确认」。** 文档把人写进了路径名。
2. **记忆 §1.6.5：「`confidence` 只来自确认与结果」。**
   agent 的同意既不是人的确认，也不是"结果"（它没让这条记忆去干活）——
   **它是另一个样本**，属于路径②。
3. **协作 §18.2「知识污染」**：A 猜的 → B 信了 → C 引用 → **变成事实**。
   如果 agent 的同意直接给 `ACTIVE`，这条风险会加速。

## ② 两个实现要点

### 5.3 晋升分级

```ts
const isAgent = by.startsWith('agent:');   // 约定前缀，不引入枚举

if (isAgent) {
  entry.reproductionCount += 1
  // confidence 不动 —— §1.6.5「只来自确认与结果」
  // status 不动，除非达到 N=3
} else {
  entry.status = 'ACTIVE'
  entry.confidence = options.confidence ?? 0.8
  entry.provenance.via = 'USER_CONFIRMED'
}
```

### ★ 5.4 同源判定

记忆 §1.6.5 路径②要求「在**新的** episode 上再观察到一致结论」。

```ts
const existing = new Set(entry.evidenceKeys ?? [])
const fresh = incoming.filter((k) => !existing.has(k))

if (fresh.length === 0) {
  // 同源附和：留痕，但不计复现
  entry.evidence = appendEvidence(entry.evidence,
    `${by} 同源附和（证据与已有重复，不计复现）`)
} else {
  entry.evidenceKeys = [...existing, ...fresh]
  entry.reproductionCount += 1
}
```

> **三个人听到同一句谣言，不等于三个人验证过它。**

## ③ 一个实现时必须补的漏洞

第一版跑测试挂了 4 条。原因：**`addMemory` 没有把 `evidenceKeys` 落进账本。**

后果很具体：

> 记忆诞生时如果没记下"它基于哪几份证据"，
> 后来有人拿着**同一批证据**来"确认"，系统会**把它当成新观察**。
> 那就是把知识污染从后门放进来。

修法：`AddMemoryInput` 加 `evidenceKeys?: string[]`，`addMemory` 落进条目，
并初始化 `reproductionCount: 0`。

## ④ 可执行验收

```text
node --test local/dist/test/memory-share.test.js  → 12/12
node --test local/dist/test/*.test.js             → 841 tests / 840 pass / 0 fail
```

**十二条断言，四条最关键：**

```text
② agent 确认一次 → 状态仍是 CANDIDATE（不直接生效）
③ agent 确认不动 confidence
⑤ 同源附和**不计**复现（三个 agent 只看到同一份证据 → count 仍是 0）
⑦ 有**新证据**才算独立复现
```

另外还有：
```text
⑨ 3 次独立复现才升 ACTIVE
⑩ 复现凑够后置信度 0.7，低于人确认的 0.8
⑪ 已 ACTIVE 的不能再被 agent 确认
⑫ 没给 evidenceKeys 的 agent 确认 = 同源附和
```

**第 ⑫ 条值得说**：没有证据支持的"我同意"就是没有新观察。
这是刻意的严格 —— 宁可少算一次复现，也不要让空口同意推进状态机。

## ⑤ 破坏验证

```text
agent 确认也直接给 ACTIVE   → 8 条挂
不做同源判定（任何同意都算） → 同上，8 条
→ 恢复后全绿
```

**8 条**，不是 1–2 条 —— 说明这两道闸门被测试**均匀地覆盖**了，
而不是"只有一条测试碰巧挡住了"。

## ⑥ 遗留

- **`share_memory` 工具本身还没实现。** 本轮只做了 `confirmMemory` 的分级与判定，
  也就是"收到确认之后怎么处理"。**投递通道（`to=agent` → PeerBus）还没接。**
- **`revokeBySource` 没做**（§5.6）。来源被证明不可靠时，还不能一次撤掉整批。
- **`provenance.via` 的 `PEER_SHARE` 值没加**（§5.5）。当前 agent 投递的记忆
  还沿用原 `via`，撤销时无法按来源批量筛。
- **HTTP 的 confirm 端点还没暴露 agent 确认**：`serve.ts` 里仍然只有
  `verdict: 'accept' | 'reject'`，没有"以 agent 身份确认"的入口。
  这是刻意的——**先让账本层正确，再决定接口**。
- 复现达到 N=3 后 `confidence = 0.7` 这个数值是**设计选择，不是文档规定**。
  文档只说"低于人类确认"，没说具体值。

## 结果

**PASS**。841 tests / 840 pass / 0 fail；
agent 可以确认记忆了，但**只计复现、不直接生效**；
同源判定落地，堵住"三个同源附和变成 N=3"的知识污染路径；
破坏验证 8 条命中。
