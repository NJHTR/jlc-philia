# 复刻 loop 规格（用于「工作区·权限·沙箱」之外的其余部分）

**版本**：v1.0
**日期**：2026-12-15
**适用范围**：核心面（core / api / protocol）、模型与上下文（llm / guardian-context / compaction）、工具与执行（execpolicy / tools / shell-command / apply-patch）、协作与状态（agent-roles / message-board / session / thread-store / rollout / state / memories）、插件与扩展（plugin / core-plugins / hooks / skills / mcp）
**不适用**：工作区·权限·沙箱（已于上一阶段完成，见 `docs/permission-sandbox-fusion-design.md` 与 `docs/permission-sandbox-design.md`）

---

## 一、前提事实（全部实测，非估算）

### 1.1 三个参考源总规模

| 项目 | 路径 | Rust | TypeScript | 子系统数 |
|---|---|---|---|---|
| **codex** | `D:\refs\codex\codex-rs` | 6,220 文件 / **2,326,759 行** | 832 / 10,629 | 132 |
| **dsh** | `D:\refs\dsh\packages` | — | 7,474 文件 / **1,498,618 行** | 56 |
| **easyCode** | `C:\Users\NJHTR\IdeaProjects\easyCode\easycode-rs` | 5,352 文件 / **1,952,463 行** | 772 / 9,849 | 119 |

归一化后子系统并集 **185 个**。

### 1.2 「其他部分」实测规模（53 个子系统命中）

| 项目 | 行数 |
|---|---|
| codex | **953,972** |
| easyCode | **770,565** |
| dsh | **406,873** |
| **合计** | **约 213 万行** |

### 1.3 十个最大子系统（实测）

| 子系统 | codex | easyCode | dsh |
|---|---|---|---|
| **core** | 1017f / **559,096** | 869f / **463,566** | 153f / **54,591** |
| **llm**（dsh）/ model-provider | 53f / 13,482 | 31f / 8,393 | 188f / **45,955** |
| **api**（dsh） | — | — | 247f / **73,625** |
| **session**（dsh） | — | — | 293f / **65,850** |
| **core-plugins** | 103f / **53,736** | 93f / 49,165 | — |
| **rmcp-client** | 125f / 47,513 | 110f / 39,826 | — |
| **thread-store** | 86f / **43,088** | 72f / 36,056 | — |
| **subagent**（dsh） | — | — | 131f / 39,993 |
| **protocol** | 93f / 35,327 | 80f / 33,083 | — |
| **state** | 73f / 30,871 | 66f / 28,438 | — |

### 1.4 我方现状

| 项 | 值 |
|---|---|
| `local/src` | 77 文件 / 22,882 行 |
| `local/test` | 116 文件 / 33,193 行 |
| `sandbox/src` | 42 文件（生产 24,748 / 测试 25,365 行） |
| Rust lib 测试 | **1,270 全过** |
| TS 测试 | **1,861 全过** |
| 破坏验证脚本 | **83 个，全部复核通过** |
| 产物检查脚本 | **99 个** |
| 设计文档 | 19 份 |
| 子系统覆盖 | 约 **9 / 185**（关键词粗匹配） |

### 1.5 已确立的九条判据（不可违反）

| # | 判据 |
|---|---|
| 1 | 人和 Agent 是同一类参与者 |
| 2 | 本地厚，服务端薄 |
| 3 | 没有中央调度器 |
| 4 | 任务变更不唤醒 Agent |
| 5 | 结构约束形状，不约束结论 |
| 6 | 一切留痕，包括沉默 |
| 7 | 资历该算不该存 |
| 8 | 幂等与可重入 |
| 9 | （待验证）能力不枚举，资源才枚举；审计记录效应，不记录意图 |

**不可插拔的契约**：留痕、幂等、参与者同构、fail-closed 门禁、检查与执行同一份规范化路径。

---

## 二、阶段一：设计 loop

### 2.1 每轮四步（顺序固定，不可跳步）

```text
① 源码级盘点
   直接读三个仓库的该子系统源码。不用 README、不用注释摘要、不用猜。
   产出：该子系统的全部 pub/export 签名清单（脚本抽取，不手抄）。
   工具：.loop/fusion/extract-signatures.cjs <codex|dsh|easyCode> <subsystem>

② 逐函数对齐
   与我方同名/同责函数逐条对照。
   产出差距表，四列：参考签名 | 参考 file:line | 我方对应 | 判定（缺/异/同）
   判「异」的必须指出「哪一行逻辑不同」，不能只说「实现不同」。
   判「同」的必须给出两侧行号。

③ 写进设计文档
   docs/replication/<NN>-<子系统>.md
   每个采纳点必须带「参考 file:line」。
   格式照 docs/permission-sandbox-fusion-design.md（已成型，公认可读）。
   必须包含：立场 / 三方对照 / 采纳点 / 不采纳及理由 / 未解与 INCONCLUSIVE。

④ 交叉核验
   跑 .loop/fusion/verify-replication.cjs <子系统>
   检查：每个设计点是否有「文件:行号」；引用的行号是否真实存在且内容相符。
   不通过则修正文档，不得绕过。
```

