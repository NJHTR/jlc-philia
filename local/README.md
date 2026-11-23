# local/ —— 本地运行时（P0）

对应 [`../docs/agent-collaboration-design.md`](../docs/agent-collaboration-design.md) 的 **P0 地基**：
本地目录约定、工作区别名、字典表、启动校验。

**当前状态：P0 已完成并通过 31 个测试。** 没有网络、没有模型调用——那些是 P1/P2。

---

## 跑起来

```bash
# 编译
pnpm run local:build

# 测试（31 个）
pnpm run local:test

# 试一试
node local/dist/src/cli.js init
node local/dist/src/cli.js dict check
node local/dist/src/cli.js workspace add jl .
node local/dist/src/cli.js conv create grp-001 --actor u-a --kind human --name "项目群"
node local/dist/src/cli.js conv join grp-001 --actor a-easycode --kind agent
node local/dist/src/cli.js conv send grp-001 --actor u-a --text "@easyCode 看下架构"
node local/dist/src/cli.js conv read grp-001
```

`JLC_HOME` 可覆盖 `~/.jlc`（测试与多实例隔离都靠它）。

---

## 目录结构

```text
local/
├─ src/
│  ├─ fsx.ts           原子写 / 锁 / 内容寻址复制
│  ├─ paths.ts         ~/.jlc 布局、项目级 .jlc、路径穿越防护
│  ├─ workspace.ts     别名注册表（路径永不上传）
│  ├─ config.ts        用户级 → 项目级 → 项目本地级 分层合并
│  ├─ dict.ts          字典解析、稳定排序、启动契约校验
│  ├─ dict-codes.ts    代码侧声明（常量只做引用）
│  ├─ message.ts       ndjson 消息流、seq、burst、附件
│  ├─ conversation.ts  会话 meta + 两个指针
│  ├─ cli.ts           命令行
│  └─ index.ts         barrel
├─ dict/dict.json      随包字典（9 类型 / 38 个声明项）
└─ test/               31 个测试（node:test）
```

运行时的磁盘产物：

```text
~/.jlc/
├─ config.json
├─ workspaces.json            别名 → 本地路径
└─ mirror/<conversationId>/
   ├─ meta.json               参与者（人/Agent 同构）
   ├─ messages.ndjson         一条消息一行
   ├─ cursors/<actorId>.json  两个指针
   └─ attachment/<sha256>-<name>
```

---

## 几个刻意不"简化"的地方

| 点 | 做法 | 为什么不能简化 |
|---|---|---|
| **原子写** | 临时文件 + rename | 消息流是真相源，撕裂写入会让整条记录不可解析 |
| **加锁** | 独占锁文件，超时抛错 | 分配 seq 需要"读末尾 + 追加"的临界区；静默降级会写出重复 seq |
| **fsync** | 追加后显式 `handle.sync()` | 崩溃后不能留下"写了但没落盘"的错觉 |
| **损坏行隔离** | 畸形行收集进 `malformed`，不影响其余消息 | 一条坏行不该让整个会话不可读 |
| **锁与数据分离** | 游标锁是 `.a1.lock`，数据是 `a1.json` | 早期版本共用路径，锁文件被当成游标读，表现为"游标损坏" |
| **字典启动校验** | 缺失即拒绝启动，错误聚合全部缺失项 | 运行时拼写错误会写出脏数据，排查成本远高于启动失败 |
| **路径穿越防护** | `assertSafeId` 拒绝 `/`、`..`、Windows 非法字符 | 架构禁区 #1 的前置校验 |
| **稳定排序** | `(sortOrder, 原始下标)` | 只按 sortOrder 时并列顺序不确定，列表会抖动 |

---

## 两个指针：已读 ≠ 已处理

这是"稍后回复"能成立的前提，也是本轮实现中最容易写错的一处。

```text
lastReadSeq   我看到哪了        → 已读回执，别人可见
pendingSet    我看到了但没处理   → 私有待办
```

- `markRead(seq)` 只推进 `lastReadSeq`，**不清空 `pendingSet`**
- `defer(seq)` 把消息挂进待办，同时推进已读
- `settle(seq)` 才销账
- 待办的其余清理交给睡眠（§9.2 N3）

实测：

```text
defer(3)      → lastRead=3, pending=[3]
read-upto(4)  → lastRead=4, pending=[3]   ← 已读前进，待办仍在
settle(3)     → lastRead=4, pending=[]
```

---

## 工作区：身份是 id，不是路径

从 DSH（`deepseek-harness`）的 `workspace` 子系统学到三件事，已回填到本实现：

| 点 | DSH 的做法 | 本实现 |
|---|---|---|
| **身份** | `WorkspaceId` 是生成的 uuid,"never the path: path normalization rewrites paths, and a reference anchor must stay stable" | 每条记录有稳定 `id`（uuid）。消息/授权引用 **id**，别名可改名而不破坏历史 |
| **唯一性** | `realpathNormalize`（`fs.realpath`，尾斜杠/`..`/符号链接全解析）是唯一规范，"a symlink to an owned directory collides" | `canonicalize()` 用 `realpath`；同一真实目录不能被两个别名拥有 |
| **目录消失** | `status()` 返回 `'ok' \| 'missing-dir'`，"A missing directory never mutates the record" | `workspaceStatus()` 只报告，不改记录 |

