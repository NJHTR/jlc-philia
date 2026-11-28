# 记忆投递与确认 · 设计

> **本文的性质：设计稿，不是实现记录。** 每一步都指到依据（`docs/` 章节或参考实现源码行）。
> 凡是没有依据的地方，明确标为「**本文的判断**」，并写出理由。
>
> 制定时间：iteration 70 之后。前一轮刚删掉记忆面板（第 70 轮），
> 原因是四个参考产品都没有记忆界面。

---

## 0. 要解决的两个问题

| # | 问题 | 来自 |
|---|---|---|
| 1 | 「待审」没有交互了 —— `CANDIDATE` 只能靠路径②晋升 | 第 70 轮遗留 |
| 2 | **确认方一定是人吗？agent 能不能直接确认？** | 用户提问：「有可能不是发给人的呢？agent 直接也可以吧」 |

---

## 1. 先把四个参考实现的**实际结构**摆出来（不是印象）

### 1.1 Codex：没有 `confidence`、没有 `status`、没有人工确认

`codex-rs/state/memory_migrations/0001_memories.sql`（第 1–12 行）：

```sql
CREATE TABLE stage1_outputs (
    thread_id TEXT PRIMARY KEY,
    source_updated_at INTEGER NOT NULL,
    raw_memory TEXT NOT NULL,
    rollout_summary TEXT NOT NULL,
    rollout_slug TEXT,
    generated_at INTEGER NOT NULL,
    usage_count INTEGER,
    last_usage INTEGER,
    selected_for_phase2 INTEGER NOT NULL DEFAULT 0,
    selected_for_phase2_source_updated_at INTEGER
);
```

**这张表里没有**：`status`、`confidence`、`provenance`、`verified_by`。

**它有的是**：`usage_count` / `last_usage`（被用过几次、最后一次何时）。

> **Codex 的晋升机制是"被用了几次"，不是"谁确认了"。**

`codex-rs/memories/README.md` 第 88–94 行进一步说明 Phase 2 的选材规则：

```text
- ignores memories whose last_usage falls outside the configured max_unused_days window
- for memories with no last_usage, falls back to generated_at so fresh
  never-used memories can still be selected
- ranks eligible memories by usage_count first, then by the most recent
  last_usage / generated_at
```

**结论：Codex 用"使用频率 + 新鲜度"排序，没有确认环节。**

**它的「provenance」是什么？** `consolidation.md` 第 306–320 行：

```text
- C) Provenance and metadata
  - Every `## Task <n>` section must include `### rollout_summary_files` and `### keywords`.
  - Each rollout annotation must include `cwd=<path>`, `rollout_path=<path>`,
    and `updated_at=<timestamp>`.
```

**Codex 的 provenance 是「引用链」（指向哪个 rollout 文件），不是一个置信度数字。**

### 1.2 EasyCode：有 `confirmed_by`，而且**允许 `system`**

`easyCode/.dsh-verify/m1-stage/db/migrations/0001_memory_v2.sql`：

```sql
  status            ENUM('candidate','active','superseded','archived','expired')
                    NOT NULL DEFAULT 'candidate' COMMENT 'candidate 永远不进提示',
  confidence        DECIMAL(4,3) NOT NULL DEFAULT 0.500
                    COMMENT '只来自确认与结果，不来自出现次数（D-记忆-09）',
  created_by        ENUM('user','model','import') NOT NULL COMMENT '写入来源',
  confirmed_by      VARCHAR(64) NULL COMMENT '确认人 user_id / system',
