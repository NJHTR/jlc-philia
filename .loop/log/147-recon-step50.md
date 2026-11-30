# 第 147 轮 · 第 50 步：侦察采集 —— 发现 Codex 的沙箱账号（归属陷阱）

> 设计文档 §61。`sandbox/src/recon.rs` + `--recon` + `local/src/sandbox-recon.ts`。

## ★★★ 实测：`NetUserEnum` / `NetLocalGroupEnum` 未提权**能读**

```text
[2] NetUserEnum       → 7 个用户    ✅
[3] NetLocalGroupEnum → 16 个组     ✅
[4] FwpmFilterEnum0   → 0x8032xxxx  ⚠️
```

**「能写」与「能读」是两种事** —— 第 42 轮证明 WFP 装不了（`ACCESS_DENIED`），本轮枚举错误码在 **WFP 错误域**，**不是没权限**。

## ★★★ WFP 枚举标 INCONCLUSIVE（我一开始猜错了）

第一次 `0x8032001C` → 我按「猜的表」解码成 `FWP_E_INVALID_PARAMETER` 并改了参数。第二次 `0x80320010` —— **码变了，但我不确定含义**。

> **`0x8032xxxx` 确定是 WFP 错误域。具体是参数错还是引擎状态 —— 光看码推不出。→ INCONCLUSIVE。**

## ★★★ 归属陷阱：机器上有 **Codex 的沙箱账号**

```json
{"kind":"accounts","data":["Administrator","CodexSandboxOffline","CodexSandboxOnline",...]}
{"kind":"groups","data":[...,"CodexSandboxUsers",...]}
```

**如果不注意**：doctor 用「名字含 `Sandbox`」判断归属 → 把 Codex 的报成孤儿 → **用户照着删 → 删掉了 Codex 的东西**。

> **那比不检测更糟。误报别人的账号 = 引导用户破坏别人的安装。**

解法：专有前缀 `JlcSandbox`（**不是** `includes("Sandbox")`）。

## ★★ 「查不到」与「没有」必须分开

```ts
enum WfpRecon { Ok(Vec<String>), Unavailable(String) }
```

若把「查不到」表示成空数组 → doctor 报「没有规则孤儿」—— **假的否定结论**。

## ★★ 破坏 ④ 起初没抓到 —— 测试覆盖缺口

测试断言了 `limitations` 里有「账号采集失败」，但那条来自 `accounts === null`，与 `problems` 是**两条独立路径**。

> **测试断言了「某条信息出现」，不等于断言了「它是从哪来的」。**

## 验证

```text
sandbox-recon   19/19
全量测试        1,815 / 1,814 / 0
破坏验证        7/7
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
