# 第 45 轮 · 阶段 E2：Phase 1 抽取（情景 → 结构化候选）

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 先读文档

| 章节 | 读到了什么 |
|---|---|
| 记忆 §1.6.3 | 四阶段分工：N1 冻结窗口 / **N2 打分筛重放** / N3 抽取语义 / REM 产假设 |
| 记忆 §1.6.4 | **抽取契约**：claim / falsifiable / layer / scope / scopeRef / evidence / surprise / confidence |
| 记忆 §1.6.4 | 结构化证据的四个理由（跨会话唯一、压缩遮蔽、迁移、悬空） |
| 记忆 §1.6.4 | **三条准入规则**：可证伪 / 引用原始证据 / 具体 |
| 记忆 §1.6.5 | 防护线①：证据只能来自原始材料，不能来自已有 SEMANTIC 记忆 |

**文档的开场警告**（决定了本轮的取舍）：

> 「常见的失败是让模型'总结一下今天学了什么'，得到一堆不可证伪的空话
> （"要注意细节""沟通很重要"）。**这种记忆比没有更糟** ——
> 它会占据索引位置却提供不了任何指导。」

## ① 本轮做了什么

新增 `local/src/memory-extract.ts`。**它不调模型**，只做两件事：

1. 定义候选的形状（`MemoryCandidate`）
2. **严格审查候选**（`reviewCandidate` / `admit`）

**〔为什么把"生成"和"审查"分开〕** 因为**审查必须能被单独测试**。
模型再聪明也会产出空话，而空话必须被**代码**挡住，不能靠提示词祈祷。

### 三条准入规则的实现

| 规则 | 实现 | 拒绝码 |
|---|---|---|
| **可证伪** | `falsifiable` 为空 → 拒；与 claim 同义反复 → 拒；< 8 字符 → 拒 | `NO_FALSIFIABLE` / `TAUTOLOGY` |
| **引用原始证据** | `evidence` 为空 → 拒；有 `BROKEN` → 拒 | `NO_EVIDENCE` / `BROKEN_EVIDENCE` |
| **必须具体** | 空话黑名单 + 必须有可识别对象 | `TOO_VAGUE` |

### 三分法的额外要求

| 类 | 额外要求 | 为什么 |
|---|---|---|
| `self` | 必须填满 `symptom→cause→fix→verification→stop` | codex 的做法。「我这个人做事谨慎」填不进这五段，于是**天然被挡在外面** |
| `preference` | 必须保留**用户原话** | 文档：要 "auditable and actionable, not just an abstract summary" |
| `rule` | 无额外要求（但三条通用规则都适用） | |

### 结构化证据（不用裸 seq）

文档列了四个问题，逐个解决：

| 裸 seq 的问题 | 解法 |
|---|---|
| 跨会话不唯一 | 带 `conversationId` |
| 压缩后可能被遮蔽 | 带 `messageHash` |
| 迁移后 seq 可能变 | `messageHash` 是内容身份 |
| 证据被删就悬空 | 带 `excerpt` 快照 |

**证据三态**：`LIVE` / `EXCERPT_ONLY` / `BROKEN`。

> 文档：**「`BROKEN` 应该是零」** —— 出现就说明删除闸门有 bug，这是自检点。

### 允许空手而归

`admit([])` 返回空数组是**正常成功**。

> 文档：**「'今天没学到什么' 比 '硬编一条规律' 好得多。」**
> 这条必须写进协议，否则模型会为凑数而编造。

### N2：按 surprise 筛重放

`selectReplay()` 按 `surprise` 降序。文档的优先级：「意外的收获最大」。

## ② 一处判据本身的缺陷（测试暴露的）

第一版 `hasConcreteObject` 只收了技术词（文件/字段/函数/测试…）。

结果把这条判成了空话：

> 「对外发函前必须先列出缺少的要件清单再问人」

**但它有明确的动作（发函、问人）、对象（要件清单）和时序（先…再…）。**

〔为什么这是真缺陷〕**用户偏好天然是流程性的**。只认技术词，会把
最有价值的一类记忆（`preference`）整类挡掉——而那正是三分法里最该保留的。

修法：词表分四组 —— 技术对象 / 业务对象 / 动作 / 流程时序词。

## ③ 可执行验收

```text
node --test local/dist/test/memory-extract.test.js  → 24/24
node --test local/dist/test/*.test.js               → 572 tests / 571 pass / 0 fail
```

## ④ 破坏验证

```text
去掉空话黑名单 + 去掉同义反复检查
  → not ok 1（典型空话被拒）、not ok 5（同义反复）、not ok 6（敷衍短句）
  → 3 条立刻挂

去掉 self shield 强制
  → not ok 13（self 缺 shield 被拒）
  → 编译期也报错（TypeScript 帮了一层）

恢复后全绿
```

## ⑤ 遗留

- **抽取本身还没调模型**：本轮只做了契约与审查。
  调模型把消息序列变成 `MemoryCandidate[]` 是 E3 的接线。
  这样分的好处：审查逻辑已被 24 条测试钉住，接模型时只需验证"模型产出能被审查"。
- **`admit` 还没写进账本**：`toLedgerInput` 给了转换，但没调用 `addMemory`（E3）。
- **冲突检测（防护线②）没做**：文档要求「冲突不覆盖，而是记录并提问」。
  属于 E3（巩固时与已有记忆合并/冲突）。状态机里已有 `SUPERSEDED`，缺的是检测逻辑。
- **防护线①（不能引用已有 SEMANTIC 记忆）没有程序化检查**：
  目前靠候选的 `evidence` 类型（只有 message/task/wake，没有 memory 类型）在**结构上**排除。
  这是隐式的，将来加 `evidence.kind = 'memory'` 时会破——需要显式守卫。
- **EPISODIC 删除的三道闸门没做**（记忆 §1.6.4 证据生命周期），属于 E4。

## 结果

**PASS**。572 tests / 571 pass / 0 fail；
三条准入规则各有测试；空话、同义反复、敷衍短句、缺 shield 全部被拦；
破坏验证 4 条（3 条测试 + 1 条编译）有效。
