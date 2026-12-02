# docs/ 文档地图

**〔为什么有这个文件〕** 因为文档会变多，而"文件名说明它回答什么问题"这件事需要一个地方把约定写下来，否则半年后没人知道该翻哪份。

## 命名约定

```text
设计文档：  agent-<视角>-design.md      （+ paradigm 例外：agent-page-paradigm.md）
决策记录：  <主题>.md                    （如 tech-stack.md）
索引：      README.md
```

看到文件名就能判断该不该打开、以及是哪一类。

**两大类，不要混：**

| 类别 | 回答 | 写法 |
|---|---|---|
| **设计文档** | 系统**是什么**、为什么这么设计 | 叙述 + 表格 + 伪代码，按章编号 |
| **决策记录** | 用什么**实现**、代价是什么 | ADR 风格，按 `D{n}` 编号追加 |

**〔为什么要分开〕** 因为设计相对稳定（半年一变），而技术选型会随版本、依赖、环境频繁变。混在一起会让"设计"看起来很易变，实际上变的只是选型。

| 文件 | 主体 | 视角 | 回答什么问题 |
|---|---|---|---|
| [`agent-collaboration-design.md`](./agent-collaboration-design.md) | Agent | **collaboration（体系）** | 本地 + 服务端 + git 怎么组成协作系统：参与者同构、会话、工作区、权限、记忆分层、存储分布 |
| [`agent-runtime-design.md`](./agent-runtime-design.md) | Agent | **runtime（运行时）** | Agent 怎么跑起来：任务板与租约、唤醒、一次 turn、上下文装配、并发、失败恢复 |
| [`agent-memory-design.md`](./agent-memory-design.md) | Agent | **memory（记忆）** | Agent 记住什么、怎么忘、第二天为什么更聪明：账本、巩固、consolidationLevel、睡眠算法 |
| [`agent-a2a-design.md`](./agent-a2a-design.md) | Agent | **a2a（跨机）** | 两台机器上的 Agent 怎么对话：发现、授权握手、传输、消息格式、上下文边界、审计 |
| [`agent-page-paradigm.md`](./agent-page-paradigm.md) | Agent | **paradigm（横向）** | 一个页面怎么把 Agent 接进来：六层结构、PageAdapter、反模式清单 |
| [`agent-voice-duplex-design.md`](./agent-voice-duplex-design.md) | Agent | **duplex（双工）** | 机器什么时候该接话、该附和、该闭嘴、该抢话：人类轮次研究的 14 条数据、四元组打分、延迟作为语法、8 个个性化参数 |
| [`voice-turn-taking-model.md`](./voice-turn-taking-model.md) | — | **model（量化模型）** | 上面那份的数学部分：代价函数、最优可听时点 `F(k*)=b/(a+b)`、C*∝σ、停顿判据失效的实测（AUC 0.141） |
| [`tech-stack.md`](./tech-stack.md) | — | **tech（决策记录）** | 实现前的技术选择：语言、依赖策略、测试、构建、桌面壳、存储介质，每条带证据与代价 |
| [`sandbox-feasibility.md`](./sandbox-feasibility.md) | — | **security（可行性）** | 真沙箱能不能做、每个平台怎么做、代价是什么、哪一层先做 |
| [`sandbox-language-choice.md`](./sandbox-language-choice.md) | — | **security（选型）** | 沙箱用什么语言写：Rust vs C++ vs C#，三条路实测对比 |
| [`audit-response.md`](./audit-response.md) | — | **review（审计回应）** | 外部审计 9 条指出的问题，逐条核实、修正与改判 |
| [`experiment-plan.md`](./experiment-plan.md) | — | **experiment（实验方案）** | 单 Agent vs 多 Agent 对照实验：任务集、指标、盲评、预登记判定 |
| [`dev-loop-protocol.md`](./dev-loop-protocol.md) | — | **process（开发 loop）** | 怎么持续开发直到目标完成：任务依赖顺序、outcome 驱动的动态调整、验收纪律、何时停 |

## 〔为什么是五份设计 + 五份工程/评审文档〕

因为它们回答**五个不同层次**的问题，变化频率和复用范围都不同：

| | 体系 | 运行时 | 记忆 | 跨机 | 页面范式 |
|---|---|---|---|---|---|
| 回答 | 系统由什么组成 | 一件事怎么执行 | 记住什么、怎么忘 | 两台机器怎么连 | 页面怎么接进来 |
| 复用范围 | 仅本产品 | 仅本产品 | 仅本产品 | 仅本产品 | **任何接 Agent 的产品** |
| 变化频率 | 中 | 高（边实现边调） | 中（参数要调） | 中 | 低（工程原则） |
| 开工时机 | 已完成 P0 | 次（R0–R3） | 与运行时并行（R4/R5） | 后（A0–A5） | 随时 |

**页面范式是可搬走的**——它不依赖本产品的具体架构，所以单独一份。
**运行时单独一份**，因为变化最快、最需要在实现中反复改。
**记忆单独一份**，因为它是一个完整子系统（322 行，占原运行时 37%），有自己的介质、状态机、算法、参数与有效性指标；而它与运行时是**单向弱耦合**——上下文装配只提到记忆 1 次，记忆反过来引用上下文 8 次。
**跨机单独一份**，因为它只在多机时才相关，而绝大多数使用是单机的。

