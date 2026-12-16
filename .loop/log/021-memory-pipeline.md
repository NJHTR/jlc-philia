# 阶段二第 9 步：A28–A33 记忆两阶段 + 巩固 Agent

**日期**：2026-12-16
**轮次**：21（阶段二第 9 步）
**采纳点**：A28（两阶段）+ A30（溯源，如实说明已具备）+ A31（脱敏）+ A33（产物校验）+ A29（巩固锁）
**依据**：`docs/replication/08-k8-memory.md`
**性质**：**改造而非从零** —— 我方已有 6 个 memory 模块（3,112 行）

---

## 一、★ 先说清楚：本步不重写既有模块

我方已有：`memory-ledger` / `extract` / `consolidate` / `decay` / `sleep` / `extract-run`
（**合计 3,112 行**）。

**新模块只补两件缺的事**：
1. **脱敏**（A31）—— 既有 ledger 直接接受 `canonicalText`，没有脱敏环节
2. **产物校验**（A33）—— 既有 consolidate 会写，但没有「写完校验」

**契约**：`memory-pipeline.ts` **只 import type**，不 import 任何既有实现。
产物检查第 20 项验证这一点。

---

## 二、★ A30 溯源：如实说明「已具备」

**实测既有 `MemoryProvenance`（`memory-ledger.ts:59`）已有**：
```typescript
interface MemoryProvenance {
  from: string;        // 从谁/哪来
  via: 'OBSERVED' | 'TRANSFER' | 'CONSOLIDATED' | 'USER_CONFIRMED';
  at: string;
  confidence: number;
}
```

**`MemoryEntry` 还有**（`:82-101`）：
- `evidence` — 证据摘要
- `evidenceKeys` — 证据指纹集合（判「是否同源」）
- `reproductionCount` — 独立复现次数

**所以 A30 溯源基础已经具备** —— 本轮**不重做**，只是在新管道里**要求**它们非空（`validateConsolidation` 的 `missing-provenance` 规则）。

**这一点必须说清楚，不能假装是新建的。**

---

## 三、`local/src/memory-pipeline.ts`（新建 ~280 行）

| 采纳点 | 实现 | codex 依据 |
|---|---|---|
| **A31** | `redact` + 6 条默认规则 | `phase1.rs:1`（`sanitize_response_item_for_memories`） |
| **A28** | `stageOne`（脱敏 + 结构化 + 归类） | `phase1.rs:1` |
| **A33** | `validateConsolidation`（4 条规则） | `phase2.rs:1`（`validate_consolidation_artifacts_for_version`） |
| **A29** | `ConsolidationLock` + `runConsolidationCheck`（RAII） | `phase2.rs:1`（`MemoryWorkspaceLock`） |

### 脱敏规则（6 条）

| 规则 | 匹配 |
|---|---|
| `api-key` | `sk-` / `ghp_` / `AKIA` / `xoxb-` 前缀 |
| `auth-header` | `Bearer` / `Basic` 后的凭证 |
| `email` | 邮箱 |
| `phone-cn` | 中国大陆手机号 |
| `long-number` | **16-19 位**数字（银行卡/身份证） |
| `secret-assignment` | `password=` / `token:` 形式 |

**为什么 16 位起**：少于 16 位会误伤订单号、时间戳（有测试钉住）。

### 为什么阶段一是纯函数、不调模型

codex 的阶段一会调模型生成摘要。**我方保持纯函数** —— 归类由规则决定，模型调用留给阶段二（巩固）。

**理由**：纯函数可测、可重放（判据 8）。模型归类错了无法复现；规则错了可以改规则。

### 四条产物校验规则

| 规则 | 为什么 |
|---|---|
| `empty-text` | 空记忆没意义 |
| `missing-provenance` | **A30 的强制**：不知道从哪来就无法追溯 |
| `invalid-time` | 否则排序错乱 |
| `confidence-out-of-range` | 否则后续加权失控 |

**为什么必须有这一步**：巩固由独立 Agent 完成，**它可能产出不合要求的记忆**。若不校验就入库，脏数据会永久留在账本里（判据 6 让删除很贵）。

