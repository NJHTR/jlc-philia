# 阶段二第 1 步：A18 工具执行管线

**日期**：2026-12-16
**轮次**：13（阶段二第 1 步）
**采纳点**：A18（工具执行管线十段）+ A24（additional_contexts 部分）+ A26（tool_use_id 配对）
**依据**：`docs/replication/06-k1-tools.md`

---

## 一、做了什么

新建 `local/src/tool-pipeline.ts`（约 430 行），把 codex `registry.rs` 的十段管线
在我方落地；改造 `executeTool` 接入管线（**可选参数，向后兼容**）。

### 十段

| 段 | 我方实现 | codex 依据 |
|---|---|---|
| ① invocation | `ToolUseIdGenerator` 生成 `agentId::counter` | `registry.rs:1` |
| ② pre-hook | `runHooks('pre')`，可 allow/deny/ask + additionalContexts | `pre_tool_use.rs:43` |
| ③ guard | `ControlToolGuard.checkControl` | `registry.rs:26` |
| ④ start | （并入 ⑥ finish 的配对语义） | — |
| ⑤ execute | 既有 `def.execute` + AbortController + timeout | — |
| ⑥ finish | 成功与失败路径都 push `finish` | — |
| ⑦ post-hook | `runHooks('post')`，**只能补充，不能改结论** | — |
| ⑧ trace | `ToolTrace`（append-only，时间由外部给） | — |
| ⑨ record | `recordExecuted`（成功与失败都记） | — |
| ⑩ metric | `emitMetric` | — |

### 关键设计决定（都写进代码注释）

1. **不给 pipeline 时行为完全不变** —— 既有 1861 测试零改动通过。
2. **`additionalContexts` 是可选字段** —— 没配 hook 就没有追加；设成必填会逼所有调用方改。
3. **hook 抛异常 → fail closed（当作 deny）** —— hook 是安全机制，「跑挂了」不能等于「放行」。
4. **post-hook 不能改结论** —— 已经执行了，只能补充信息。
5. **时间由外部给** —— `ToolTrace(now)`，不内部调 `Date.now()`；这是 A1 时间可插拔的前置。

---

## 二、实测数据

| 指标 | 值 |
|---|---|
| 新增测试 | **31 个** |
| 测试总数 | 1861 → **1892** |
| 通过 | **1891** |
| 失败 | **0** |
| skip | 1（既有） |
| 破坏验证 | **10 条全部抓到，0 漏，0 编译错** |
| 无害改动 | 2 条，**0 误报** |
| 产物检查 | **14 项全过** |

---

## 三、★ 破坏验证抓到的两个真实问题

### 问题 1：调用身份计数器每次都从 0 开始（实现缺陷）

**最初写法**：
```typescript
const toolUseId = pipeline === undefined ? '' : new ToolUseIdGenerator(agentId).next();
```

**后果**：每次调用都新建生成器 → 每次都返回 `a-1::0` → **两次调用 id 相同**
→ trace 无法区分调用、前后 hook 会配错对。

**抓到的测试**：`trace.forCall 能按 id 取回同一次调用的全部记录`
（报 `Cannot read properties of undefined (reading 'toolUseId')`）

**修正**：把计数器移到 `ToolPipeline` 里（`idGenerators: Map<string, ToolUseIdGenerator>`），
新增 `nextToolUseId(agentId)` 方法。计数器跨调用存在。

### 问题 2：测试没有真正区分「短路」与「不短路」（测试缺陷）

**最初的测试**「deny 优先于 ask」里，ask hook 在前、deny hook 在后。
把 deny 的短路去掉（继续跑后面的 hook），**测试仍然全绿** ——
因为 deny 在后面，无论短路与否最终结论都是 deny。

**这是破坏验证的核心价值**：它证明了测试本身不够格。

**修正**：新增测试「★ deny 在前时短路」，deny 在前、ask 在后。
短路 → 结论 deny 且后面的 hook 不跑；不短路 → 后面的 ask 覆盖结论。
两种行为结论不同，所以能抓到。

---

## 四、产物检查脚本的一处自纠

第一次跑产物检查报 `FAIL 5. 关键阶段真的被写入 trace（3 段被 push）`。

**按约束「核验脚本报错先怀疑脚本本身」**：查了 `tools.ts` 实际的 push 调用，
发现 `pre-hook`/`guard`/`post-hook` 用的是**多行写法**：

```typescript
pipeline.trace.push(
  'pre-hook',
  toolUseId,
  ...
);
```

而脚本只匹配单行 `push('x'`。**是脚本的问题，不是代码的问题。**
已修正为同时匹配单行与多行。

---

## 五、留下什么

### 文件

| 文件 | 变化 |
|---|---|
| `local/src/tool-pipeline.ts` | **新建**（约 430 行） |
| `local/src/tools.ts` | 改造 `executeTool`（+约 180 行）、`ExecuteResult` 加可选字段、`ExecuteOptions` 加 `pipeline` |
| `local/test/tool-pipeline.test.ts` | **新建**（31 个测试） |
| `.loop/fusion/break-tool-pipeline.cjs` | **新建**（10 条破坏 + 2 条无害） |
| `.loop/fusion/verify-tool-pipeline-artifacts.cjs` | **新建**（14 项检查） |

### 未做（记录下来，不假装做了）

| 项 | 为什么没做 | 何时 |
|---|---|---|
| ④ start 独立段 | 当前完成语义并入 finish，没有独立的 start 事件 | 阶段二第 3 步（SQ/EQ 协议）时补 |
| A19 `OrCancelToolExt` | 需要改 execute 的返回类型，牵动所有工具 | 阶段二独立一步 |
| A21 并行执行 | 依赖 A19 的取消能力 | A19 之后 |
| A22 真实限频 | 当前 `DEFAULT_CONTROL_TOOL_GUARD` 只认名字，不做限频 | 需要真实 sleep/spawn 工具时 |

---

## 六、验证命令

```powershell
npm run local:test                                        # 1891 pass / 0 fail
node .loop/fusion/break-tool-pipeline.cjs                 # BREAK-TEST OK（10/10）
node .loop/fusion/verify-tool-pipeline-artifacts.cjs      # ARTIFACT-CHECK OK（14/14）
```
