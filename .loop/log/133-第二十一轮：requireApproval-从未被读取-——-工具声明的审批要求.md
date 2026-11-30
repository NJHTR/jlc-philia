# 第 133 轮 · 第二十一轮：`requireApproval` 从未被读取 —— 工具声明的审批要求形同虚设

## 41. 第二十一轮：`requireApproval` 从未被读取 —— 工具声明的审批要求形同虚设

> 产出：`tools.ts` 闸门合并 `requireApproval` + 9 条测试 + 破坏验证 4 条

### 41.1 ★★ 实测确认的缺口

```text
requireApproval 在 5 个文件里出现 12 次：
  tools-fs.ts     3 次  （全是 permission: { requireApproval: false })
  tools-run.ts    2 次  （注释 + permission: { requireApproval: true })
  tools-taskboard 5 次  （全是 false）
  tools-write.ts  1 次  （permission: { requireApproval: true })
  tools.ts        1 次  （**只有类型定义**）
```

**没有任何代码读它来发起审批。**

**后果**：`run_command` 与 `apply_patch` 声明 `requireApproval: true`，
但审批完全靠调用方给 `preExecute`。**调用方忘了给 → 直接跑。**

### 41.2 ★★★ 第一版实现是错的（值得记）

第一版让 `requireApproval=true` 把调用方的 `allow` **覆盖**成 `ask`。

**跑全量：14 条测试挂了** —— 全是 `run_command` / `apply_patch` 相关。

**这不是测试太弱，是实现错了：**

```text
preExecute 的语义是"前置闸门" —— 它返回 allow 就是**调用方已经批准了**
（可能已经走过审批流程）。再强制转成 ask 是重复打扰。
```

**若照第一版实现**：`run_command` 在任何有人闸门的场景下**永远无法执行**
——因为闸门说 allow 会被降成 ask，而 ask 又要审批通道。

### 41.3 正确的语义

```text
preExecute 给了  → 以它为准（它已经包含了审批的结果）
preExecute 没给  → 用工具声明的 requireApproval 决定
```

**为什么不是「取更严」**：
`allow` 在 `preExecute` 的语境里不是「没审核」，而是「审核过了」。
**把它降成 ask 等于不信任调用方** —— 而调用方是我们自己的代码。

**与「deny 优先于 allow」的区别**：
那是 §5.2 的**策略层**规则（`denyWrite` 优先于 `defaultAccess`）。
与「工具声明 vs 调用方闸门」是**两件不同的事**，不该套同一个规则。

### 41.4 ★★ 学到了什么

| 直觉 | 实际 |
|---|---|
| "两个安全规则冲突时取更严" | **不一定** —— 要看两者语义是否同类 |
| `allow` 总是「允许」 | 在 `preExecute` 语境里是「已批准」 |

**「取更严」在策略层对（deny vs allow），在闸门层错（声明 vs 已批准）。**

### 41.5 破坏验证：4 条全抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 不读 `requireApproval`（缺口回归） | **3 条** |
| ② | `requireApproval` 无条件覆盖（调用方永远批不了） | 1 条 |
| ③ | `requireApproval=false` 也转 ask（过度封锁） | 1 条 |
| ④ | `ask` 无通道时放行（fail-open） | 2 条 |

**② 抓到的正是 §41.2 那个错误实现** —— 说明这条测试有保护价值。

### 41.6 ★ 14 条测试的更新说明

改成加 `approvalAvailable: true` + `askUser: () => allow`。

**为什么这不是「改断言让它通过」**：
修复前那些测试过，是因为 `requireApproval` **完全没生效** —— 那是缺口。
修复后它们过，是因为**给了审批通道并批准** —— 那才是真实场景。

**两条路径的差别**：前者是「没人检查」，后者是「检查了并通过」。

### 41.7 验证

```text
tools-require-approval 测试   9/9
全量测试                      1,568 tests / 1,567 pass / 0 fail
破坏验证                      4/4 抓到且还原干净
六脚本                        全绿
```

### 41.8 仍未完成

| 缺口 | 状态 |
|---|---|
| `requireApproval` 生效 | **✅ 已完成** |
| `worker-factory` 惰性回收无测试 | 待补 |
| `tool-loop` 侧透传无自动化测试 | 待改进 |
| 「被拒」→126 | 架构限制 |
| **`preExecute` 在生产路径上由谁给** | **未接** —— `worker-factory` 仍未给 `preExecute` |

**最后一行值得注意**：`requireApproval` 现在只在**没有 `preExecute`** 时生效。
而生产路径（`worker-factory`）**本来就不给 `preExecute`** ——
所以那条路径会走「工具声明」分支，**这正是我们要的**。

**但 `preExecute` 本身（调用方自定义闸门）在生产路径上还没有实现** ——
`worker-factory` 不传它。这意味着 `writeScope` 之类的运行时检查还没接上。
---

---

> 本文件由第 154 轮的补齐脚本从设计文档抽取生成 ——
> 这些轮次的原始记录在 `docs/permission-sandbox-design.md`，
> 这里同步为 `.loop/log` 的逐轮日志（目标要求该目录是产物之一）。
