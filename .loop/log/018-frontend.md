# 第 18 轮：前端联调

| 项 | 值 |
|---|---|
| 任务 | 让浏览器里能看到 agent 工作 |
| 策略 | `FIRST` |
| 结果 | **PASS —— agent 在浏览器里读代码并回话** |
| 测试 | 342（+0，本轮无新增单测；改动靠类型检查与端到端验证） |

---

## ★ 实测：浏览器里 agent 自己醒来、读了代码

通过 vite 代理走完整用户旅程：

```text
① 登录: u-1 老王
② 会话: c1「a-1」4未读
③ 发消息 id=5 own=true
④ 等 agent 醒来回复（最多 60s）...
⑤ agent 回复了，消息总数: 13
```

**agent 的回话：**

```text
[a-1] 补充一句：这次读到了。上一轮两个调用被拒是权限问题，
      现在 local/ 的读权限有了，read_file 和 list 都正常返回。

[a-1] local/src/tools.ts 共 495 行。1-35 行是一整段文档注释…

[a-1] 值得挑一处：第⑥步输出校验失败走的是 fail('invalid', ...)，而 fail 会把
      value 置 null，跟④参数校验失败的 code 完全一样，上层只能靠文案区分
      是输入错还是输出错。若要区别处置…
```

**注意最后一段——它读代码时发现了一个真 bug。** 见下文。

---

## 三处契约偏差，每处都有理由

### ① id 从 `number` 改成 `string`

前端的 `ConversationSummary.id`、`ChatMessage.id`、`Contact.id` 原本都是 `number`
（Java 后端用数据库自增 Long）。

**本地运行时的 id 本来就是字符串**：会话是 `c1`，参与者是 `u-1` / `a-1`。

改成数字只会丢失可读性，还得在服务端造一层"数字 → 字符串"的映射表——**而那张表必然过时**
（运行时 §1 第 2 条讲过的同一个道理）。

### ② `AuthUser.id` 也改成 `string`（= actorId）

这是**最关键的建模修复**。原来的问题是：

```text
auth 用户 id: 1        （数字，照 Java 契约）
会话成员 id:  u-1       （字符串，local 事实）
```

**两个 id 空间没连起来**——登录后的用户对应不到会话里的成员，
前端 `member.id === currentUserId` 永远不成立。

修法：`User` 加 `actorId = u-<id>`，对外暴露 `actorId` 作为 `id`。

> **本地运行时没有数据库序列，身份就是 actorId。**

### ③ 启动身份变成可选

`serve` 原来启动时必须 `requireSelf()`。但有了用户系统后，
**登录用户自己就是身份**，不该再要求一个"本机身份"。

改成：有 auth 时启动身份可选（兜底 `local`），没有 auth 时才必须。

---

## 两套令牌都要认

```ts
const sessionUser = auth !== null && presented !== ''
  ? await auth.findByAccessToken(presented) : null;
if (presented !== token && sessionUser === null) → 401
```

**只认一套都会让另一条路径失效：**

| 只认 | 后果 |
|---|---|
| 启动令牌 | 前端登录后所有请求 401 |
| 会话令牌 | CLI / agent 工具路径用不了 |

---

## ★ agent 读代码时发现了一个真 bug

它说：

> "第⑥步输出校验失败走的是 `fail('invalid', ...)`，而 `fail` 会把 value 置 null，
> 跟④参数校验失败的 code 完全一样，上层只能靠文案区分是输入错还是输出错。"

**验证：确实是。**

```ts
validateAgainst(def.parameters, args, ...)  →  fail('invalid', ...)   // ④
validateAgainst(def.output, value, ..., ToolOutputError)  →  fail('invalid', ...)   // ⑥
```

**为什么这是 bug：** 这两件事的处置完全不同——

| | 谁的问题 | 该怎么办 |
|---|---|---|
| 参数不合规 | **模型填错了** | 告诉它改一下重试 |
| 输出不合规 | **工具实现有 bug** | 重试没意义，要上报给人 |

混在同一个 `invalid` 里，上层只能靠文案字符串去猜。

**修法：新增 `output_invalid` 码。**

**〔这条值得记〕** 这个 bug 是我写工具层时没发现的，**是 agent 读自己的代码时发现的**。
这正好证明了"给 agent 读代码的能力"有价值——它不只是个聊天机器人。

---

## 邮件模块的处理

`MailView.vue`（467 行）、`api/mail.ts`、`types/mail.ts` 与本产品无关——
本地运行时没有邮件服务。

做法：**从路由和导航里移除，并在 `tsconfig.app.json` 的 `exclude` 里排除**
（`@ts-nocheck` 对 `.vue` 不生效）。

**没有删除文件**——它们属于原产品的功能，不该被我顺手删掉。

---

## 验证汇总

```text
local 编译          exit 0
local 全量          342 tests / 341 pass / 0 fail / 1 skipped
前端类型检查        0 错误（原 20+）
前端构建            ✓ built in 1.62s
端到端              vite 代理 → serve → agent 读代码并回话
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **前端没有 agent 状态显示** | 看不到"它在想""它调了工具"。`recentToolSteps()` 已有数据，前端没消费 |
| 没有流式 | 回复是一次性出来的，不是逐字 |
| 会话创建走不通 | `createConversation(memberIds)` 对应 Java 后端的"给我建一个和这些人的会话"，本地运行时需要显式 id |
| `WorkbenchView` 还是原产品的 | 与本产品无关，暂留 |
| 没有登出后的 UI 反馈 | `logout()` 清了本地状态，但页面不跳转 |
| **agent 的工具轨迹没进界面** | 这是下一步最有价值的：让人看到它读了哪些文件 |

---

## 下一个任务

**把工具轨迹显示出来**。理由：`worker.recentToolSteps()` 已经有数据，
但人看不见。而"它读了哪些文件、调了什么"正是人建立信任的关键——
没有这个，agent 的回话在黑盒里。

数据已经在，只差一个接口 + 一段 UI。