```

以及评审表（第 75–86 行）：

```sql
CREATE TABLE IF NOT EXISTS memory_review (
  action   ENUM('accept','reject','merge') NOT NULL,
  `by`     VARCHAR(64) NOT NULL COMMENT '评审人 user_id / system',
```

**三点关键：**

1. **`confirmed_by` 的注释是 `user_id / system`** —— **确认方不一定是人**。
2. **`memory_review.action` 有三态：`accept / reject / merge`** —— 不是二选一，
   还有「合并」这条路径。
3. **`created_by` 的枚举里没有 `agent`** —— agent 的产出归到 `model`。

### 1.3 Claude Code：文件，没有确认环节

协作 §12.1 的核对表原文：

> | **Claude Code** | JSONL | 无数据库 | 文件（`CLAUDE.md` / `MEMORY.md`，200 行索引） | 无 |

`CLAUDE.md` 是**人写的**；`MEMORY.md` 是 agent 攒的。**两者都不经过"确认"流程。**

### 1.4 DSH：storage domain，双后端按域选

协作 §12.1：

> | **DSH** | JSONL + zstd | **双后端**：`json` 或 `sqlite`，**按域各自选** | storage domain | `jobs` 包 |

---

## 2. 四个实现的横向对比（这张表是本文的地基）

| | 有没有"确认"环节 | 晋升靠什么 | 确认方可以是 agent 吗 |
|---|---|---|---|
| **Codex** | **没有** | `usage_count` + `last_usage` | 不适用 |
| **EasyCode** | 有（`memory_review`） | 确认 + `utility`（`memory_use` 记账） | **可以**（`by = user_id / system`） |
| **Claude Code** | **没有** | 人在文件里改 | 不适用 |
| **DSH** | 未见统一确认机制 | 按域自选 | — |
| **jl（当前）** | 有（路径①②③） | 确认 / 复现 N=3 / 受控试验 | **不可以**（只有 `by: 'human'`） |

> **这是本文最想指出的一点：jl 是这四个里唯一把"确认方"写死成人的。**
> 而 EasyCode 的 schema 明确留了 `system` 这个槽位。

---

## 3. jl 自己的文档怎么说

### 3.1 文档提供了「投递」这个通用形状，而且不限收件方

协作 §9.9（第 1240–1256 行）：

```text
share_memory(to, layer, title, content, why)
```

> 收件方三种处置：
>
> | 处置 | 含义 |
> |---|---|
> | **接受** | 当场吸收，带 provenance |
> | **聚集** | 攒着，睡眠时统一消化 |
> | **婉拒** | 不入库，但留理由 |
>
> **〔为什么"婉拒"必须有〕** 没有拒绝权，团队记忆就变成垃圾桶。

**`to` 没有限定必须是人类。**

### 3.2 文档里 agent→agent 的记忆实例是真实存在的

协作 §9.8.2（第 1164–1174 行）的例子：

```jsonc
{
  "key": "person:a-contract:role",
  "layer": "RELATION",
  "scope": "PERSON",
  "scopeRef": "a-contract",
  "canonicalText": "合同助手由林晓指派为我的导师，擅长合同条款与验收单",
  "provenance": { "from": "u-a", "via": "ASSIGNMENT", "confidence": 0.95 },
  "status": "ACTIVE"
}
```

**这就是"一个 agent 收到一条关于另一个 agent 的记忆"。**

而 §9.8.2 的核心判断是：

> **"关系不是路由"落到实现上就是：它是数据，不是代码路径。**

### 3.3 冲突处理要求"主动问"，但没说是问谁

记忆 §1.6.5 防护②（第 330–337 行）：

```text
新规律 与 已有 ACTIVE 记忆 矛盾 →
  不改已有记忆
  写一条 CONFLICT 记录
  醒来后主动问："我原先记的是 X，昨天看到的是 Y，哪个对？"
```

**「问」的对象没有限定。**

### 3.4 三条晋升路径的原文

记忆 §1.6.5 的子节「三条独立的晋升路径」（第 358–364 行）：

> | 路径 | 怎么做 | 是否需要进提示 |
> |---|---|---|
> | **① 人类确认** | 人看候选列表（单独的待审视图，不是对话上下文），点"对" | ❌ 不需要 |
> | **② 独立复现** | 睡眠巩固时，在**新的** episode 上再观察到一致结论，累计 N=3 | ❌ 不需要 |
> | **③ 受控试验** | 显式把它用于一次**隔离的、可回滚的**验证任务 | ⚠️ 需要，但只在那次试验内 |

**注意路径①的名字就叫「人类确认」** —— 文档确实把它定义为人。

> **所以"agent 确认"是文档没有写的东西。** 它不违反文档，但文档也没给它位置。
> 这一点必须在设计里说清楚，不能假装有依据。

---

## 4. 本文的判断（明确标注：这是设计判断，不是文档引用）

### 4.1 判断一：agent 的"同意"不应等价于人的确认

**理由来自文档三处：**

1. 记忆 §1.6.5 第 362 行把路径①的名字定为「**人类**确认」。
2. 记忆 §1.6.5「`confidence` 只来自**确认**与**结果**」—— 而 agent 的同意
   **不是确认，是另一个观察**。
3. 协作 §18.2 明确列出「**知识污染**」风险：A 猜的 → B 信了 → C 引用 → 变成事实；
   对策是 `provenance` + 可信度衰减 + **婉拒权** + 按来源撤销。

**如果 agent 的同意直接给 `ACTIVE`，第 3 条风险就会实际发生，而且会加速。**

### 4.2 判断二：但 agent 的"同意"应该**计数**

因为它是**独立的第二个观察**，这正是路径②的定义（"在**新的** episode 上再观察到一致结论"）。

**一个 agent 看到了同样的规律，本质上就是一次复现。**

> 区别在于：复现要求"新的 episode"；而 agent 的同意可能基于**同一批证据**
> （它读的是同一条消息）。**这一条必须在实现里区分，否则 N=3 会退化成 N=3 个同源样本。**

### 4.3 判断三：「投递」是一个**工具**，不是一个界面，也不是一个原语

**依据是三条互相印证的原则：**

1. 协作 §8.3：「插话就是发一条消息。系统不该识别"打断"这种意图」
   → **同理：「请人确认」就是发一条消息，不要建"确认原语"。**
2. 协作 §9.9 给了 `share_memory(to, ...)` 这个**工具签名**。
3. 协作 §9.7「晨会与日报」：「这条等你拍板」+「你只需在第二条上回一个字」
   → **确认的交互就是回一句话。**

### 4.4 判断四：`to` 应该是"收件方"，不是"人"

**理由：**

- 协作 §9.9 的签名是 `share_memory(to, ...)`，没有限定类型。
- EasyCode schema 的 `confirmed_by` 留了 `system` 槽位。
- 用户提问：「有可能不是发给人的呢？agent 直接也可以吧」。
- 协作 §9.8.2 的导师记忆实例就是 agent 之间传记忆。

**但是**：收件方是 agent 时，它的处置**不能**直接给 `ACTIVE`（见判断一）。

---

## 5. 设计

### 5.1 一个工具，四种收件方

```text
share_memory(to, kind, title, content, why)
```

| `to` | 实际通道 | 收件方处置 |
|---|---|---|
| `human:<id>` | 消息流（已有） | 接受 / 聚集 / 婉拒 |
| `agent:<id>` | `PeerBus`（已有，阶段 D） | 接受 / 聚集 / 婉拒 |
| `self` | 本地账本 | 直接写入（不需要投递） |

**〔为什么走已有通道〕** §8.3 的原则：不要为新需求建新原语。
消息流与 `PeerBus` 已经在跑，投递只是"发一条带结构的消息"。

### 5.2 收件方处置的三态（照抄 §9.9）

| 处置 | 对人的表现 | 对 agent 的表现 | 账本后果 |
|---|---|---|---|
| **接受** | 回"对" | 回一条 `share_memory_ack{accept}` | 见 5.3 的分级 |
| **聚集** | 不说话（默认） | 不说话（默认） | 进 `pendingSet`，睡眠时消化 |
| **婉拒** | 回"不对"+理由 | 回一条 `share_memory_ack{reject, reason}` | `EXPIRED`，理由进 `evidence`（第 55 轮已实现） |

**〔为什么"聚集"是默认〕** 文档 §9.9 原文：「它不打断、不丢失，睡眠时消化。」
而且**沉默本来就是合法选择**（协作 §8.3：「回、稍后回、不回」）。

### 5.3 ★ 关键：接受后的晋升分级

**这是本文最重要的一张表。**

| 收件方是 | 处置 | 账本后果 | `confidence` | 依据 |
|---|---|---|---|---|
| **人** | 接受 | `CANDIDATE → ACTIVE` | 可到 1.0 | 记忆 §1.6.5 路径① |
| **agent** | 接受 | **`reproductionCount += 1`**，**仍为 `CANDIDATE`** | **不动** | 判断一 + 判断二 |
| **agent** | 接受且"新 episode" | 同路径②，达到 N=3 才 `ACTIVE` | 不动 | 记忆 §1.6.5 路径② |
| **人** | 婉拒 | `→ EXPIRED`，理由留档 | 0 | 第 55 轮已实现 |
| **agent** | 婉拒 | `→ EXPIRED`，理由留档，**且记来源** | 0 | §9.9「婉拒必须有」 |

**为什么 agent 接受只加计数、不改状态：**

> `confidence` 只来自**确认**与**结果**（记忆 §1.6.5）。
> agent 的同意既不是人的确认，也不是"结果"（它没有让这条记忆去干活）。
> **它是"另一个样本"，所以应该计入复现次数。**

### 5.4 ★ 复现计数的"同源判定"（防止 N=3 退化成 N=3 个同源样本）

记忆 §1.6.5 路径② 原文：「在**新的** episode 上再观察到一致结论。」

**所以必须判定"是不是同一批证据"。**

设计：

```text
每条记忆有 evidenceSetHash = hash(证据里的 messageHash 集合)

agent B 接受一条记忆时：
  B 的证据与自己看到的一致？
    ├─ B 引用了不同的 messageHash → 记为**独立复现**（reproductionCount += 1）
    └─ B 引用的是同一批 messageHash → 记为**同源附和**（不计入复现）
```

**〔为什么这个判定必须存在〕** 否则：同一句话被三个 agent 看到 → 三个都接受
→ `reproductionCount = 3` → 晋升为 `ACTIVE`。**这就是 §18.2 说的知识污染。**

> **三个人听到同一句谣言不等于三个人验证过它。**

### 5.5 `provenance` 必须区分来源类型

沿用 §9.8.2 的 `provenance` 形状，但 `via` 增加两值：

```jsonc
{
  "from": "a-writer",           // 谁
  "via": "PEER_SHARE",          // 新增：来自 agent 投递
                                // 已有：OBSERVED / CONSOLIDATED / USER_CONFIRMED / ASSIGNMENT
  "confidence": 0.3,
  "at": "2026-11-28T10:00:00Z"
}
```

**〔为什么必须区分〕** 撤销时要能"按来源撤销"（§9.9）：
如果 a-writer 被证明不可靠，一次撤掉 `via=PEER_SHARE AND from=a-writer` 的全部记忆。

### 5.6 撤销（§9.9 明确要求）

```text
revoke_by_source(from)  →  把这些来源的记忆全部 → EXPIRED（不是删除，留审计）
```

**最小实现**：一个函数 + 一个 CLI 命令。**不做界面**（理由同第 70 轮）。

---

## 6. 与 jl 现有代码的差别（要改什么）

| 现有 | 需要改成 | 依据 |
|---|---|---|
| `confirmMemory(by: 'human')` 写死 | 接受 `by: string`，并区分 `human` / `agent` 走不同分支 | 5.3 |
| 没有 `reproductionCount` 驱动的状态迁移 | 已在 `memory-ledger.ts` 有 `REPRODUCTION_THRESHOLD = 3`，需接上"同源判定" | 5.4 |
| `provenance.via` 的枚举 | 加 `PEER_SHARE` | 5.5 |
| 没有 `share_memory` 工具 | 新增，`to` 支持 human / agent | 5.1 |
| 没有撤销 | 新增 `revokeBySource` | 5.6 |

---

## 7. 验收标准（可执行）

| # | 标准 | 怎么验 |
|---|---|---|
| 1 | agent 接受一条记忆后，**状态仍是 `CANDIDATE`** | 单测断言 `status === 'CANDIDATE'` |
| 2 | **同源附和**不增加 `reproductionCount` | 两条 agent 引用同一 `messageHash` → 计数不变 |
| 3 | **独立复现**增加 `reproductionCount` | 引用不同 `messageHash` → 计数 +1 |
| 4 | 达到 3 次独立复现 → `ACTIVE` | 已有测试，需加同源场景 |
| 5 | 人接受 → 立即 `ACTIVE` | 已有测试 |
| 6 | 婉拒（人 / agent）→ `EXPIRED` 且理由留档 | 已有测试（第 55 轮） |
| 7 | `revokeBySource` 撤掉整批且留审计 | 新增 |
| 8 | `share_memory(to=agent)` 走 `PeerBus`，不新建通道 | 断言调用的是已有 `publish` |

**破坏验证必须覆盖 1 和 2**：把"agent 接受 → ACTIVE"写进去，测试要挂。

---

## 8. 明确不做

| 不做 | 理由 |
|---|---|
| **确认界面** | 第 70 轮已删；四个参考产品都没有（§12.1） |
| **新的"确认"原语** | §8.3 原则：不要为新需求建原语 |
| **agent 接受 = 立即 ACTIVE** | 判断一：会加速知识污染（§18.2） |
| **自动把 CANDIDATE 给其它 agent** | 会让"投递"变成广播，违 §9.9 的"婉拒权"精神 |
| **`confidence` 由 agent 抬高** | 记忆 §1.6.5：只来自确认与结果 |
