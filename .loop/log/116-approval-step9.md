# 第 116 轮 · 第二段第 9 步：审批四态 + fail-closed + 路由

> §17 第 9 步，验收 9。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/approval.ts` | **372 行**，零依赖 |
| `local/test/approval.test.ts` | **27 条测试** |
| `.loop/destroy-approval.cjs` | 破坏验证（10 条） |

## ② ★★ fail-closed 是这一步的核心

### 依据（被否决设计 #45 / #46）

> **审批结果用布尔** → 错。"不能做"和"要问一下"是两件事 → 三态。
> **审批不可用时放行** → 错。**"没人管"不等于"允许"** → fail-closed。

### 落点

```ts
export function isApproved(outcome: ApprovalOutcome): boolean {
  return outcome.kind === 'allow';      // ← 只有 allow 放行
}
```

**`timeout` / `unavailable` 都按 deny。**

**验收 9 的四条测试**：

| 场景 | 结果 |
|---|---|
| 人没给结局 | `deny` / `approval-unavailable` |
| 审批超时 | `deny` / `approval-timeout` |
| 审批方不可用 | `deny` / `approval-unavailable` |
| 人明确拒绝 | `deny` / `approval-denied` |

**破坏 ①②③④ 各抓到 1–2 条。**

## ③ ★★★ auto-review 的权力边界（本轮最重要的设计决定）

### codex 的做法

> `auto_review` uses a carefully prompted subagent to gather relevant
> context and apply a **risk-based decision framework** before approving
> or denying the request.

**照抄会得到 "AI 批准 AI" 的回路。**

### 我们的收窄

```text
auto-review 只能做两件事之一：
  ① 快速放行低风险
  ② 把高风险升级给人
```

**它不能代替人做高风险决定。**

### 三层保护（不只是"写文档说不行"）

| 层 | 机制 |
|---|---|
| **路由层** | `risk === 'high'` → **强制 user**，即使配了 auto-reviewer |
| **裁决层** | `checkAutoReviewAuthority` 拦下"高风险 + allow" |
| **结局层** | 越权时返回 `unavailable`（不是 `allow`） —— fail-closed |

**破坏 ⑤（越权校验条件反了）抓到 4 条**
**破坏 ⑥（高风险也路由给 auto-review）抓到 4 条**

## ④ ★ 为什么 escalate 不产生结局

```ts
export type AutoReviewVerdict =
  | { kind: 'allow'; reason: string }
  | { kind: 'escalate'; reason: string };
```

**只有两个选项，没有 "deny"。**

〔为什么〕auto-review 不该替人做**否定**判断 —— 它可能误杀。
**拿不准就升级**，让人来拒。

**破坏 ⑨（escalate 直接产生 allow）抓到 2 条。**

## ⑤ ★ 审批必须落盘

事后要能回答 "**谁批准了这条命令**"。

**记录含被拒的** —— 破坏 ⑩（不记录被拒的）抓到 1 条。

**接口在类型里可见**：

```ts
export interface ApprovalSink {
  record(entry: Omit<ApprovalRecord, 'seq'>): void;
}
```

〔为什么在内存里而不在这里写文件〕本模块是纯逻辑，写文件属于存储层。
但**接口在这里定义**，让"必须落盘"这件事在类型上可见。

## ⑥ ★★ 两种"破坏无效"，两种不同的原因

### ⑤⑥ 编译失败：`risk === 'impossible'`

TS 报 **TS2367**：「types 'RiskLevel' and '"impossible"' have no overlap」。

**这其实是好事** —— 说明类型足够严，手写不可能的值被编译器拦住。

**改法**：
- ⑤ 改成 `risk === 'low'`（类型合法，但语义反了 —— 高风险不再被拦）
- ⑥ 改成"保留 high 判断但路由目标换 auto-review"（**这正是"AI 批准 AI"**）

**两条都抓到 4 条。**

### 与上一轮的对比

| 轮 | 破坏失效原因 | 教训 |
|---|---|---|
| 99 / 112 / 115 | `if (false)` 改变类型推断 | 破坏必须能编译 |
| **116** | `'impossible'` 与 `RiskLevel` 无交集 | **类型太严时，破坏要用"语义错"而非"值不存在"** |

**两种都指向同一件事：破坏代码必须能通过类型检查。**

## ⑦ ★ 一个诚实的说明

测试 `高风险 + auto-review 试图放行 → 闸门仍然拒绝` 里我写了注释：

> 注意：高风险会**先被路由到人**，所以这里的 autoReviewVerdict 不生效；
> 人没给结局 → unavailable。这本身也是一条正确路径。

**这条测试实际验证的是"路由层"，不是"裁决层"。**
裁决层由 `checkAutoReviewAuthority` 的独立测试验证。

**〔为什么不把它写成"裁决层生效"〕** 那会是一句假话 ——
在真实路径上，高风险的 `autoReviewVerdict` 根本到不了裁决层。
**路由层先拦住了。**

## ⑧ 破坏验证：10 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | timeout 放行 | 1 条 |
| ② | unavailable 放行 | 1 条 |
| ③ | 人没响应时放行 | 2 条 |
| ④ | isApproved 把 timeout 算批准 | 1 条 |
| ⑤ | 越权校验条件反了 | **4 条** |
| ⑥ | 高风险路由给 auto-review | **4 条** |
| ⑦ | 升权不算高风险 | 1 条 |
| ⑧ | 越权时返回 allow | 1 条 |
| ⑨ | escalate 产生 allow | 2 条 |
| ⑩ | 不记录被拒的 | 1 条 |

## ⑨ 验证

```text
approval 测试   27/27
全量            1,382 tests / 1,381 pass / 0 fail
六脚本          503 条断言全绿
破坏验证        10/10 抓到且还原干净
```

## ⑩ 下一步

§17 第 10 步：**违规事件模型 + 落盘**（§9.2 / §9.3），验收 12、17。

学 codex 的 `FileSystemSandboxViolation` / `NetworkSandboxViolation`：
结构化事件（不是字符串），可统计、可告警、可进审计。
