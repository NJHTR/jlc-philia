# local/ —— 本地运行时

对应 [`../docs/agent-collaboration-design.md`](../docs/agent-collaboration-design.md) 的 **P0 地基**：
本地目录约定、工作区别名、字典表、启动校验、会话消息流、**本地守护进程**。

**当前状态：P0 + 本地守护进程完成，56 个测试（55 通过 + 1 条件跳过）。**
仍然没有模型调用——那是 P2。

---

## 跑起来

```bash
# 编译
pnpm run local:build

# 测试（56 个）
pnpm run local:test

# 初始化 + 设置本地身份（本地优先产品不需要注册登录）
node local/dist/src/cli.js init --name "林晓" --id u-a

# 试一试
node local/dist/src/cli.js dict check
node local/dist/src/cli.js workspace add jl .
node local/dist/src/cli.js conv create q1 --actor u-a --kind human --name "项目群"
node local/dist/src/cli.js conv join q1 --actor a-easycode --kind agent
node local/dist/src/cli.js conv send q1 --actor u-a --text "@easyCode 看下架构"
node local/dist/src/cli.js conv read q1

# 启动本地守护进程（给界面用）
node local/dist/src/cli.js serve --port 18099
```

`JLC_HOME` 可覆盖 `~/.jlc`（测试与多实例隔离都靠它）。

---

## 本地守护进程（`jlc serve`）

**为什么需要它**：浏览器和渲染进程读不了本地文件，必须经由一个进程。它同时也是"界面 → 本地运行时"的唯一通道。

**关键设计：路径与字段名和旧后端一致**（`/api/v1/chat/*`），所以界面几乎不用改就能跑在本地运行时上——先验证架构，再谈 Electron。

```text
GET  /api/v1/chat/conversations            会话列表（只含我参与的）
GET  /api/v1/chat/conversations/:id        详情（成员 + 消息）
GET  /api/v1/chat/conversations/:id/read-states
POST /api/v1/chat/conversations/:id/messages
POST /api/v1/chat/conversations/:id/read
GET  /api/v1/chat/contacts                 候选参与者（来自我的会话）
GET  /api/v1/health
```

实测：

```text
1. 未授权           -> 401
2. 会话列表         -> 200 [{"id":"q1","name":"项目群","unreadCount":2,"group":true,…}]
3. 会话详情         -> 200 成员 2 消息 2
   消息: 1:我:@easyCode 看下架构 | 2:a-easycode:好，我看下
4. 发消息           -> 201 {"id":"3","senderName":"林晓","own":true,…}
5. 外部 Origin      -> 403
6. 回环 Origin      -> 200 http://localhost:5173
```

### 安全（不能省的三条）

本地 HTTP 服务是**真实攻击面**——任何本机进程、任何网页都可能来敲门。

| 措施 | 防什么 |
|---|---|
| **只绑 `127.0.0.1`** | 不暴露到局域网 |
| **必须带 `Bearer <token>`**，token 每次启动随机生成 | 其他本机进程、其他网页读你的会话 |
| **校验 `Origin` 只允许回环** | DNS rebinding：外部网页把自己的域名解析到 127.0.0.1 来打你的守护进程 |

**〔为什么不能只靠"绑 127.0.0.1"〕** 因为浏览器里任何一个网页都能向 127.0.0.1 发请求。没有 Origin 校验和令牌，`evil.com` 就能读你的全部对话。

### 身份

本地优先产品**打开就能用**，不需要注册。身份只是"我是谁"，用于给消息署名：

```json
// ~/.jlc/config.json
{ "self": { "actorId": "u-a", "displayName": "林晓" } }
```

没设置身份时 `serve` **拒绝启动**——静默生成随机 id 会让消息署名不可预期。

---

## 与旧前端的关系

`../src/` 是**界面原型**，不是产品。评估结论：

| 部分 | 行数 | 处置 |
|---|---|---|
| `styles/app.css` | 595 | ✅ 全留（真设计系统：`--shell-gap`、`--panel-radius`、clamp 响应式、玻璃遮罩） |
| `layouts/MainLayout.vue` | 458 | ✅ 留（玻璃渲染编排，很贵） |
| `components/*` | 338 | ✅ 留 |
| `views/MessagesView` `MailView` `WorkbenchView` `ModuleView` | 938 | ✅ 留骨架，改数据源 |
| `views/AuthView` | **1390** | ⚠️ **最大单文件，但最不需要**——本地单机不该有注册/验证码/密码找回 |
| `api/` + `auth/` + `types/` | 517 | 🔧 替换为本地运行时客户端 |
| `../server/`（Spring 4459 行） | — | ❌ 按新架构退役（MySQL 方案与设计相反） |