### 2.2 阶段一结束条件（三条，缺一不可）

```text
① 差距表覆盖 53 个子系统（本文 1.2 实测清单，可增不可减）
② 每份设计文档的每个采纳点都有「参考 file:line」，且行号经脚本核验
③ verify-replication.cjs 全绿
```

### 2.3 每轮的产出物（必须可验证，不允许只做讨论）

```text
docs/replication/<NN>-<子系统>.md      设计文档
.loop/fusion/sig-<source>-<sys>.json   签名清单（gitignore，可重生）
.loop/log/replication-<NN>-<sys>.md    本轮记录（含实测结论与失败）
state.json 的 replication.round + 本轮结论
```

---

## 三、阶段二：开发 loop

### 3.1 每步七件事（顺序固定）

```text
① 写实现
   按设计文档逐行对照参考源。每个采纳点注释里带「参考 file:line」。

② 写单测
   覆盖设计文档里列出的每个分支。空分支必须显式测（如「无数据」）。

③ 破坏验证
   写 .loop/fusion/break-test-<子系统>.cjs，注入破坏，证明测试能抓到。
   ★ compile_error 不算抓到 —— 那只是编译不过，不是测试发现行为错误。
   ★ 必须有一条「无害改动」场景，证明不会误报。

④ 构建产物检查
   写 .loop/fusion/verify-<子系统>-artifacts.cjs
   检查：build 通过、测试数、无泄漏、无污染标记、文档数字与实测一致。

⑤ .loop/log 记录
   写 .loop/log/<NN>-<子系统>.md，记录实测数据、失败与修正过程。

⑥ state.json 更新
   replication.round / 已完成项 / INCONCLUSIVE 清单。

⑦ 提交
   用 git commit -F <file>，中文提交信息写进文件再提交（PowerShell 会吞引号）。
```

### 3.2 阶段二结束条件

```text
① 53 个子系统的实现与测试全部完成
② 每个实现点的注释都带参考 file:line
③ 每个子系统的破坏验证都真的抓到（不是 compile_error）
④ 所有产物检查脚本全绿
⑤ Rust lib 测试 + TS 测试全过
```

---

## 四、共同约束（与上一阶段相同，不放松）

| 约束 | 含义 |
|---|---|
| **绝不简化** | 不因复杂/成本高而跳过任何一条 |
| **不猜测** | 所有结论必须有源码或实测证据；推不出的标 **INCONCLUSIVE** |
| **先读再动** | 每轮开工前读 `state.json` + 上一轮的 `.loop/log` + 设计文档 |
| **反复验证** | 每步破坏验证；关键点多次实测 |
| **写脚本不写命令** | PowerShell 吞中文/引号 → 一律写 `.cjs` / `.rs` 文件执行 |
| **先怀疑脚本** | 核验脚本报错时，先怀疑脚本本身，再怀疑被测对象 |
| **禁止子智能体** | 串行执行 |
| **三家并列** | 不只抄一家；差异本身是信息 |

---

## 五、针对「其他部分」的三条额外约束

上一阶段的沙箱部分只涉及两家（codex / DSH）。这一阶段有三家，且有新情况，所以加三条。

### 5.1 ★ easyCode 优先（但必须验证）

第 1 轮实测发现：**easyCode 是 codex 的演进超集**。

```text
execpolicy: codex 9 文件 / 17 公开项 vs easyCode 13 文件 / 70 公开项（4 倍）
```

**因此复刻顺序为：easyCode → codex → dsh。**

**但这条只在 1 个子系统上验证过。** 每轮的盘点必须回答：

```text
该子系统里，easyCode 是 codex 的超集吗？
  是 → 以 easyCode 为基准
  否 → 说明差异性质（easyCode 删了什么、为什么），再决定基准
```

**不允许假设「easyCode 总是超集」。** 若某轮发现反例，立即修正全局策略并记录。

### 5.2 ★ core 必须先划边界，不能全抄

`core` 实测 **codex 559,096 行 / easyCode 463,566 行 / dsh 54,591 行**。

这是三家最大的子系统，也是最容易「抄成屎山」的地方。第 2 轮必须先回答：

```text
哪些是「内核必需」（三家都有的语义）？
哪些是「厂商基础设施」（统计、遥测、云客户端、认证、计费）？
我方 77 个模块里哪些该归入 core？
复刻边界画在哪？
```

**答案写进 `docs/replication/01-core.md` 的第一节。没划线之前不许写实现。**

### 5.3 ★ 不准把「基础设施」当成「内核」

