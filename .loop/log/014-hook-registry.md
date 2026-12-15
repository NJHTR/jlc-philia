# 阶段二第 2 步：A23 / A24 钩子注册表 + hook-context 注入

**日期**：2026-12-16
**轮次**：14（阶段二第 2 步）
**采纳点**：A23（五种事件）+ A24（additional_contexts 完整注入）
**依据**：`docs/replication/07-k6-hooks.md`

---

## 一、做了什么

### 1. `local/src/hook-registry.ts`（新建）

统一的钩子注册表，五种事件共用一套注册/匹配/执行/留痕语义：

```text
SessionStart / UserPromptSubmit / PreToolUse / PostToolUse / PreCompact
```

**为什么只做五种（不做 codex 的十种）**：
- 四种实时语音相关 → 外围簇，不复刻
- `ModelRequest` → 与 guardian 重叠，guardian 已 INCONCLUSIVE
- `Interrupt` → 我方语义未定
- 剩五种是内核必需

### 2. `ToolPipeline` 改为委托注册表（向后兼容）

第 13 轮的 `hooks: ToolHook[]` 写法仍可用 —— 通过 `adaptToolHook` 适配进注册表。
两套写法并存，`registry` 优先。

**为什么要收口**：两套实现必然漂移。第 13 轮自实现 runHooks 时只有工具级两个事件；
现在有五种事件、要统一匹配/短路/留痕，必须一处实现。

### 3. `assemble.ts` 加 `hook-context` 段

`KIND_ORDER` 新增 `hook-context`，排在 `trigger` 之后 `recent` 之前。
新增 `hookContextsToSegments(contexts, source, age)` 转换函数。

**为什么用 `Optional` / `Commentary` 而不是 `Required`**：
- `Required` 不会被驱逐 —— 某条钩子每次说很多话会挤爆预算
- `Commentary` 是「旁注」档（第二档被驱逐），合理
- 代价是紧张时会被砍；**代价已被 `evicted` 记录覆盖**（判据 6）

---

## 二、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **27 个** |
| 测试总数 | 1892 → **1919** |
| 通过 | **1918** |
| 失败 | **0** |
| 破坏验证 | **13 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **20 项全过** |

---

## 三、★ 破坏验证抓到的三个真实问题

### 问题 1：钩子抛异常的文案变了（回归被测试拦住）

委托注册表后，消息从 `hook 抛异常：...` 变成 `钩子 tool-hook-pre-0 抛异常：...`。

**这是改进**（带 hookId，能定位是哪条钩子），但既有测试断言旧文案，报了 1 个失败。

**处理**：保留新文案（更具体），更新断言为 `/抛异常/`。

### 问题 2：`hook-context` 从 KIND_ORDER 删除是编译错，不是行为错

第一版破坏 #11 是「删掉 `'hook-context'`」。但那会让 `SegmentKind` 联合类型失效，
产生**编译错误** —— 按规则**不算抓到**。

**处理**：改成「挪到末尾」（类型仍合法，但顺序错），这才是真行为破坏。抓到。

### 问题 3：★ 抛异常时记录里的 decision 没被断言

破坏 #2 把抛异常分支 `records` 里的 `decision: 'deny'` 改成 `'allow'`，**测试仍全绿**。

**原因**：既有测试只断言了**返回值**的 `res.decision`，没断言**记录里**的 `records[0].decision`。

**为什么这是真问题**：记录是留痕（判据 6）。
如果记录说 `allow` 而实际 fail closed 成 `deny`，**事后追查会被误导**。

**处理**：新增测试「★ 抛异常时记录里的 decision 也必须是 deny（不只是返回值）」。

---

## 四、★ 一个必须承认的缺口：PreCompact 没有触发点

本轮建了五种事件的注册表，但**只有四种有真实触发点**：

| 事件 | 触发点 | 状态 |
|---|---|---|
| `PreToolUse` / `PostToolUse` | `ToolPipeline.runHooks` | ✅ 已接 |
| `UserPromptSubmit` | 尚无（worker.onMessage 未接） | ⚠️ 注册表支持，未接线 |
| `SessionStart` | 尚无 | ⚠️ 注册表支持，未接线 |
| **`PreCompact`** | **不存在** | ❌ 见下 |

**实测发现**：`compaction.ts` **没有任何调用方**（只在 `index.ts` 里被 `export *`）。
它是孤立模块（与 `.loop/fusion/orphans.cjs` 之前的分析一致）。

**所以 PreCompact 无处可挂。**

**这是本轮最诚实的结论**：
> 注册表支持五种事件，但接线只完成两种。
> 剩下三种需要先在调用方（worker / serve）建触发点。

**INCONCLUSIVE（I36）**：
- 为什么推不出：`compaction.ts` 无调用方，无法确定压缩在何处被触发
- 需要什么才能推出：先决定压缩由谁触发（worker 的心跳？turn 结束时？），再接线
- 本轮处理：注册表不阻塞，接线留下一轮

---

## 五、留下什么

### 文件

| 文件 | 变化 |
|---|---|
| `local/src/hook-registry.ts` | **新建**（约 340 行） |
| `local/src/tool-pipeline.ts` | 改为委托注册表、加 `registry`/`hookSink` 选项、暴露 `hooks` getter |
| `local/src/assemble.ts` | KIND_ORDER 加 `hook-context`、新增 `hookContextsToSegments` |
| `local/test/hook-registry.test.ts` | **新建**（27 个测试） |
| `.loop/fusion/break-hook-registry.cjs` | **新建**（13 条破坏 + 2 条无害） |
| `.loop/fusion/verify-hook-registry-artifacts.cjs` | **新建**（20 项检查） |

### 未做（记录，不假装做了）

| 项 | 为什么 | 何时 |
|---|---|---|
| `UserPromptSubmit` 接线 | 需改 `worker.onMessage` | 下一轮或第 5 步（SQ/EQ） |
| `SessionStart` 接线 | 需改 worker 启动路径 | 同上 |
| **`PreCompact` 接线** | **`compaction.ts` 无调用方** | 先定「压缩由谁触发」 |
| 钩子配置来源 | 依赖 A45 配置分层（第 7 步） | 第 7 步 |
| 外部命令钩子（`CommandHookRuntime`） | 安全性需评估（I19） | 待定 |

---

## 六、验证命令

```powershell
npm run local:test                                       # 1918 pass / 0 fail
node .loop/fusion/break-hook-registry.cjs                # BREAK-TEST OK（13/13）
node .loop/fusion/verify-hook-registry-artifacts.cjs     # ARTIFACT-CHECK OK（20/20）
```
