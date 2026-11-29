# 第 129 轮 · 第二段第 21 步：executeTool 自己完成「模式闸门 → 审批」

> §17 第 21 步。**本轮发现一个真安全问题：`needsEscalation` 未推导导致危险模式判成 low。**

## ① 产出

| 文件 | 变化 |
|---|---|
| `local/src/tools.ts` | 753 → 900+ 行（模式闸门接线） |
| `local/test/tools-mode-gate.test.ts` | **10 条测试** |
| `.loop/destroy-tools-mg.cjs` | 破坏验证（6 条） |
| `docs/permission-sandbox-design.md` | **v1.16**：新增 §34 |

## ② 为什么要在 executeTool 里闭合这条链

```text
· 调用方忘了调 gateMode  → 升权阶梯失效
· 调用方顺序搞反        → 非法升权请求去打扰人
```

**`executeTool` 是工具调用的唯一入口** —— 链该在那里闭合。

## ③ 三个「为什么在前面」

| 比较 | 理由 |
|---|---|
| 模式闸门 **先于审批** | 非法的升权请求（拼写错、越梯、重复升权）**不该打扰人** |
| 模式闸门 **先于 preExecute** | preExecute 可能很贵（读文件、查库），不合法就该在花代价之前拒掉 |
| 同模式 **先于一次限制** | 否则重复用当前模式会被误拒 |

## ④ ★★ 实测发现一个真安全问题

测试 `升到 danger-full-access 时审批看到的是 high risk` **挂了**：

```text
期望 'high'，实际 'low'
```

**根因：**

```ts
...(options.risk?.needsEscalation !== undefined
  ? { needsEscalation: options.risk.needsEscalation }
  : {}),
```

**调用方不给时是 `undefined`** → `assessRisk` 判不出「升权」→ `risk = low`。

**后果：`danger-full-access` 若被判成 low，可能走 auto-review
—— 那就是「AI 批准 AI 拿到全盘权限」。**

### 修法：用权威值推导

```ts
currentModeAtGate !== effectiveMode  →  needsEscalation: true
```

`effectiveMode` 是闸门算出的实际生效模式；`currentMode` 是基准。
**两者不等 = 真的升权了。**

**调用方传的值不可靠**（可能没算、可能算错），而这两个值是闸门自己的输出。

## ⑤ ★ `targetMode` 也用 `effectiveMode`

有权威值时优先用权威值 —— 与 `needsEscalation` 处理一致。

## ⑥ ★ 升权提示拼在**前面**

```ts
const content = escalationNote === '' ? body : `${escalationNote}\n${body}`;
```

**因为**：模型先读到的内容权重更高；放末尾容易被截断吃掉。

## ⑦ 破坏验证 6/6

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 不做模式闸门 | **7 条** |
| ② | 拒绝文案被吞 | 3 条 |
| ③④⑤⑥ | | 各 1 条 |

**⑤ 抓到的正是 §④ 那个真安全问题** —— 说明这条测试有保护价值。

## ⑧ ★ 破坏 ② 的一次编译失败

想把「deny 分支不阻止后续」写成 `if (deny && Date.now() < 0)` ——
**TS 认为分支不可达**，后面的 `modeResult.mode` 被收窄 → TS2339。

改成「拒绝文案被吞」（`return fail('forbidden', '')`）→ 抓到 3 条。

> **「让分支不可达」这个破坏手法在 TS 下经常编译失败。**
> 改成「分支内的结果变错」通常更安全。

## ⑨ ★ 一条诚实标注的边界

```ts
test('★★ 不给 currentMode 且请求了非法模式 → 仍然放行（闸门被跳过）')
```

**不给 `currentMode` 就没法判「合不合法」** —— 那是调用方的责任。
**这条测试记录这个边界，而不是假装它是安全的。**

## ⑩ 验证

```text
tools-mode-gate   10/10
全量测试          1,502 tests / 1,501 pass / 0 fail
破坏验证          6/6 抓到且还原干净
六脚本            全绿
```

## ⑪ 进度与下一步

```text
§17 已完成：1–21
外加：脚本解析修复（§27）
剩余：22–30
```

**下一步 第 22 步：把 `session-temp` 接进沙箱调用路径。**

第六次同样的模式 —— `session-temp.ts`（第 15 步，24 条测试）已写好，
但没人调用它创建临时目录，`ConfinedCommand` 也没有传 `temp_dir` 给沙箱。