### RAII 锁

`runConsolidationCheck` 用 `finally` 保证释放 —— **让「锁一定要释放」变成结构保证，而不是调用方自觉**。

---

## 四、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **46 个** |
| 测试总数 | 2100 → **2146** |
| 通过 | **2145** |
| 失败 | **0** |
| 破坏验证 | **21 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **34 项全过** |

---

## 五、★ 破坏验证抓到四个测试缺陷（三轮迭代）

| 轮 | 破坏 | 结果 | 原因 | 修法 |
|---|---|---|---|---|
| 1 | 不重置 `lastIndex` | MISSED | `String.replace` 内部会重置，破坏无效 | 改成「只替换第一次」 |
| 1 | 阶段一空文本不跳过 | MISSED | 后面还有 `redacted.text.trim()===''` 兜底 | 两处检查都去掉 |
| 1 | 去掉 `finally` | COMPILE-ERROR | `try` 没有 catch/finally = 语法错 | 改成「finally 里不调 release」 |
| 2 | 只替换第一次 | MISSED | **测试里每段文本只有一个同类敏感信息** | 补测试：**两个邮箱 + 两个手机号** |

**最后一条是最有价值的**：

> 既有测试里每段文本只有**一个**同类敏感信息，
> 于是「只替换第一次」与「替换全部」行为相同 —— **无法区分**。
> 必须放两个同类敏感信息才能抓到。

**这与第 5 步「移动 case」、第 6 步「order vs kind」是同一种教训：
测试必须能区分两种行为。**

---

## 六、★ 产物检查的一处自纠

报 `FAIL 21. 注释说明本轮不重写既有模块`。

**按「先怀疑脚本本身」**：源码写的是「本轮**不重写**它们」（带 markdown 粗体），脚本找的是「本轮不重写」——中间有星号，匹配不上。

**是脚本的问题**，已改成只找关键词 `不重写`。

---

## 七、留下什么

| 文件 | 变化 |
|---|---|
| `local/src/memory-pipeline.ts` | **新建**（约 280 行） |
| `local/test/memory-pipeline.test.ts` | **新建**（46 个测试） |
| `.loop/fusion/break-memory-pipeline.cjs` | **新建**（21 条破坏 + 2 条无害 + 自愈备份） |
| `.loop/fusion/verify-memory-pipeline-artifacts.cjs` | **新建**（34 项检查） |

### 未做（记录）

| 项 | 为什么 | 何时 |
|---|---|---|
| 把 `stageOne` 接进 `memory-extract` 的实际路径 | 会改既有抽取流程，需先确认调用方 | **I48** |
| 巩固 Agent 真的跑起来（调模型） | 需真实模型调用，且成本未测 | **I24**（第 9 轮记的） |
| memory workspace 的 diff/可回滚 | 依赖工作区概念（我方用目录复制） | 后续 |
| `prune`（扩展剪枝） | 依赖「扩展资源」概念，我方还没有 | 后续 |

---

## 八、INCONCLUSIVE

| # | 项 | 为什么推不出 | 需要什么 | 本轮处理 |
|---|---|---|---|---|
| **I48** | `stageOne` 何时接进 `memory-extract` 的实际路径 | 会改既有抽取流程；需先确认所有调用方 | 读 `memory-extract.ts` 的调用点 | 本轮只交付模块，不改既有路径 |
| **I49** | 巩固 Agent 在我方是什么（现有 worker 还是独立） | 需先定「巩固用什么身份跑」 | 设计决定：复用 worker 还是新建 | 本轮只做锁与校验，不定执行者 |

**I24（第 9 轮记的「巩固 Agent 成本」）本轮未实测** —— 因为没真跑巩固。保持 INCONCLUSIVE。

---

## 九、验证命令

```powershell
npm run local:test                                        # 2145 pass / 0 fail
node .loop/fusion/break-memory-pipeline.cjs               # BREAK-TEST OK（21/21）
node .loop/fusion/verify-memory-pipeline-artifacts.cjs    # ARTIFACT-CHECK OK（34/34）
```
