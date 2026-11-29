# 第 128 轮 · 第二段第 20 步：sandbox-mode 接进真实路径（第五次「模块存在但不生效」）

> §17 第 20 步。新增 `mode-gate.ts` 把 `sandbox-mode.ts` 的三样串成一道闸门。

## ① 产出

| 文件 | 内容 |
|---|---|
| `local/src/mode-gate.ts` | **约 230 行**，零依赖 |
| `local/test/mode-gate.test.ts` | **14 条测试** |
| `.loop/destroy-mode-gate.cjs` | 破坏验证（5 条） |
| `docs/permission-sandbox-design.md` | **v1.15**：新增 §33 |

## ② ★★ 实测确认的缺口

```text
扫描 local/src 全部 .ts：
  sandbox-mode.ts 的调用者数 = 0
```

**`resolveMode` / `checkEscalation` / `EscalationLedger` 三样都没人用。**

| 能力 | 实际状态 |
|---|---|
| 不指定模式 → read-only（验收 19） | **未生效** |
| 升权阶梯校验 | **未生效** |
| 一条命令只能升权一次 | **未生效** |

**25 条测试全绿 —— 但它们只测模块自身。**

## ③ 新闸门的形状

```ts
gateMode({ current, requested?, justification?, argv? }, { ledger? })
  → { kind: 'use'; mode; escalated } | { kind: 'deny'; code; reason }
```

**五种拒绝码**：`invalid-mode` / `narrower` / `not-in-ladder` /
`missing-justification` / `already-escalated`

## ④ ★★ 与审批的分工

```text
模式闸门：这条命令**能不能用这个模式**？（快、纯逻辑）
审批：    这个模式**要不要人批**、批不批
```

**串联，不是替代。** 顺序反过来会让「非法的升权请求」也去打扰人。

## ⑤ ★★★ 两个顺序细节

**① 同模式必须在一次限制之前**

```ts
if (requested === input.current) → 直接用，不消耗额度
// 下面才查 ledger
```

**若反过来**：重复用当前模式会被误拒 —— 而那不是升权。

**测试跑 5 次，断言 `ledger.size === 0`。**

**② 被拒的升权不消耗额度**

否则「补上理由再试一次」就会失败。

## ⑥ 破坏验证 5/5

| # | 破坏 | 抓到 |
|---|---|---|
| ② | 升权不需要 justification | **2 条** |
| ① ③ ⑤ ⑥ | | 各 1 条 |

## ⑦ ★ 三条踩坑

| 问题 | 原因 | 修法 |
|---|---|---|
| ② 没抓到 | 我只加了 `const forced` 但**没传进去** —— 「加了个变量」不是破坏 | 真的替换 justification |
| ③ 编译失败 | `if (false && ...)` 让 TS 收窄 `opts.ledger` | `&& Date.now() < 0` |
| ④ 不可观测 | 同模式本来 `escalated: false`，挪顺序没差别 | **删掉** |

## ⑧ 五次「模块存在但不生效」的完整谱系

| 步 | 模块（测试数） | 缺口后果 |
|---|---|---|
| 16 | `approval` / `violation`（27） | 审批与审计完全没生效 |
| 17 | `file-fence`（22） | apply_patch 能改 `.git/config` 与 `.env` |
| 18 | `env-policy`（27） | 凭证明文泄漏 |
| 19 | `exit-classify`（25） | 成功被判成沙箱失败 |
| **20** | `sandbox-mode`（25） | **默认 read-only 与升权阶梯都未生效** |

> **累计 126 条测试在测「没人调用的模块」。**
> 这不是测试写错了 —— 是**缺少「接进真实路径」这一步**。

**已固化的规则**：每写完一个安全模块，下一步必须问
「**它被谁调用？如果答案是"没人"，那就是没做完**」。

## ⑨ 验证

```text
mode-gate   14/14
全量测试    1,492 tests / 1,491 pass / 0 fail
破坏验证    5/5 抓到且还原干净
六脚本      全绿
```

## ⑩ 进度与下一步

```text
§17 已完成：1–20
外加：脚本解析修复（§27）
剩余：21–30
```

**下一步 第 21 步：把 `mode-gate` 与 `approval` 串进 `executeTool` 的真实闸门。**

现在 `executeTool` 有 `preExecute` 回调，但**它不知道模式** ——
调用方得自己拼。这一步要让 `executeTool` 自己完成
「模式闸门 → 审批」这条链，而不是把责任推给调用方。
