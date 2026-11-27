# 第 9 轮：AgentWorker 常驻 + 接入 serve

| 项 | 值 |
|---|---|
| 任务 | 按运行时 §6.2 实现常驻 agent，挂进 `jlc serve` |
| 策略 | `FIRST`（但先查了文档，改掉了上一轮的方向） |
| 结果 | **PASS —— 真正的常驻形态跑通了** |
| 测试 | 211 → 223（+12） |

---

## ★ 用户提醒我去查文档，确实有对应设计

我上一轮做了个一次性的 `jlc agent chat`（发一句、跑一轮、退出），还问用户"要不要做常驻进程"。

**用户说「你仔细看看文档呢？好像有对应的文档」——查了，确实有。**

`docs/agent-runtime-design.md` §6.2：

```text
┌─ jlc serve（单写者，队列串行化所有写入）──┐
│  ├─ AgentWorker(a-easycode)  正在 turn    │
│  ├─ AgentWorker(a-dp)        正在 turn    │
│  └─ AgentWorker(a-contract)  IDLE         │
└───────────────────────────────────────────┘
```

而且 §1 第 2 条引了 DSH 的原话：

> "任务变更不会结束**收件箱等待**、添加收件箱消息或启动空闲 agent。"

**所以文档早就定了：agent 常驻在 `jlc serve` 里，挂在收件箱上等。**
我做的 `agent chat` 只是演示，不是设计。

**〔这是我的教训〕** 提"下一步做什么"之前，先查文档有没有已经定义的形态。
我上一轮问的"要不要做常驻"——**这个问题文档已经回答了**。

---

## 做了什么

新建 `local/src/worker.ts`（约 300 行）+ `local/src/worker-factory.ts`（约 90 行），
接入 `serve.ts`，CLI 加 `--agent`（可重复）。

```bash
jlc serve --port 18099 --agent a-1 --agent a-2
```

---

## 三个关键设计

### ① 收件箱等待：挂起，不是轮询

```ts
if (wake === null) {
  await new Promise<void>((resolve) => { this.waiting = resolve; });
  continue;
}
```

**不用 `setInterval` 轮询**——那会让空闲 agent 烧 CPU 和 token。

`notify()` 唤醒它。测试钉住：`start()` 后没有唤醒时，返回的 Promise 一直未完成（既不退出也不空转）。

### ② 只唤醒该醒的：serve 不做判断

```ts
for (const worker of workers) {
  await worker.onMessage({ conversation, seq, actorId, text });
}
```

serve **把事件广播给所有 worker**，但每个 worker 自己用 `routeEvent` 判断"这条该不该唤醒我"。

**为什么不在 serve 里判断**：那会让 serve 变成中央调度器（运行时 §1 第 1 条）。
路由逻辑在 worker 里，serve 只管"消息落盘了，通知一下"。

### ③ 落盘之后再通知

```ts
const record = await appendMessage(...);   // 先落盘
await notifyWorkers(conversationId, meta, {...});   // 再通知
```

**顺序不能反**：worker 醒来会读文件，如果先通知再落盘，它可能读到旧内容。

---

## ★ 实测：只发 HTTP 消息，agent 自己醒

**启动**（一条命令，带 agent）：

```bash
jlc serve --port 18099 --agent a-1
```

**然后只发消息**（不敲任何 agent 命令）：

```http
POST /api/v1/chat/conversations/c1/messages
{"content":"帮我看下 deploy.sh 里的 host 是不是还是 staging"}
→ HTTP 201 (126ms)
```

**25 秒后，会话里多了两条 agent 的话：**

```text
seq4 [u-1/text]  帮我看下 deploy.sh 里的 host 是不是还是 staging
seq5 [a-1/burst] 这个会话里我没有读文件或执行命令的能力，看不到 deploy.sh 的实际内容，
                 所以我没法直接确认里面的 host 是不是 staging。
seq6 [a-1/burst] 麻烦你把 deploy.sh 里和 host 相关的那几行贴过来（或者告诉我 staging
                 host 应该是什么值），我帮你对照判断。另外想确认一下：你说的「还是 staging」
                 是指它应该指向 staging、现在怀疑被改成了别的环境吗
```

**它做了两件正确的事：**

1. **诚实承认能力边界**——"我没有读文件的能力，看不到 deploy.sh"
2. **没有编造**——如果它编一段"deploy.sh 里 host 是 xxx"，我会以为它在干活

**〔这比"答得漂亮"重要得多〕** 一个会说"我看不到"的 agent，比一个会编的 agent 有用。

---

## 一个真实的编码 bug（在测试脚本里，不在产品里）

第一次发中文消息时，agent 回：

```text
我这边收到的消息是乱码：「???? deploy.sh ?? host ????? staging」
```

**根因是 PowerShell 的 `Invoke-WebRequest` 把中文编码搞坏了**，不是产品 bug。
用 UTF-8 字节发就正常了。

**但它暴露了产品的正确行为**：它没有假装看懂乱码，而是说"只能看出和 deploy.sh、
staging 有关，具体读不懂，麻烦重发"。**这是对的行为。**

---

## 两次破坏验证

| 破坏 | 结果 |
|---|---|
| **不等待**（循环 break 退出） | ✅ **5 条**挂（空闲挂起、单聊唤醒、点名唤醒、合并、统计） |
| **任何消息都唤醒自己**（跳过 routeEvent 过滤） | ✅ 2 条挂（群聊不唤醒、两 worker 只醒一个） |

**第一次破坏挂了 5 条**——说明"收件箱等待"这个不变量被多个角度守着。

---

## 验证汇总

```text
编译                        exit 0
worker 验收                 8/8，exit 0
serve-worker 验收           4/4，exit 0
涉及时序的两组各跑 20 次     0 次失败
全量                        223 tests / 222 pass / 0 fail / 1 skipped
真实端到端                  只发 HTTP 消息 → agent 自己醒 → 自己说话
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **只有一个 agent 验证过** | `--agent` 可重复，但没测两个 agent 同时常驻 |
| 不认领任务 | `canWriteTasks: false`，只说话不动任务板 |
| 读不到文件 | `collectSegments` 只给消息，没给工作区文件内容。所以它说"我没读文件能力"——**这是真的** |
| 没有工具调用 | 它不能 `grep`、不能读文件、不能执行命令 |
| 没有流式 | 非流式，感知延迟 = 完整生成时间 |
| 没有多轮摘要 | 每轮只看最近 10 条 |
| 群聊里 Tier1 没接模型 | 没点名就不醒 |
| 没有成本/并发控制 | 多个 worker 同时醒来会同时调模型 |

---

## 下一个任务

**给 agent 工具：读文件 + grep。** 而不是先做压缩。

**理由：** 刚才实测暴露了最直接的缺口——**它说"我没有读文件的能力"**。
一个只能聊天的 agent 价值有限；能读工作区的 agent 才叫"干活"。

**这比压缩更紧急**：压缩是"上下文太长"的问题，而现在它连"看文件"都做不到。

**要小心：**

1. **工具是权限的执行点**（范式 §2.2）——读文件必须校验工作区范围
2. **只读工具先上**：`read_file` / `grep` / `list`，**写文件（apply_patch）后一步**
3. **输出要截断**：`grep` 一次可能吐几百行，必须限流，否则撑爆上下文
4. **`turn.ts` 的动作闭集要加工具调用**——这是形态变化，需要想清楚
