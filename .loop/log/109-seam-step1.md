# 第 109 轮 · 第二段第 1 步：四层 seam 抽象

> 第一段已完成（§18 状态表 13 项全有结论）。
> 本轮开始第二段，实现 §17 第 1 步：`SandboxProvider` / `SandboxPolicy` / `confine`。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/sandbox-seam.ts` | **284 行**，零依赖纯 TS |
| `local/test/sandbox-seam.test.ts` | **28 条测试** |
| `.loop/destroy-seam.cjs` | 破坏验证脚本（7 条破坏） |

## ② 这一层做什么，不做什么

**只做包装**：`confine(argv, policy)` 返回**新的 argv**，**不执行**。
执行属于第 1 层（`spawn`）。

照 DSH 的 seam 原文：

> `confine()` 异步返回用于强制执行限制的 argv，或以 `SandboxUnavailableError`
> 拒绝；**绝不允许静默无限制放行**。

**好处**：
- 换后端不动执行器
- 可测（近似纯函数：argv + policy 进，argv 出）
- 失败关闭容易实现

## ③ ★ 把实测结论编码进类型

这一轮最重要的不是"写了个接口"，而是**把前四轮的实测结论变成不可绕过的约束**：

| 实测结论 | 怎么编码 |
|---|---|
| 默认必须是 read-only（§6.1） | `DEFAULT_SANDBOX_MODE = 'read-only'` + 测试 |
| **Windows ACL 自认 partial**（§24：设备不受 ACL 约束） | `BACKEND_ENFORCEMENT['windows-restricted-token'] = 'partial'` |
| **fs 围栏不是内核边界**（DSH 原文） | `BACKEND_ENFORCEMENT['fs-fence'] = 'partial'` |
| **Job Object 嵌套下失效**（§21.3） | `ConfinedCommand.pidTreeCleanup: 'job' \| 'pid-tree' \| 'none'` |
| **writableRoots 必须共享**（§7.5 硬要求） | 导出**唯一**一个 `writableRoots()` |
| 失败关闭（§8.6 不变式 1） | `mustFailClosed()` + `SandboxUnavailableError` |
| **danger-full-access 不咨询 provider**（DSH） | `mustFailClosed` 对它直接返回 false |

### ★ 为什么 `pidTreeCleanup` 这个字段很重要

实测发现：宿主若已把进程树放进 Job，内层的
`TerminateJobObject` 与 `KILL_ON_JOB_CLOSE` **都返回成功但杀不掉**。

所以清理方式**不能写死成 Job**，必须在 `ConfinedCommand` 里显式声明：

```ts
pidTreeCleanup: 'job' | 'pid-tree' | 'none'
```

实现阶段据此决定"要不要额外记 PID 树"。

## ④ ★★ writableRoots 是唯一推导源

设计 §7.5 的硬要求：

> `FileFence` 与沙箱必须共享同一个 `writableRoots()` 与同一个 denyWrite 判定函数。

所以本模块导出**唯一**一个 `writableRoots(policy)`，
后续 `FileFence` 与 `confine` 都必须调它。

**不共享的后果**：迟早出现"沙箱挡住但 apply_patch 放行"的裂缝。
**破坏验证第 ⑤ 条**专门测这个（去掉去重后立刻挂）。

## ⑤ ★ 路径校验的经典陷阱

```ts
// ❌ 错：/work 会把 /workspace/x 判成"在 /work 内"
if (t.startsWith(root)) return true;

// ✅ 对：加分隔符
if (t.startsWith(root + sep)) return true;
```

**破坏验证第 ③ 条**把正确的换回错的 → 测试立刻挂。

## ⑥ 一次真实的测试失败（值得记录）

6 条测试一开始挂了。原因**不是代码错，也不是断言错**，
而是 **`node:path` 的 `resolve/sep` 是平台相关的**：

```text
测试写死 POSIX 风格：'/work/proj'
Windows 上 resolve() 得到：'C:\work\proj'
→ 期望值与实际值对不上
```

**改法**：测试里加一个 `p(...segments)` 辅助，用 `resolve(sep, ...)`
生成**当前平台**的路径。这样同一份测试在三平台都能跑。

**〔教训〕凡是路径相关的测试，都不能写死某一种风格。**

## ⑦ 破坏验证：7 条全部被抓到

| # | 破坏 | 抓到的测试 |
|---|---|---|
| ① | 默认模式改成 workspace-write | 1 条 |
| ② | read-only 也返回工作区根 | 1 条 |
| ③ | `startsWith` 替代 `root + sep` | 1 条 |
| ④ | Windows 后端自报 `full` | **2 条** |
| ⑤ | 去掉可写根去重 | 1 条 |
| ⑥ | partial 后端在 require 时不失败关闭 | 1 条 |
| ⑦ | 没有后端时标记 unrestricted | 1 条 |

**第 ④ 条抓到 2 条**特别有意义：它同时暴露了
"完整度自报错误"和"失败关闭失效"两个后果。

**还原后编译成功、0 失败** —— 破坏验证脚本自己也做了清洁性检查。

## ⑧ 全量验证

```text
local 测试        1,187 tests / 1,186 pass / 0 fail（新增 28 条）
verify-perm       136 条 ✅
verify-perm-facts  57 条 ✅
verify-perm-coverage 163 条 ✅
verify-goal        64 条 ✅
verify-probe       72 条 ✅
verify-sandbox2    11 条 ✅
```

## ⑨ 一个 tsc 偶发崩溃

第一次编译返回 `exit=-1073741819`（`0xC0000005` 访问冲突）。
**重跑就好了** —— 这是 tsc 自身的偶发崩溃，不是我的代码问题。

**不能让这种偶发崩溃被当成"编译失败"** —— 会误判自己的改动。
遇到异常退出码先重跑一次。

## ⑩ 下一步

§17 第 2 步：**执行层**（spawn / stdio / 超时 / 截断）。
它接第 1 步的 `ConfinedCommand`，是真正"跑起来"的那一层。

验收 13（输出截断）会在那一步落地。
