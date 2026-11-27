# 第 14 轮：把工具接进 worker

| 项 | 值 |
|---|---|
| 任务 | agent 真的能读文件 |
| 策略 | `FIRST`（先读体系 §6 工作区） |
| 结果 | **PASS —— 它真的读了代码** |
| 测试 | 306 → 315（+9） |

---

## ★ 实测：它读了 `local/src/tools.ts`

```text
=== 统计 ===
  处理唤醒: 1 | 说话: 6 | 工具轮次: 4 | 决策失败: 0

=== 工具轨迹 ===
  步骤1 tool_calls  read_file({"path":"local/src/tools.ts","limit":30}) → ok
  步骤2 tool_calls  read_file({"path":"local/src/tools.ts","offset":30,"limit":40}) → ok
  步骤3 tool_calls  read_file({"path":"local/src/tools.ts","limit":24}) → ok
  步骤4 tool_calls  read_file({"path":"local/src/tools.ts","limit":30}) → ok
  步骤5 actions
```

**它说的话（6 段 burst）：**

```text
读完了。local/src/tools.ts 整个文件 495 行，开头 30 行是一整块大注释 ——
也就是这个文件的「设计决策记录」，正文代码从第 39 行才开始。

文件定位：这是整个项目的**工具层**（capability layer）的公共类型与基础设施，
不是某个具体工具的实现。

注释里写清了它的三处融合来源：① 自家「范式」§2.2 的能力层八要素…
…

要不要我继续往下读到具体的 ToolSpec 定义和 schemas() 白名单实现？
```

**〔这三件事都对〕**

1. **行数对**（495 行）
2. **定位对**（工具层公共类型，不是具体实现）
3. **主动给下一步**（"要不要继续往下读"）

**上上轮它说"我没有读文件的能力"——这句话现在不成立了。**

---

## 做了什么

新建 `local/src/agent-workspace.ts`（约 90 行）+ 9 个测试，改 `worker.ts` 与 `worker-factory.ts`。

**工作区解析链：**

```text
agent config.workspaces: ["jl"]        ← 存别名，不存路径（体系 §6.2）
        ↓ resolveAgentWorkspaces
workspace registry: jl → C:\...\jl      ← 解析成真实路径
        ↓ pickWorkspaceRoot
workspaceRoot: 绝对路径 → 交给工具层的 resolveInWorkspace
```

---

## 三个设计决定

### ① 授权放 agent 自己的 config，不放全局

**依据：体系 §7.1「权限不是 Agent 的属性」** —— 权限是 `(Agent, 工作区, 授予者)` 三元组。

```jsonc
// agents/a-1/config.json
{ "workspaces": ["jl"], "tools": ["read_file", "grep", "list"] }
```

另一个 agent 可以是 `workspaces: []`（只能读会话消息）。

### ② 存别名，不存绝对路径

**依据：体系 §6.1「别名不是路径」+ §6.2「配置分层」** —— 路径是你机器上的本地事实，别人不需要知道。

所以 `config.workspaces` 是 `["jl"]`，不是 `["C:\\Users\\...\\jl"]`。
换机器、换目录，配置不用改。

### ③ 失效别名不阻断启动

```ts
export async function resolveAgentWorkspaces(root, config): Promise<WorkspaceResolution> {
  // 不抛错：一个别名失效不该让 agent 整个启动失败
  return { resolved, failed };
}
```

**〔为什么〕** agent 应该能继续干活（只是不能读那个目录），**而这个失效必须能被看到**——
所以 `failed` 带原因，`describeWorkspaces` 会把它渲染出来。

**〔反例〕** 如果解析失败就抛错，那么一个人删了一个目录，整个 agent 就起不来了。

---

## 一个深挖：它为什么重复读同一段？

轨迹里步骤 1、3、4 都读了 `offset 1`。**这是不是历史丢失的 bug？**

**用裸 HTTP 验证：**

```text
第一次调 → tool_calls: ["read_file","read_file"]
不带 reasoning_content 喂回去 → tool_calls: undefined   ← 正确收敛
带 reasoning_content 喂回去   → tool_calls: undefined   ← 也正确收敛
```

**结论：喂回机制正常，带不带 reasoning_content 都能收敛。**

所以重复读是**模型自己的选择**（它想再核对一下开头行号），不是历史丢失。

**〔这条值得记〕** 看到一个可疑现象，先做**最小验证**排除自己的 bug，
再决定是不是要改设计。我差点去改 `messages` 构造。

---

## 可观测

`worker.recentToolSteps()` 暴露工具轨迹；`stats.lastToolCallCount` 记录轮次；
每次唤醒落盘到 `agents/<id>/wakes.ndjson`（含沉默）。

实测痕迹文件里两条：

```text
WATCH seq=1 这是单聊，对方直接对我说    ← 第一次（没消息，它选择不看）
BURST seq=1 这是单聊，对方直接对我说    ← 第二次（读到文件，说了 6 段）
```

**同一 seq 两条记录，因为第一次 wake 时消息还没落盘。** 这符合设计：
"没看到"和"看到了不说话"都是合法状态，各自留痕。

---

## 验证汇总

```text
编译                exit 0
agent-workspace 验收 9/9，exit 0
时序测试压测        worker / serve-worker / tool-loop 各 15 次，0 失败
全量                315 tests / 314 pass / 0 fail / 1 skipped
真实端到端          agent 读了 495 行的文件并正确总结
```

---

## 遗留

| 项 | 说明 |
|---|---|
| **重复读同一段** | 模型自己的选择，不是 bug。可以在装配里提示"本轮已读过"来减少 |
| 多工作区没做 | `pickWorkspaceRoot` 取第一个；应该让模型显式指定 `workspace` 参数 |
| 没有写工具 | `apply_patch` 还没接（只读先上） |
| **没有 OS 级沙箱** | 进程内校验挡不住绕过；`run_command` 也还没实现 |
| 工具结果没进装配的 Retention | 结果段应该参与驱逐策略 |
| 没有 token 成本上限 | 只限步数和时间 |

---

## 下一个任务

两条路：

| 选项 | 理由 |
|---|---|
| **OS 级沙箱 S1**（Rust 受限令牌） | 现在权限只是进程内校验；沙箱才是真边界 |
| **装配里告知"本轮已读过哪些文件"** | 减少重复读，省 token |

**我倾向沙箱**——因为现在 `read_file` 的安全性完全依赖 `resolveInWorkspace`，
而一旦加了 `run_command`，这条路就被绕过了。**趁还没加 `run_command`，先把沙箱做上。**
