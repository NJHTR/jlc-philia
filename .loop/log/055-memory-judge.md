# 第 55 轮 · 记忆判定：确认 / 否决

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 为什么做这一轮

上一轮做完后，记忆**能看但不能操作**：

> 接口能读，但没有"这条对/不对"的入口。
> 而文档给的晋升路径①就是「人类确认」——
> **没有这个入口，候选永远升不了级，记忆永远是猜测。**

## ① 做了什么

### 服务端：`rejectMemory()`

`CANDIDATE → EXPIRED`，强度归零，**否决理由追加到 evidence**。

**〔为什么用 `EXPIRED` 而不是新增 `REJECTED` 状态〕**

文档的 status 闭集只有 `CANDIDATE | ACTIVE | SUPERSEDED | ARCHIVED | EXPIRED`
（记忆 §1.2）。擅自加状态会让所有状态判断的地方都要跟着改。
"被人否决"的语义放进 `evidence` —— **它是一条事实，不是状态机分支**。

**〔为什么不直接删掉〕** 因为"这条被否决"本身是信息：
- 审计链要能回答"为什么我记得/不记得这件事"
- 同一件事反复被抽又被否，能说明**抽取规则有问题**

### 接口：`POST /api/v1/agents/:id/memory/:key/confirm`

请求体 `{ verdict: 'accept' | 'reject', reason?, confidence? }`。

**状态码分两类：**

| 情况 | 状态码 | 为什么 |
|---|---|---|
| 找不到 key | **404** | 目标不存在 |
| 状态不允许（已 ACTIVE 再确认） | **409** | **参数是对的，只是当前状态不允许** —— 这是冲突，不是参数错 |

### 前端：两个按钮

```text
[这条对]  [这条不对]
```

**〔为什么两个按钮而不是一个开关〕** "对"和"错"是**两种结果**，
不是一个布尔值——用一个开关会让人不确定当前状态代表什么。

还有一个状态细节：点了之后按钮变 `…` 并禁用。

> 〔为什么〕否则人会重复点，而第二次会因"已不是 CANDIDATE"报 409
> ——**看起来像 bug**。

## ② 可执行验收

```text
node --test local/dist/test/memory-judge.test.js  → 13/13
node --test local/dist/test/*.test.js             → 723 tests / 722 pass / 0 fail
npx vue-tsc -b                                     → 0 错误
npx vite build                                     → 1.07s
```

端到端（真实 HTTP）：

```text
POST confirm accept → 账本里变 ACTIVE → 接口 counts 从 {candidate:1} 变 {active:1}
                    → 界面会把它标成"影响行为"
POST confirm reject → 账本里变 EXPIRED，理由留在 evidence 里
已 ACTIVE 再确认    → 409 FORBIDDEN
不存在的 key        → 404
```

## ③ 破坏验证

```text
reject 直接删掉而不是标 EXPIRED  → not ok 2、3、4、5、10 挂（5 条）
confirm 不检查当前状态           → not ok 6、11 挂（2 条）
→ 合计 7 条失败，恢复后全绿
```

## ④ 记忆的完整生命周期（本轮之后）

```text
抽取 → CANDIDATE（不影响行为）
        ↓
   人看到它（第 54 轮的面板）
        ↓
   ┌────┴────┐
 点"这条对"  点"这条不对"
   ↓          ↓
 ACTIVE     EXPIRED
（进提示）  （强度归零，理由留档）
   ↓
 影响行为
```

**三条晋升路径里，①（人类确认）现在在界面上走得通了。**
②（独立复现 N=3）在代码里已实现。③（受控试验）未做。

## ⑤ 遗留

- **否决后不能"反悔"**：`EXPIRED` 是终态，人点错了没法恢复。
  〔为什么先不做〕恢复需要"从 EXPIRED 回到 CANDIDATE"的迁移，
  而文档没有给这条边。加它等于改状态机，得先想清楚。
- **面板不显示"已否决"的历史**：`historical` 里含 EXPIRED，但没有单独标出
  "这条是我否决的"。理由在 evidence 里，但界面没展示。
- **`activeDays` 仍恒为 0**：资历到不了"老员工"。
- **抽取质量统计仍未做**（要求 ≥20 次，目前 2 次）。

## 结果

**PASS**。723 tests / 722 pass / 0 fail；
人类确认路径打通（界面 + HTTP）；否决保留追溯信息；
状态机边界有测试钉住；破坏验证 7 条有效。