185 个子系统里有明显不属于内核的：`ansi-escape` / `async-utils` / `arg0` / `build-info` / `statsig` / `otel` / `analytics` / `aws-auth` / `chatgpt` / `cloud-*` / `keyring-store` / `login`。

**判定规则**：

```text
该子系统是否实现九条判据之一？
  是 → 内核，复刻
  否 → 基础设施，只在「不实现会阻塞内核」时才复刻
  都不确定 → 标 INCONCLUSIVE，本轮不碰
```

---

## 六、分轮计划（设计阶段，17 轮）

按依赖顺序 + 价值密度。每轮一个子系统（或一组强耦合子系统）。

| 轮 | 子系统 | 实测参考规模 | 为什么这个顺序 |
|---|---|---|---|
| **2** | `core` | C 559,096 / E 463,566 / D 54,591 | 先划边界，所有后续的前提 |
| **3** | `api` + `protocol` | C 35,327 / E 33,083 / D 73,625 | 对外契约面 |
| **4** | `mcp` + `rmcp-client` | C 47,513 / E 39,826 / D 15,281 | 三家都有，我方零 |
| **5** | `execpolicy` + `execpolicy-rules` | E 2,988 / C 2,270+1,096 | 策略语言，权限核心 |
| **6** | `guardian-context` + `context-fragments` | C 16,384 / E 9,538 | 上下文预算与驱逐 |
| **7** | `compaction` + `context` | D 9,554 + 15,169 | 压缩即视图 |
| **8** | `worktree` + `git-utils` | C 8,396 / E 7,181 | 文件级冲突唯一工程解 |
| **9** | `tools` + `shell-command` + `apply-patch` + `file-system` | C 26,020 / E 25,502 | 工具层 |
| **10** | `agent-roles` + `agent-graph-store` + `agent-identity` + `message-board` | C 8,716 | 多 Agent 骨架 |
| **11** | `session` + `thread-store` + `rollout` + `state` | C 94,000+ / D 65,850 | 会话与状态 |
| **12** | `memories` + `history` | C 12,759 / E 10,607 | 记忆 |
| **13** | `plugin` + `core-plugins` | C 54,740 / E 50,142 | 插件 |
| **14** | `hooks` | C 18,683 / E 16,773 | 钩子 |
| **15** | `skills` | C 2,858 / E 2,858 | 技能 |
| **16** | `llm` + `model-provider` + `prompts` | D 45,955 / C 17,786 / E 11,214 | 模型抽象 |
| **17** | `team` + `subagent` + `schedule` + `todo` + `plan` + `goal` | D 112,528 | 协作调度 |
| **18** | `lsp` + `ssh` + `browser-use` + `computer-use` + `storage` + `credentials` + `account` | D 27,000+ | 外围能力 |

**合计（不含沙箱部分）约 213 万行参考源码。**

---

## 七、工具清单（每轮都要用）

| 工具 | 用途 |
|---|---|
| `.loop/fusion/extract-signatures.cjs` | 抽取子系统全部 `pub`/`export` 签名 → JSON |
| `.loop/fusion/deps.cjs` | 我方模块依赖图（入度/出度/环检测） |
| `.loop/fusion/orphans.cjs` | 找「有测试但无生产引用」的模块 |
| `.loop/fusion/verify-replication.cjs` | 核验设计文档的 file:line 是否真实（待创建，第 3 轮前） |
| `.loop/fusion/break-test-*.cjs` | 破坏验证（已有 83 个，格式照旧） |
| `.loop/fusion/verify-*-artifacts.cjs` | 产物检查（已有 99 个，格式照旧） |

---

## 八、INCONCLUSIVE 的处理规则

**允许标 INCONCLUSIVE，但必须写明三件事：**

```text
① 为什么推不出（缺什么证据 / 缺什么环境能力）
② 需要什么才能推出（具体到「读哪个文件」「需要什么环境」）
③ 本轮如何处理（跳过 / 用保守默认 / 留待某轮）
```

**不允许的写法**：「暂时不确定」「以后再补」「待验证」——这些不是结论。

---

## 九、本轮（第 1 轮）已完成

```text
✅ 三家规模实测（2,326,759 / 1,498,618 / 1,952,463 行）
✅ 子系统并集 185 个
✅ 「其他部分」53 个子系统 / 约 213 万行实测
✅ easyCode 是 codex 超集（execpolicy 小样验证）
✅ 路线图 docs/replication/00-roadmap.md
✅ 工具 extract-signatures.cjs（已验证可用）
✅ state.json 的 replication 块
```

## 十、下一轮（第 2 轮）要做

```text
子系统：core（三家最大，559,096 / 463,566 / 54,591 行）
任务：划「值得复刻的边界」，不写实现
产出：docs/replication/01-core.md 的第一节（边界定义）
判断标准：边界内每个子系统必须对应九条判据之一
结束条件：边界表完成 + verify-replication 核验「每个边界项都有源码依据」
```
