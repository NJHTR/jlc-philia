# 第 115 轮 · 第二段第 7+8 步：模式解析 + 升权阶梯

> §17 第 7 步（三模式 + 默认 read-only，验收 19）
> §17 第 8 步（升权阶梯 + justification + 一次限制）
> **这两步合并做** —— 它们是同一机制的两端。

## ① 为什么合并

```text
"默认是 read-only"（§6.1）与"可以升权"（§10）是同一个机制的两端：
  · 不指定模式 → 用默认（read-only）
  · 指定更宽的模式 → 走升权阶梯 + 审批
```

**分开实现会重复"目标是否更宽"这个判断** —— 那是漂移的源头。

## ② 产出

| 文件 | 内容 |
|---|---|
| `local/src/sandbox-mode.ts` | **215 行**，零依赖 |
| `local/test/sandbox-mode.test.ts` | **25 条测试** |
| `.loop/destroy-mode.cjs` | 破坏验证（9 条） |

## ③ ★★ 验收 19 是怎么被端到端钉住的

设计原文：

> 不带 `sandbox_permissions` 的写命令 → 被拒

**一条测试串起三个模块**：

```ts
const mode = resolveMode(undefined);        // → 'read-only'
const policy = { mode, workspaceRoot: '/work/proj' };
assert.deepEqual(writableRoots(policy), []);          // → 无任何可写根
const r = fence.check({ op: 'write', ... }, policy);  // → deny('read-only-mode')
```

**如果任何一环把"默认"当成"可写"，这条就挂。**
破坏 ①（默认改 workspace-write）抓到 **3 条**。

## ④ ★★ 升权阶梯是封闭表，且自动校验

```ts
const ESCALATION_LADDER = {
  'read-only': ['workspace-write', 'danger-full-access'],
  'workspace-write': ['danger-full-access'],
  'danger-full-access': [],
};
```

**为什么要自动校验**：阶梯是手写常量，容易写成
"workspace-write 可以升到 read-only"（那是更窄）。

**测试 `阶梯是封闭的：每条出边都指向更宽的模式`** 用 `modeWidth` 自动验证，
不靠人眼。破坏 ③（加了更窄的出边）抓到 2 条。

## ⑤ ★★ 升权校验的五条规则（顺序即优先级）

| # | 条件 | 结果 | 为什么 |
|---|---|---|---|
| ① | 目标 == 当前 | `same-mode`（**无需审批**） | 不需要更多权限，就没有可批准的事 |
| ② | 目标更窄 | `narrower` | 更窄应直接用更窄模式，不是"升权" |
| ③ | 目标不在阶梯 | `not-in-ladder` | 封闭表 |
| ④ | 缺 justification | `missing-justification` | 审批人没有理由无法判断 |
| ⑤ | 否则 | `needs-approval` | —— |

**破坏 ④（same-mode 失效）、⑤（narrower 失效）、⑥（不校验理由）各抓到 1–2 条。**

## ⑥ ★ 一次限制的两个细节

### 细节 1：`argv` 键用 NUL 分隔

```ts
return argv.join('\u0000');
```

**如果用空格**：`['a b', 'c']` 与 `['a', 'b c']` 都拼成 `'a b c'` → **撞键**。

那意味着给一条命令升权后，另一条拼接相同的命令也被视为"已升权"。

**破坏 ⑧（改成空格分隔）抓到 1 条。**

### 细节 2：失败时不登记

已升过的命令不该再消耗一次额度 ——
否则"重试第二次"会消耗掉"另一条命令"的机会。

**测试 `失败时不登记（不消耗额度）` 钉住这条。**

## ⑦ ★ 非法模式名必须抛错，不能静默回落

```ts
resolveMode('workspace_write')  →  throw
```

**为什么**：用户把 `workspace-write` 拼成 `workspace_write`，
若静默变成 `read-only`，用户以为"我配了可写"但实际不可写 ——
**那是最难排查的一类问题**。

**破坏 ② 抓到 1 条。**

## ⑧ ★ 一个语义陷阱（写进了测试）

```ts
writableRoots({ mode: 'read-only' })        → []
writableRoots({ mode: 'danger-full-access' }) → []
```

**两者都返回空数组，但含义相反**：

- `read-only` 的空 = **什么都不能写**
- `danger-full-access` 的空 = **不检查**

**所以调用方必须同时看 `mode`，不能只看 `roots.length`。**
这条测试专门记录这个陷阱。

## ⑨ ★ 破坏验证：9 条全部抓到

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 默认改 workspace-write | 3 条 |
| ② | 非法模式静默回落 | 1 条 |
| ③ | 阶梯含更窄出边 | 2 条 |
| ④ | same-mode 失效 | 1 条 |
| ⑤ | narrower 失效 | 2 条 |
| ⑥ | 空白理由被当成合法 | 1 条 |
| ⑦ | 一次限制失效 | 1 条 |
| ⑧ | argv 用空格分隔 | 1 条 |
| ⑨ | modeWidth 顺序反转 | **7 条** |

## ⑩ ★ 又一次"破坏后编译失败"（第 99/112 轮的同一个坑）

破坏 ⑥ 第一次写的是 `if (false)` ——
**TS 据此把 `justification` 收窄成 `string | undefined`**，
后面 `to: justification` 报 TS2322 → 破坏后编译失败 → 测不到运行时。

**改法**：不删分支，只去掉 `trim` 校验（保留 `undefined` 检查）。
类型不变，但 `'   '` 会被当成合法理由 → 测试照常挂。

> **规律：`if (false)` 这个破坏手法会改变类型推断。**
> 用它之前先想"会不会让某个变量收窄成 never / undefined"。

## ⑪ 验证

```text
sandbox-mode 测试   25/25
全量               1,355 tests / 1,354 pass / 0 fail
六脚本             503 条断言全绿
破坏验证           9/9 抓到且还原干净
```

## ⑫ 下一步

§17 第 9 步：**审批四态 + fail-closed + 路由**（§10.3 / §10.4），验收 9。

关键三条：
- `timeout` / `unavailable` 都按 deny（fail-closed）
- auto-review **不得**批准高风险（"AI 批准 AI" 的回路）
- 审批落盘（事后能回答"谁批准了这条命令"）