实测：

```text
$ jlc workspace add jl . --title "监理系统"
{ "id": "7bf0a97c-…", "name": "jl", "path": "…\\jl", "title": "监理系统" }

$ jlc workspace rename jl jianjian
{ "id": "7bf0a97c-…", … }        ← id 不变，引用不破

$ jlc workspace add dup "…\\jl\\local\\.."
错误：该目录已被工作区「jianjian」占用（路径经 realpath 规范化后相同）

$ rm -rf 目录 && jlc workspace status gone
{ "status": "missing-dir" }       ← 记录仍在，路径未改写
```

**〔为什么初版是错的〕** 初版只有 `name` + `path`，唯一性用 `path.resolve` 判定。这有两个真 bug：
1. `path.resolve` 不做 `realpath`，`/a/b` 与指向它的符号链接会被当成两个工作区
2. 身份绑定在别名上，改名就等于换了一个工作区，历史引用全断

---

## 消息格式

```jsonl
{"actorId":"u-a","kind":"text","text":"@easyCode 看下架构","seq":1,"ts":"…"}
{"actorId":"a-easycode","kind":"burst","text":"好","burstId":"b1","seq":2,"ts":"…"}
{"actorId":"a-easycode","kind":"burst","text":"我看下目录结构","replyToSeq":1,"burstId":"b1","seq":3,"ts":"…"}
```

- **一条消息一行**：`grep` 天然可用，损坏只损失一行
- **burst**：一次发言的多条碎片共享 `burstId`（人的节奏）
- **`replyToSeq`**：显式引用它回的那条，不是"回复最后一条"
- **`refs`**：只放引用（`sha256` + 相对路径），内容在 `attachment/`
- **没有** `kind: interrupt`、没有优先级——插话就是追加一条消息（§8.3）

---

## 借鉴了哪些上游

| 来源 | 借了什么 |
|---|---|
| **DSH**（`deepseek-ai/deepseek-harness`，MIT，TypeScript） | `workspace` 子系统：身份用 uuid 而非路径、`realpath` 作为唯一性规范、目录消失只报状态不改记录、删除注册不删目录与历史；`attachment`、`compaction`、`context` 等包的职责切分 |
| **Claude Code** | 用户级 / 项目级 / 本地级分层配置；`~/.claude/` 式目录；`MEMORY.md` 200 行可通读索引的思路；确定性 vs 非确定性约束的划分 |
| **EasyCode** | `agent-message-board-client` 的 Channel / Post / Thread / Subscription 模型（会话=Channel，消息=Post，回复链=Thread）；`easycode-home` 的 `AGENTS.override.md` 覆盖顺序；记忆的 `CANDIDATE` 状态机与 `confidence` 规则 |
| **Codex** | 每会话 append-only JSONL 的 rollout 存储方式 |

**没有自研的部分**：文件原子写、锁、JSONL 追加、内容寻址——都是平台原语，直接组合。

---

## 还值得从 DSH 抄的（尚未实现）

读 `docs/subsystems/workspace.md` 时记下的、P0 还没做的四点：

| DSH 机制 | 内容 | 为什么值得 |
|---|---|---|
| **archive / pin** | archive 只是把会话从分组里隐藏（不删日志）；pin 让它浮到未 pin 之前。两者都是 registry 级持久集合 | 比"删除别名"更细腻：隐藏 ≠ 删除，历史仍可访问 |
| **`workspace/session-activity` 瀑布 + `session-stop`** | 归档前先问"这个会话还有在跑的吗"；有就拒绝，除非显式 `stopActivity: true` | **不要把正在运行的东西悄悄藏起来**——与禁区 #3（不能绕过审计）同源 |
| **pending-mutation marker** | 需要写两张表（record + order）时，先写标记；启动时只解标记的那一次，未标记的不一致直接判损坏 | 多文件写入的崩溃安全。我们的注册表是单文件原子写，暂时不需要，但拆表时必须补 |
| **模型可见面独立** | registry 本身"adds no model-visible surface of its own (no tools, no prompt text, no session events)"；模型访问走单独的 `session-query/tool-session-list`，只暴露 id/title/path | 正是范式文档说的"能力工具化"：注册表不给模型看，工具才给 |

**注意**：以上四点写进 [`../docs/agent-collaboration-design.md`](../docs/agent-collaboration-design.md) 的时机是 P1（会话层），因为 archive/pin 和 session-activity 都依赖会话状态。

---

## P0 之外还没做的

| 项 | 归属 |
|---|---|
| 服务端：身份/令牌、会话成员权威、授权记录、消息中转 | P1 |
| Agent 运行时：感知环、唤醒、并行执行、轨迹 | P2 |
| 权限三元组、审批流、A2A 双开关 | P3 |
| 记忆账本、索引上限、增量巩固、睡眠五阶段 | P4 |
| 师徒、传递记忆、晨会 | P5 |
| 策略分层、旋钮、反馈 | P6 |

**注意**：§12 存储分布定的是"记忆在本地 SQLite"，P0 尚未引入 SQLite——记忆账本是 P4 的事，先用文件，到时再决定是否上 SQLite。
