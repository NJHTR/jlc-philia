# 第 8 轮：模型接入 + 可试用入口

| 项 | 值 |
|---|---|
| 任务 | 模型接入（OpenAI 兼容）+ 让 agent 能真的跑一轮 |
| 策略 | `FIRST` |
| 结果 | **PASS —— 第一次端到端跑通真实模型** |
| 测试 | 195 → 211（+16） |

---

## ★ 第一次真的跑通了

实测输出（真实调用 `deepseek-flash`）：

```text
→ 唤醒：这是单聊，对方直接对我说（seq 1）
→ 装配：3 段，37/19200 token
→ 决策：调 deepseek-flash…
  usage: prompt 442 / completion 252（其中思考 89）/ 2282ms
  思考：The user says "部署一下 hp" - deploy hp. I'm a-1, a local agent.
        I don't have context on what "hp" is. I should ask for clarification...
  决定：指令「部署一下 hp」信息不足，我不知道 hp 指什么、部署到哪个环境，需要先确认再动手。

a-1：
  收到，不过「hp」这条我这边上下文不够，先确认几件事再动手：
  1）hp 指的是哪个服务/仓库？（给我个路径或链接就行）
  2）部署到哪个环境：本地、测试还是线上？
  3）有没有现成的部署脚本或流程（比如 deploy.sh、CI 流水线），还是需要我现写？
  你回一句或者直接把仓库路径丢给我，我就照着执行。
```

落盘验证：

```text
seq1 [u-1/text]  部署一下 hp
seq2 [a-1/burst] 收到，不过「hp」这条我这边上下文不够…
seq3 [a-1/burst] 1）hp 指的是哪个服务/仓库？…
seq4 [a-1/burst] 你回一句或者直接把仓库路径丢给我…
```

**它做了三件正确的事：**

1. **没瞎猜**——上下文里没有 hp 的信息，它没有编造
2. **主动反问**——拆成三个具体问题，不是笼统的"请补充信息"
3. **给了下一步**——"把仓库路径丢给我，我就照着执行"

---

## 做了什么

新建三个模块：

| 文件 | 行数 | 作用 |
|---|---|---|
| `local/src/model.ts` | ~230 | OpenAI 兼容客户端：非流式 + 重试 + 超时 + key 加载 |
| `local/src/decide.ts` | ~200 | 装配结果 → 提示词 → 调模型 → 解析并校验决策 |
| `local/src/agent-chat.ts` | ~330 | 端到端一轮：写消息 → 路由 → 装配 → 决策 → turn → 打印 |

CLI 新增两个命令：

```bash
jlc agent config set-key <key>                                  # 存到 ~/.jlc/secrets.json
jlc agent chat <convId> --agent <agentId> --text <话>            # 让 agent 真跑一轮
```

---

## 关键设计

### ① 零运行时依赖

用 Node 内置 `fetch`，不引官方 SDK。代价是重试/超时/解析自己写，约 230 行。

**重试只针对可恢复错误**：网络异常、429、5xx。
400/401/403 直接抛——重试没意义，只会让调用方等更久。

### ② thinking 默认开启

`deepseek-flash` 默认带思考（`reasoning_tokens: 89`）。决策类任务想清楚更好，
所以我们不关它，并把 `reasoning_content` 也存进 trace——**便于人看"它为什么这么决定"**。

### ③ 非法 JSON 不重试

```ts
const issues = validateShape(parsed);
if (issues.length > 0) {
  throw new DecisionFormatError(...);   // 不重试
}
```

**理由**（运行时 §7.1）：试同样的 prompt 大概率得到同样的错。
把错误放进下一轮上下文（`options.previousError`），让模型自己纠正。

### ④ 提示词只写"你是谁、能做什么、边界"

**不写"必须先 A 再 B"这类流程规则。** 行为约束靠架构（动作闭集 + 校验）。

并且有一条测试专门盯这个：

```ts
for (const banned of ['你必须先', '每次都要', '务必先', '第一步', '不要说太多']) {
  assert.ok(!sys.includes(banned), `system 里不该出现流程约束：${banned}`);
}
```

### ⑤ key 绝不进仓库

只从环境变量 `DEEPSEEK_API_KEY` 或 `~/.jlc/secrets.json` 读。
后者在用户主目录，不受 git 管。**已验证仓库里搜不到 key。**

---

## 一个发现：围栏处理最初是冗余的

破坏验证时把"去掉 ```json 围栏"改掉，**测试没挂**。

原因：`indexOf('{')` 到 `lastIndexOf('}')` 已经能覆盖围栏内容。

**但有个场景围栏确实必要**：解释文字里也带大括号时——

```text
格式示例是 {"reason":"...","actions":[]}，但我的真实输出是：
```json
{"reason":"真实理由","actions":[]}
```
```

只靠"第一个 { 到最后一个 }"会把两个对象粘成一个非法 JSON。

**补了这个用例后，破坏验证才抓到。** 说明：
**破坏验证不只是确认测试有效，它还能发现"哪些代码是冗余的、哪些是必要的但要补证明"。**

---

## 验证汇总

```text
编译                  exit 0
decide 验收           16/16，exit 0
重复跑 20 次          0 次失败
全量                  211 tests / 210 pass / 0 fail / 1 skipped
真实 API 调用         成功（prompt 442 / completion 252 / 2282ms）
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **`agent chat` 是一次性的** | 发一句、跑一轮、退出。没有常驻进程监听新消息 |
| 没有多轮上下文 | 每轮只装配最近 10 条消息，不累积摘要 |
| 没有任务板操作 | `agent chat` 里 `canWriteTasks: false`，只说话不认领 |
| 没有流式 | 用非流式（`stream: false`）。流式是为了降低感知延迟，不是必需 |
| **只走"单聊/点名"唤醒** | Tier1 相关度没接模型判断，群聊里没点名它不会醒 |
| 没有 `defer`/`settle` 的实际使用 | 动作支持，但模型还没被引导去用 |
| 没有成本控制 | 每轮都全量调模型，没有缓存、没有小模型分流 |

---

## 下一个任务

**R4 压缩**：`shadowedSeqs` + 回读。

**为什么先做压缩而不是记忆：** 因为多轮对话很快就撑爆窗口。
没有压缩，"多轮"根本跑不起来；记忆是"跨会话"的事，可以后做。

**要小心：**

1. **压缩不是删除**——原文永远留在日志里，`shadowedSeqs` 只是"视图里不显示"
2. **压缩后必须重放 Required 段**（系统约束、被 @ 的那条），否则模型丢边界
3. **`shadowedSeqs` 是权威地址列表**，不能靠重算摘要推算
4. 压缩本身要能崩了恢复（`compaction/start` + `compaction/end`）
