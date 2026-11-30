# 第 148 轮 · 第 51 步：doctor 端到端装配 —— 两个 bug 被测试抓到

> 设计文档 §62。`local/src/sandbox-doctor-run.ts`（约 220 行）+ 16 条测试。

## ★★★ 「双保险」的语义

| 依据 | 强度 | 失效场景 |
|---|---|---|
| **marker** | 强 | marker 丢了就没了 |
| **专有前缀** `JlcSandbox` | 弱 | 同名账号误判 |

> 只靠 marker → marker 丢了就检不出孤儿（**而那正是孤儿场景**）
> 只靠前缀 → 误判同名账号
> **→ 两者都要。**

## ★★★ bug ①：marker 并入 observed → **missing 永远检不出来**

```ts
// 错的
observed.accounts = unique([...prefixMatched.accounts, ...declared.accounts])
```

marker 说 `JlcSandboxGone`、实际没有 → 被并进 observed → 两边都有 → 匹配 → **不报 missing**。

> **这等于把缺失检测整个废掉。**

修正：`observed` 必须是「**实际存在的**」—— marker 声明的名字**只有实际存在时**才并入。

## ★★★ bug ②：incomplete-observation **自己**把 severity 拉高

```ts
// 错的
return r.severity !== "ok";
```

「采集不完整」本身是 warn，把 severity 拉高 → 恰好满足「发现了真问题」→ 返回 `true`。

> **而那时恰恰是结论最不可信的情况。**

修正：`f.kind !== "incomplete-observation" && f.severity !== "ok"`

## ★★ 「没问题」与「看不出来」必须分开

若 WFP 查不到而不报 → 用户以为「一切正常」，而网络规则根本没查。

## 破坏验证 7/7

⑤（不做前缀筛选，把 Codex 的给 doctor）**抓到 4 条** —— 正是 Codex 陷阱的防护线。

## ★★ 值得记的观察

**这两个 bug 都是「写测试时」发现的，不是破坏验证发现的。**

> **破坏验证证明「测试能抓到回归」；但 bug 本身往往在写测试时就被抓到了。**

## 验证

```text
sandbox-doctor-run   16/16
全量测试             1,831 / 1,830 / 0
破坏验证             7/7
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
