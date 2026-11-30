# 第 151 轮 · 调用方审计 —— 72 个导出，0 孤儿

> 设计文档 §65。`.loop/verify-callers.cjs`（第 10 个核验脚本）。

## 审计的是什么

**本会话累积发现 7+ 次「模块写了但没人调用」** —— 测试全过，功能却没生效。

> **最难发现的一类缺陷：代码存在 ✅、单测通过 ✅、但生产路径根本不调用 ❌**

## ★★★ 结果

```text
file-fence        2 ✅    permission-check  10 ✅
pre-execute       6 ✅    network-policy     7 ✅
quota             6 ✅    sandbox-diagnose   6 ✅
sandbox-doctor    6 ✅    sandbox-recon      8 ✅
doctor-run        3 ✅    env-policy         8 ✅
violation        10 ✅

导出总数 72 · 零调用方 0
```

## ★ 方法的局限（诚实说明）

| 局限 | 说明 |
|---|---|
| 只看「有没有引用」 | 引用了 ≠ 正确调用 |
| **测试也算调用方** | 只有测试用的仍是孤儿 |
| 正则近似 | 字符串里同名标识符会误判 |

> **证明的是「没有完全无人引用的导出」，不是「每个都在正确位置生效」。**

## ★★ 顺带复查：网络策略的诚实性

```ts
export const WINDOWS_WFP_UNELEVATED: NetworkEnforcement = "no";
```

**→ 如实报 `"no"`，而不是假装 `"yes"`。**

还做了两件事：`unenforcedNetworkHint()` 写进 **content**（模型必须知道）、`withProxyBlackhole()` 代理黑洞（**礼貌性**缓解，**不等于**隔离）。

## ★ 接线确认

```text
sandbox-exec.ts   → checkNetwork / unenforcedNetworkHint
worker-factory.ts → withProxyBlackhole / checkNetwork
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