**占比：86% 是界面（可复用），12% 是数据层（要换）。**

**唯一的硬冲突**：界面的 `id` 是 `number`，会话 id 是字符串（`q1`、`grp-001`）。类型要改，`MessagesView` 里几处 `Number(...)` 也要改。

---

## 目标结构

```text
local/     核心运行时（已完成 P0 + serve）   Node、文件为真相
ui/        界面（从 src/ 迁入）              Vue，对接本地守护进程
desktop/   Electron 外壳（最后做）           包装 ui/ + local/
service/   薄服务（跨机协作）                Node + SQLite，只搬消息
```

**顺序**：先把 `ui/` 接上 `serve` 跑起来 → 再包 Electron → 最后做跨机薄服务。

---

## 目录结构

```text
local/
├─ src/
│  ├─ fsx.ts           原子写 / 锁 / 内容寻址复制
│  ├─ paths.ts         ~/.jlc 布局、路径穿越防护
│  ├─ workspace.ts     别名注册表（路径永不上传）
│  ├─ config.ts        用户级 → 项目级 → 项目本地级 分层合并
│  ├─ dict.ts          字典解析、稳定排序、启动契约校验
│  ├─ dict-codes.ts    代码侧声明（常量只做引用）
│  ├─ message.ts       ndjson 消息流、seq、burst、附件
│  ├─ conversation.ts  会话 meta + 两个指针
│  ├─ identity.ts      本地身份
│  ├─ serve.ts         本地守护进程（HTTP）
│  ├─ cli.ts           命令行
│  └─ index.ts         barrel
├─ dict/dict.json      随包字典（9 类型 / 38 个声明项）
└─ test/               56 个测试（node:test）
```

运行时的磁盘产物：

```text
~/.jlc/
├─ config.json                self 身份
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
| **两级持久性** | `append` 可见 / `flush` 落盘 | 批量写入不必每条 fsync，但调用方能明确知道何时安全 |
| **撕裂尾部修复** | 写路径在首次 append 前截断 | 残行会永久留在文件里，每次读都报错 |
| **损坏行隔离** | 畸形行收集进 `malformed` | 一条坏行不该让整个会话不可读；但**不静默丢弃** |
| **锁与数据分离** | 游标锁是 `.a1.lock`，数据是 `a1.json` | 早期版本共用路径，锁文件被当成游标读 |
| **字典启动校验** | 缺失即拒绝启动，错误聚合全部缺失项 | 运行时拼写错误会写出脏数据 |
| **路径穿越防护** | `assertSafeId` 拒绝 `/`、`..`、Windows 非法字符 | 架构禁区 #1 的前置校验 |
| **稳定排序** | `(sortOrder, 原始下标)` | 只按 sortOrder 时并列顺序不确定 |
| **守护进程令牌 + Origin 校验** | 见上文 | 本地 HTTP 是真实攻击面 |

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

## 从 DSH `persistence` 学到的：两级持久性

DSH 的会话持久化把「可见」和「落盘」分成两个操作，这个区分我原来没有：

> `append` 成功后消息在该实例上**可见**，但只有 `flush` 才承诺**崩溃后仍在**。
> 「读永不返回撕裂尾部」，而截断发生在**写路径、下一次 append 之前**。

已回填到本实现：

| 能力 | 签名 | 说明 |
|---|---|---|
| 追加（可见） | `appendMessage(root, conv, draft, { durable })` | 默认 `durable: true`；批量场景可传 `false` |
| 持久性屏障 | `flushConversation(root, conv)` | 唯一承诺"崩溃后仍在"的操作；空会话是幂等 no-op |
| 撕裂尾部修复 | 内部 `repairTornTail` | 写路径在首次 append 前截断残行 |

**〔为什么默认 durable=true〕** DSH 默认尽力而为、由调用方显式 flush，因为它的写入频率高。我们的消息是真相源，"发出了但崩溃后消失"比慢一点更糟，所以默认同步落盘；需要批量时再显式降级。

**〔撕裂尾部的边界，我一开始写错了〕** 第一版把「以换行结尾但 JSON 非法的末行」也当作撕裂截掉了。这是错的：

- 换行是行内最后一个字节 → **以换行结尾 ≡ 这一行被完整写出**
- 所以「以换行结尾 + JSON 非法」是**真损坏**，不是撕裂，必须报告给人看，不能静默丢弃
- 只有**没有换行结尾**的末段才是"从未完成的 append"的碎片

修正后测试从 1 个失败变为全通过，并补了两条边界用例（撕裂尾部被修复 / 中间坏行仍报畸形）。

实测：

```text
$ # 模拟崩溃：追加半行 '{"actorId":"u-a","kind":"te'
$ jlc conv send c1 --actor u-a --text "第二条"
$ jlc conv read c1
    "seq": 1, "text": "第一条"
    "seq": 2, "text": "第二条"      ← seq 连续，残行未污染
