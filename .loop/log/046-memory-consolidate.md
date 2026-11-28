# 第 46 轮 · 阶段 E3：Phase 2 巩固 + 接进装配

> 计划见 [`.loop/plan-freedom-memory.md`](../plan-freedom-memory.md)。

## ⓪ 先读文档，发现两个必须纠正的地方

### ★ 纠正一：文档明确说我 E1 的实现是错的

记忆 §1.6.5 末尾：

> **〔强度只在 helpful 时增强〕** 上一版写"被检索则强度 +0.2"——**这是错的**：
> **检索了但没用上也在强化**。正确做法是只在 `memory_use.outcome = helpful` 时增强。

我 E1 里实现的 `touchMemory` 正是那个错误版本。**已改正**：

```text
recordMemoryUse(key, 'helpful' | 'neutral' | 'harmful')
  helpful  → strength += 0.2
  harmful  → strength -= 0.3
  neutral  → 只更新 lastRecalledAt，不动强度

markRecalled(key)  → 只记"读过"，不动强度
```

〔为什么这个区别重要〕如果"被读进上下文"就算强化，那么一条**每次都被读、
每次都被忽略**的错误记忆会越来越强，永不衰减——**那是"记忆自我增殖"的另一条路径**。

### ★ 纠正二：文档指出过一个真实的死锁

> 规则 A：CANDIDATE 永不进提示；规则 B：成功使用后晋升为 ACTIVE。
> 如果 CANDIDATE 永不进提示，它就永远没有机会被"使用"，于是永远不能晋升。
> **这是一个逻辑死锁。**

文档给的解法：**验证不必通过日常使用**。三条独立路径：

| 路径 | 需要进提示吗 |
|---|---|
| ① 人类确认（独立待审视图） | ❌ |
| ② **独立复现 N=3** | ❌ |
| ③ 受控试验（带"待验证"标记） | ⚠️ 只在那次试验内 |

本轮实现**路径②**（路径①是已有的 `confirmMemory`；路径③需要沙箱与回滚，属后续）。

## ① 做了什么

新增 `local/src/memory-consolidate.ts`：

- `consolidate()`：候选 → 账本 + 索引 + 详情 + 睡眠记录
- `looksConflicting()`：冲突检测（**保守**，宁可漏判不误判）
- `renderIndex()` / `checkIndex()` / `renderDetail()`：索引与正文渲染
- `SleepRecord`：审计链

在 `memory-ledger.ts` 加了 `recordReproduction()`。

### 冲突不覆盖（防护线②）

文档：「冲突不覆盖，而是记录并提问」「"最新"不等于"最对"，可能昨天的样本就是个异常。」

实现：新候选与已有 ACTIVE 矛盾 → **不入账本**、写一条 `ConflictRecord`、旧记忆保持不变。

**冲突判据是保守的**：只认明确否定词差异（且主干重合 ≥6 字）或"只有数字不同"。

> 〔为什么保守〕误判冲突会反复打扰人。人一旦开始无视提问，就没人校准了。
> 宁可漏判（两条共存，靠 confidence 和强度区分），也不要误判。

### 索引 ≤200 行 / 25KB，超限不拒绝写入

`checkIndex()` 返回 `advice` 而不是抛错。文档 §1.4：
「索引超限时**不拒绝写入**，而是返回提示要求重写——把整理责任交还给模型，
但强制执行结果（这是 Claude Code 的做法）。」

### 审计链

`sleep/<sleepId>.json` 记录：输入窗口 seq + hash、抽取了什么、忘了什么、冲突、
模型与 prompt 版本。详情文件里带 `sleepId`。

文档：**「任何一条信念都能追溯到'哪次睡眠、看了哪几条原始消息、用哪个模型'。
没有这条链，记忆就不可审计，也就不可信任。」**

## ② 两个真 bug（都靠实测发现）

### bug 1：Windows 上路径拼接炸了

```ts
const path = join(dir, detailPathFor(key));
await ensureDir(join(dir, path.split('/')[0] ?? 'rule'));
```

`path` 已是绝对路径，含盘符 `C:` → `split('/')[0]` 得到 `"C:"` →
`join(dir, "C:")` 是个不存在的位置 → `mkdir` 直接 ENOENT。

**修法**：先用相对路径算子目录，不要对绝对路径 split。

### bug 2：装配依赖索引文件存在 → 刚确认的记忆进不了上下文

第一版装配里写的是「`MEMORY.md` 存在才给记忆段」。

但 `MEMORY.md` **只在巩固时渲染**，而确认是随时发生的。
于是刚 `confirm` 的记忆要等下一次睡眠才能用——**这不对**。

**修法**：装配直接查账本（`loadForPrompt`）。索引文件仍然有用（人要看、grep 要看），
但它不该是装配的前置条件。

> **一个刚被确认的事实应该立刻可用。**

## ③ 可执行验收

```text
node --test local/dist/test/memory-consolidate.test.js  → 15/15
node --test local/dist/test/memory-ledger.test.js       → 20/20
node --test local/dist/test/*.test.js                   → 589 tests / 588 pass / 0 fail
```

## ④ 端到端：记忆真的进了 prompt

写入一条 ACTIVE 记忆后，看装配段与实际 prompt：

```text
段 ids: identity, trigger-182, memory, presence, recent

=== 记忆段 ===
以下是你已确认的经验（1 条，详情可 grep memory/ 目录）：
- [relation:preference:发函先问] 对外发函前必须先列出缺少的要件清单再问人，不要先起草稿

记忆出现在 prompt 里: ✅ 是
```

**`MEMORY.md`** 也生成正确：

```text
# Memory Index

- [relation:preference:发函先问](person/发函先问.md) — 对外发函前必须先列出缺少的要件清单再问人，不要先起草稿
```

**这是第一次：agent 真的"记得"东西，而且记忆能影响它的判断。**

## ⑤ 破坏验证

```text
冲突检测改成恒 false（会覆盖旧记忆）  → not ok 4 挂
复现阈值改成 0（一次就晋升）          → not ok 5、not ok 6 挂
→ 3 条立刻失败，恢复后全绿
```

## ⑥ 遗留

- **抽取仍然没调模型**：`consolidate()` 接受候选数组，但没人产生它。
  接线（消息序列 → 候选）是最后一块，需要设计提示词与产出解析。
- **晋升路径③（受控试验）未做**：需要沙箱 + 回滚 + 验收。
- **`EPISODIC` 的删除三道闸门未做**（记忆 §1.6.4 证据生命周期）：属 E4。
- **冲突只记录、还没"醒来后主动问人"**：文档要求醒来时提问。
  目前冲突进了 `sleep` 记录，但没进上下文、也没通知人。
- `looksConflicting` 用最长公共子串，O(n²)，长文本会慢。当前文本量级无影响。

## 结果

**PASS**。589 tests / 588 pass / 0 fail；
纠正了 E1 的实现错误（强度语义）；解决文档指出的死锁（复现晋升）；
记忆首次真正进入 prompt 并可见于索引。
