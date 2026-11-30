# 第 152 轮 · 生产路径端到端确认 —— 沙箱真的被装配

> 设计文档 §66。`.loop/verify-prod-e2e.cjs`（第 11 个核验脚本，6 条断言）。

## 要回答的问题

静态审计证明「每个导出都有调用方」。**但那是静态引用 —— 生产路径真的把沙箱装进去了吗？**

旧缺口记录：`serve.ts 里还没有真实装配，端到端只在探针里手工跑通`。

## ★★ 追踪结果：链路是完整的

```text
jlc serve --agent <id>
   ↓ cli.ts 的 serve 分支
   const workers = await Promise.all(
     agents.map((agentId) => buildWorkerForCli({ agentId, root })),
   );
   const handle = await serve({ root, port, workers });
   ↓ worker-factory.ts 的 buildWorkerForCli
   const provider = new WindowsRestrictedTokenProvider({ ... });   ← 沙箱在这里装配
```

**〔`serve.ts` 为什么不自己造 worker〕** 它**故意**接收外部传入的 `workers`（第 67、149 行）。

> 「因为 worker 需要拿到**同一个实例**才能被它通知。serve 内部新建一个，worker 手里那个就永远是空的。」

**所以 `serve.ts` 没有 `buildWorkerForCli` 不是缺口 —— 那是正确设计。**

## ★★★ 实测

```text
[init --name laowang]   exit=0
[workspace add demo]    exit=0
[agent init a1]         exit=0
[serve --agent a1]      启动成功：http://127.0.0.1:54146
                        stderr 为空 —— provider 构造没失败
```

## ★★ 6 条断言

| # | 断言 | 结果 |
|---|---|---|
| ① | `init` 成功 | ✓ |
| ② | `workspace add` 成功 | ✓ |
| ③ | `agent init` 成功 | ✓ |
| ④ | **`serve` 启动成功** | ✓ |
| ⑤ | **stderr 无错误** | ✓ |
| ⑥ | 沙箱 exe 存在 | ✓ |

## ★★ 证明什么、没证明什么

| | 内容 |
|---|---|
| **证明了** | 生产路径真的跑通，provider 构造成功 |
| **没证明** | 「模型调 `run_command` 时沙箱真的挡住越界写」—— 那需要真的 LLM 调用 |

**但那条链路的每一环都有单独测试。这是本目标下能做到的最强端到端，不夸大。**

## ★★ 澄清：CLI 没有沙箱一级命令

CLI 的 30 个 case 里没有 `run` / `exec` / `sandbox` 命令。

**〔这不是缺口〕** 沙箱的定位是 agent 工具调用的执行层，不是给人手动跑命令的入口。

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
