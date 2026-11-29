# 第 114 轮 · 第二段第 6 步：三路退出码判定

> §17 第 6 步，验收 20、21。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/exit-classify.ts` | **183 行**，零依赖 |
| `local/test/exit-classify.test.ts` | **25 条测试** |
| `.loop/destroy-exit.cjs` | 破坏验证（10 条） |

## ② 要解决的三种失败（它们的处置完全不同）

```text
① 沙箱坏了      —— 命令根本没跑；重试命令没有意义
② 被沙箱拒绝    —— 命令跑了但被挡；可以升权重试
③ 命令自己失败  —— 沙箱没问题；该看命令的输出
```

**混在同一个信号里，上层只能靠文案猜** —— 那是 codex 的路子，
它自己承认：

> We don't have a fully deterministic way to tell if our command
> failed because of the sandbox.

## ③ ★★ 我们的做法：独立退出码，不用 stderr 猜

```text
0     命令成功
n     命令自己的退出码
125   沙箱自身失败（SandboxFailed）
126   被沙箱拒绝（SandboxDenied）
```

**验收 20 的核心测试**：

```ts
classify({ exitCode: 1, stderr: 'Access denied\nOperation not permitted\nsandbox: x' })
  → command-failed     // 应用自己打印这些词，不该改变判定
```

**codex 会用关键词判，所以这类输出会被误判成拒绝。我们不会。**

## ④ ★ 三路优先级（顺序不能反）

```text
① 沙箱进程退出码（离散信号，由我们控制）
② stderr 前缀（文本，可能被命令伪造）
③ 命令自身退出码
```

**破坏 ⑩（顺序反转）抓到 4 条** —— 退出码优先于前缀这条被充分覆盖。

## ⑤ ★★ 前缀检查在退出码 0 之前

```ts
if (exitCode === 0) return succeeded;   // ← 如果在前
if (hasSandboxPrefix(stderr)) ...        // ← 就永远看不到
```

**为什么必须在 0 之前**：沙箱可能在"命令成功但收尾失败"时返回 0
并打前缀（例如 ACL 撤销失败）。那种情况必须报"沙箱问题"，
而不是"成功" —— 否则用户以为一切正常，实际沙箱已处于不确定状态。

**破坏 ⑤（挪到 0 之后）抓到 1 条。**

## ⑥ ★★ 前缀只认行首（验收 20 的另一半）

```ts
classify({ exitCode: 3, stderr: 'log line: jlc-sandbox: 假的' })
  → command-failed
```

**为什么只看行首**：命令可能 `cat` 我们的日志、或 echo 出包含前缀的内容。
只看行首能大幅降低误判。

**破坏 ③（改用关键词猜）抓到 6 条** —— 这是本轮抓得最多的一条。

## ⑦ ★ exitCode === null 归 sandbox-failed

```text
exitCode === null 意味着进程没有正常退出：
  · spawn 失败（沙箱 exe 不在、令牌创建失败）
  · 被信号杀死（超时/abort）
```

**归到 command-failed 会让模型去读一个空的输出找原因。**

**〔诚实说明〕** 超时归类为 `sandbox-failed` 有点粗糙 ——
它是"执行层的问题"而非"沙箱坏了"。
但当前 `ExecClass` 只有四类；等有第五类（`timeout`）时再细分。
**这个粗糙点记在这里，不当成已解决。**

## ⑧ ★ 工具失败码的映射（各有理由）

| 判定 | 工具码 | 为什么 |
|---|---|---|
| `denied` | `forbidden` | 策略决定，重试同一条没用；出路是升权（新调用） |
| `sandbox-failed` | `transient` | 环境问题，可能可重试 |
| `command-failed` | `invalid` | 模型该改命令 |
| `succeeded` | `null` | 不是失败 |

## ⑨ ★ 恢复提示的三条（§8.4）

```text
denied        → [sandbox: 被拒] + [sandbox: 可以升权重试]
sandbox-failed → [sandbox: 沙箱自身失败 —— 命令没有运行；这是沙箱问题，不是命令失败]
succeeded / command-failed → 不加标记
```

**为什么 `sandbox-failed` 必须说"不是命令失败"**：
不这么写，模型会反复重试一条永远不可能成功的命令。

## ⑩ ★★ 一次"破坏无效"（这次是我的错，不是测试缺）

破坏 ⑦ 一开始写的是"去掉 `\r` 清理"。**没抓到。**

查原因：

```text
\r 在行尾，而判定用 startsWith（只看行首）
→ 行首有没有 \r 完全不影响匹配
→ 这个破坏**语义上就是无效的**
```

**换成真正改变行为的破坏**：前缀常量拼错（`jlc-sandbox:` → `jlc_sandbox:`）
→ 永远匹配不到 → 抓到 **5 条**。

### 顺带的发现

`\r` 清理在当前实现里**其实是冗余的**（只用 `startsWith`）。
但我保留了它 —— 让 `hasSandboxPrefix` 的语义明确（"按行处理，去掉行尾符"），
将来若改成比较整行仍然正确。

> **破坏一个无影响的细节不是有效验证。**
> 这和"核验脚本报错先怀疑脚本"是同一类：**先确认你的验证手段本身有效**。

## ⑪ 破坏验证：10 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 125 → command-failed | 1 条 |
| ② | 126 → sandbox-failed | 2 条 |
| ③ | **改用 stderr 关键词猜** | **6 条** |
| ④ | null → command-failed | 2 条 |
| ⑤ | 前缀挪到 0 之后 | 1 条 |
| ⑥ | 只看整体 startsWith | 1 条 |
| ⑦ | 前缀常量拼错 | 5 条 |
| ⑧ | denied → transient | 1 条 |
| ⑨ | 提示缺"不是命令失败" | 1 条 |
| ⑩ | 优先级反转 | 4 条 |

## ⑫ 验证

```text
exit-classify 测试   25/25
全量                1,330 tests / 1,329 pass / 0 fail
六脚本              503 条断言全绿
破坏验证            10/10 抓到且还原干净
```

（上一轮的 `fsx-race` 偶发这次没出现。）

## ⑬ 下一步

§17 第 7 步：**三模式 + 默认 read-only**（§6.1），验收 19。

关键是把 `DEFAULT_SANDBOX_MODE = 'read-only'` 的语义落到
"不带 `sandbox_permissions` 的写命令被拒"。
