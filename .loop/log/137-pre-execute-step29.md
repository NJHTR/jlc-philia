# 第 137 轮 · 第二段第 29 步：五维判定接进生产闸门

> §17 第 29 步。**`checkAction` 的调用者：0（除测试）。**

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/pre-execute.ts` | **约 300 行**，零外部依赖 |
| `local/test/pre-execute.test.ts` | **19 条测试** |
| `.loop/destroy-pe.cjs` | 破坏验证（6 条） |
| `local/src/worker.ts` / `worker-factory.ts` | 接线 |
| `docs/permission-sandbox-design.md` | **v1.24**：新增 §42 |

## ② ★★ 实测确认的缺口

```text
checkAction 的调用者：0（除测试）
worker-factory 的 preExecute：undefined
```

**第 3 步写了 492 行的五维判定（46 条测试），但它一次都没在生产路径上跑过。**

后果：**`writeScope` / `denyWrite` / 命令白名单全都没生效。**

## ③ ★★★ 关键难点：从 args 推出维度

`checkAction` 需要 `writePath` / `readPath` / `argv` / `tool`，
而 `args` 是**工具自定义的**。

**所以需要每个工具声明「从 args 提取哪些维度」。**

**〔为什么不在闸门里 `switch (toolName)` 硬编码〕**
那会让「加一个工具」必须同时改两个地方，而**漏改的表现是静默不检查**
—— 那是最危险的默认。

**做法**：`IntentExtractor` 类型 + 三个现成提取器 + 按工具名选。

## ④ ★★ 四个实现细节

**① 路径必须逐个检查** —— `apply_patch` 一次可能改多个文件，
**只检查第一个是漏洞**。（破坏 ① 抓到 1 条）

**② 必须有「至少检查 tool 维度」的调用** ——
若 intent 里没有路径与 argv（如任务板工具），循环一次都不跑
→ `denyTools` 永远不被检查。

**③ 提取器抛错 → deny，不是 allow** ——
提取器是我们自己的代码，抛错意味着有 bug。**不能让 bug 让策略静默失效。**

**④ 提取器自己不能抛** —— `extractPatchIntent` 对畸形参数返回空，
补丁格式错应该由工具报 `invalid` —— 那是**两个不同的失败**。

## ⑤ 实测：闸门全部正确

```text
[①] 写 .git/config   → deny（路径命中禁写规则：.git/**）        ✅
[②] 写 src/app.ts     → allow                                    ✅
[③] run_command       → deny（这个工作区不允许执行命令）          ✅
[④] read-only 下写     → deny（当前访问级别是 read-only）         ✅
[⑤] 没有工作区授权     → deny（这个 agent 没有该工作区的授权）    ✅
```

## ⑥ ★★ 一个重要的副作用（必须如实说明）

`worker-factory` 造的闸门里 `allowCommands: false`。

**所以 `run_command` 在生产路径上现在完全被拒。**

**这是安全的默认**（§5.5：命令空间无限，黑名单列不完 ——
白名单是唯一正确的默认；「没配白名单」= 「什么都不能跑」）。

**但要如实说**：**当前产品里 run_command 是不可用的，除非显式配命令白名单。**
这是设计意图，不是缺陷 —— 但它意味着「沙箱能跑 npm」这件事
在**产品路径**上还没打开。

## ⑦ 破坏验证：6 条全抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 只检查第一个路径 | 1 条 |
| ② | 不做工具级三态 | 1 条 |
| ③ | 提取器抛错时放行 | 1 条 |
| ④ | 不做路径检查（`denyWrite` 失效） | **4 条** |
| ⑤ | 不做命令检查（白名单失效） | **3 条** |
| ⑥ | 提取器只看 `Update` 不看 `Add` | 1 条 |

## ⑧ ★ 破坏 ② 的一次引号问题

原写法 `kind: 'allow' as const` 在生成脚本的单引号字符串里引号冲突 → TS1005。

**改法**：让 `toolOnly` 那次 `checkAction` **传一个不存在的工具名**
—— 类型合法、行为等价于「不检查工具维度」。

> **破坏手法要选「类型合法 + 行为错」，而不是「直接返回常量」。**

## ⑨ 验证

```text
pre-execute 测试   19/19
全量测试           1,587 tests / 1,586 pass / 0 fail
破坏验证           6/6 抓到且还原干净
六脚本             全绿
```

## ⑩ 七次「模块存在但不生效」的完整谱系

| 步 | 模块（测试数） | 缺口后果 |
|---|---|---|
| 16 | `approval` / `violation`（27） | 审批与审计完全没生效 |
| 17 | `file-fence`（22） | apply_patch 能改 `.git/config` 与 `.env` |
| 18 | `env-policy`（27） | 凭证明文泄漏 |
| 19 | `exit-classify`（25） | 成功被判成沙箱失败 |
| 20 | `sandbox-mode`（25） | 默认 read-only 与升权阶梯未生效 |
| 21 | `mode-gate` → executeTool | 闸门永不跑 |
| 28 | `requireApproval` | 工具声明形同虚设 |
| **29** | `permission-check`（46） | **五维判定全不生效** |

**累计 194 条测试曾在测「没人调用的模块」。**

## ⑪ 仍未完成

| 缺口 | 状态 |
|---|---|
| 五维判定生效 | **✅ 已完成** |
| 产品里 `run_command` 被全拒 | **设计意图，需显式配白名单** |
| `worker-factory` 惰性回收无测试 | 待补 |
| `tool-loop` 侧透传无自动化测试 | 待改进 |
| 「被拒」→126 | 架构限制 |
