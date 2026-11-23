# docs/ 文档地图

**〔为什么有这个文件〕** 因为文档会变多，而"文件名说明它回答什么问题"这件事需要一个地方把约定写下来，否则半年后没人知道该翻哪份。

## 命名约定

```text
<主体>-<视角>-<类型>.md
```

看到文件名就能判断该不该打开，不必先读内容。

| 文件 | 主体 | 视角 | 回答什么问题 |
|---|---|---|---|
| [`agent-collaboration-design.md`](./agent-collaboration-design.md) | Agent | **collaboration（纵向）** | 本地 + 服务端 + git 怎么组成协作系统：会话、权限、工作区、Agent 运行时、睡眠与记忆 |
| [`agent-page-paradigm.md`](./agent-page-paradigm.md) | Agent | **paradigm（横向）** | 一个页面怎么把 Agent 接进来：六层结构、PageAdapter、反模式清单 |

## 〔为什么是两份而不是一份〕

因为它们的**复用范围**不同：

| | 协作体系（纵向） | 页面范式（横向） |
|---|---|---|
| 复用范围 | 仅这套产品 | **任何接 Agent 的产品** |
| 变化频率 | 中（架构演进时变） | 低（工程原则） |
| 谁在看 | 架构、产品 | 业务开发 |

页面范式是**可搬走的**——它能用于别的产品，所以不该和"这套产品的架构决策"混在一起。

## 阅读路径

| 你要做什么 | 读哪份 |
|---|---|
| 理解整个产品怎么运作 | 先读 [`agent-collaboration-design.md`](./agent-collaboration-design.md) §2–§5 |
| 接一个新页面 | 直接读 [`agent-page-paradigm.md`](./agent-page-paradigm.md)，用 §10 的 checklist 过一遍 |
| 决定数据放哪 | [`agent-collaboration-design.md`](./agent-collaboration-design.md) §12 存储分布 |
| 想知道"为什么不做某个方案" | [`agent-collaboration-design.md`](./agent-collaboration-design.md) §17 被否决的设计 |

## 已废弃的文档

以下文件已被取代，**内容已删除**，避免误导：

| 旧文件 | 为什么废弃 |
|---|---|
| `agent-team-design.md` | 早期方案把消息存 MySQL、由服务端调度 Agent、用额度与轮数约束行为。这些都已推翻 |
| `agent-paradigm-design.md` | 早期页面范式，含"人不该看过程""强制版本坐标协议"等已被否决的内容 |

**废弃原因详见** [`agent-collaboration-design.md`](./agent-collaboration-design.md) §17『被否决的设计』——那一节的存在就是为了防止后来者（或未来的自己）重新提出已被否决的方案。

## 〔为什么不建更细的目录〕

两份文档、一个索引，够用。过早按 `adr/`、`design/`、`spec/` 分层，只会让"该放哪"变成新的讨论成本。等到文档超过 6~8 份再分。