**`tech-stack.md` 不是设计文档**，是 ADR 风格的决策记录——它回答"用什么实现"，不回答"系统是什么"。所以单独一类，按决策编号（D1、D2…）追加，每条写证据、代价和"什么时候改"。

**`sandbox-feasibility.md` 是可行性评估**——回答"某件事能不能做、代价多少、先做哪层"。它不是设计（不定义系统是什么），也不是决策（结论是"分层做"而不是"选 A 不选 B"）。
**`sandbox-language-choice.md` 是选型分析**——回答"三条技术路线哪条更好"，带本机实测数据。它比决策记录更详细：决策记录只写结论，它写**为什么、试了什么、踩了什么坑**。

## 阅读路径

| 你要做什么 | 读哪份 |
|---|---|
| 理解整个产品怎么运作 | [`agent-collaboration-design.md`](./agent-collaboration-design.md) §1–§5 |
| **动手实现 Agent 逻辑** | [`agent-runtime-design.md`](./agent-runtime-design.md)，从 §4 任务板开始 |
| **做记忆与睡眠巩固** | [`agent-memory-design.md`](./agent-memory-design.md)，从 §1.6 抽取契约开始 |
| **做多人 / 多机协作** | [`agent-a2a-design.md`](./agent-a2a-design.md)，从 §2 三条边界开始 |
| **写代码前定技术栈** | [`tech-stack.md`](./tech-stack.md)，从 §3 决策总览开始 |
| **评估安全隔离能做到什么程度** | [`sandbox-feasibility.md`](./sandbox-feasibility.md)，先看 §2 逐平台评估 |
| **决定沙箱用什么语言写** | [`sandbox-language-choice.md`](./sandbox-language-choice.md)，先看 §4 结论 |
| **复查设计有没有自相矛盾** | [`audit-response.md`](./audit-response.md)，看审计怎么找出逻辑死锁 |
| **验证多 Agent 到底值不值得** | [`experiment-plan.md`](./experiment-plan.md)，先看 §2 鸡生蛋问题与 §5.3 判定标准 |
| 接一个新页面 | [`agent-page-paradigm.md`](./agent-page-paradigm.md)，用 §10 的 checklist 过一遍 |
| 决定数据放哪 | [`agent-collaboration-design.md`](./agent-collaboration-design.md) §12 存储分布 |
| **继续开发（loop 怎么跑）** | [`dev-loop-protocol.md`](./dev-loop-protocol.md)，先看 §3 一轮做什么、§4 动态调整 |
| 想知道"为什么不做某个方案" | [`agent-collaboration-design.md`](./agent-collaboration-design.md) §17 被否决的设计 |

## 〔章节编号会冲突，引用时要带文档名〕

五份文档都从 §1 开始编号。所以引用 `§6` 是**有歧义**的。

**约定（按优先级）：**

| 场景 | 写法 | 例子 |
|---|---|---|
| **跨文档引用** | `文档名 §X` | `记忆 §1.6`、`体系 §12`、`跨机 §4` |
| **同一行已出现文件名或文档名** | 后续 § 归同一文档 | `见 agent-memory-design.md §1.6`、`体系 §5.8 压缩、§9.5 检索` |
| **本文档内引用** | 裸 `§X` 即可 | 运行时文档里写 `§4.3` |

**文档名简称：**

```text
体系  = agent-collaboration-design.md
运行时 = agent-runtime-design.md
记忆  = agent-memory-design.md
跨机  = agent-a2a-design.md
范式  = agent-page-paradigm.md
```

**〔为什么不用 C-6 / R-6 这种前缀〕** 评估过，结论是**收益小于代价**：

| 做法 | 代价 | 收益 |
|---|---|---|
| 给所有标题加前缀 | 约 150 个标题重写、全部锚点失效、约 160 处引用更新 | 裸引用也无歧义 |
| **只要求跨文档引用带文档名**（选这个） | 无 | 实际歧义已降到 0 |

审计结果：全部 `§` 引用中，**100 处是本文档内**（无歧义），**73 处已带文档名**，**0 处跨文档裸引用**。
所以前缀带来的额外收益是零，而代价是一大批机械改动和锚点失效风险。

**如果将来文档超过 8 份**，再考虑前缀——那时文档名会开始难记。

## 已废弃的文档

以下文件已被取代，**内容已删除**，避免误导：

| 旧文件 | 为什么废弃 |
|---|---|
| `agent-team-design.md` | 早期方案把消息存 MySQL、由服务端调度 Agent、用额度与轮数约束行为。这些都已推翻 |
| `agent-paradigm-design.md` | 早期页面范式，含"人不该看过程""强制版本坐标协议"等已被否决的内容 |

**废弃原因详见** [`agent-collaboration-design.md`](./agent-collaboration-design.md) §17『被否决的设计』——那一节的存在就是为了防止后来者（或未来的自己）重新提出已被否决的方案。

## 〔为什么不建更细的目录〕

五份文档、一个索引，够用。过早按 `adr/`、`design/`、`spec/` 分层，只会让"该放哪"变成新的讨论成本。等到文档超过 8 份再分。