```

### 还没抄、但记下的

| DSH 机制 | 内容 | 为什么值得 |
|---|---|---|
| **`SessionHandle` 写租约** | 句柄是**唯一入口**，不是按 id 寻址的服务方法；活跃持有者存在时第二次 `open(id,'write')` 以 `SessionAlreadyOwnedError` 拒绝 | 我们现在是"每次操作加锁"，不是"租约"。跨进程场景下租约更安全，也不会让修复和活跃轮次竞速 |
| **崩溃恢复不截断中断的轮次** | 以 `turn/start` 无 `turn/end` 结尾的日志**不截断也不修复**；resume 计算 `interruptedTurnClosers`（缺失的工具错误、未闭合的 `step/end`、合成的 `turn/end{interrupted}`）后追加 | 对应我们：崩溃时 `state: STREAMING` 的消息需要合成收尾，而不是删掉 |
| **修复只在写所有权下进行** | 只读观察方只在**内存中**配平冷日志，绝不回写 | 我们的 `readMessages` 已经是只读的，符合这条 |
| **有界 write-behind 窗口** | 首个待处理事件开启固定批窗口，后续事件加入但**不重置截止**；到期一次性 append | 高频写入时减少 fsync 次数。我们现在一条一次，量大时要补 |

---

## DSH `agent-team`：团队是任务板，不是聊天室

这条直接影响我们的团队设计（设计文档 §9.8 层级与师徒）：

| 维度 | DSH 的做法 | 我们的设计 |
|---|---|---|
| 团队是什么 | **共享任务 DAG** + subagent 成员 | 有层级（VETERAN/REGULAR/APPRENTICE）+ 师徒 |
| 成员沟通 | 普通 subagent 消息，保留真实发送方 Session id | 会话消息（一致） |
| **任务变更是否唤醒 agent** | **否**——"任务变更不会结束收件箱等待、添加收件箱消息或启动空闲 agent。需要 agent 处理任务更新时，发送明确消息" | 我们还停留在"层级决定谁问谁"，没明确这条 |
| 任务状态 | `pending` / `in_progress` / `completed` / `deleted`（墓碑保留） | 复用 `im_work_item` + `im_task_event` |
| 并发控制 | `revision` 做 **compare-and-set**，每次变更 +1 | 没设计 |
| 依赖 | `blockedBy` 边必须指向未删除任务，且**维持无环** | 没设计 |
| 写范围 | `writeScopes` 是**提示性路径前缀，不是锁** | 没设计 |
| 历史权限 | **"历史名册条目不授予权限"** | 没明确 |

**最该抄的三条：**

1. **任务板与消息严格分离。** 任务变更绝不隐式唤醒 agent——想让它看任务，就发一条消息。这条把"调度"和"通知"彻底解耦，比我们设计的"层级路由"干净得多。
2. **`revision` 的 compare-and-set。** 任务状态机天然需要乐观并发；`revision +1` 比加锁简单且可重放。
3. **`writeScopes` 是提示不是锁。** 这直接支持我们"权限是数据、不是硬闸门"的立场——写范围重叠只是**警告**，不是拒绝。

**需要重新审视的：** DSH 没有 rank/mentor 概念。我们的"师徒"若不落到具体机制（投递记忆 + 求助），就只是标签。**建议 P5 重新评估是否真的需要 rank，还是把它降级为"记忆沉淀程度的派生值"**（设计文档本来就说了"资历不是设出来的，是记忆沉淀的自然结果"）。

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
