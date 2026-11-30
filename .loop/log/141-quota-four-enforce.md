# 第 141 轮 · 第 44 步：四项配额全部装进沙箱（配置 → 强制链路完整）

> 设计文档 §55。

## 产出

- `sandbox/src/main.rs` 的 `apply_quota` 装四项
- `Policy` 加 `max_job_memory_bytes` / `max_cpu_time_ms`
- `sandbox-provider.ts` 的 `toRustPolicy` 映射四项
- 8 条端到端测试 + 破坏验证 5 条

## 实测

```text
[①] policy.json 四项全部落盘                    ✅
[②] JOB_MEMORY=64MB + 分配 100MB → 失败         ✅
[③] CPU 限额 2s + 60s 忙循环 → 5.7s 被中断      ✅
[④] 对照不限额 → 跑完                           ✅
```

## ★ CPU 单位换算的坑

```rust
// policy.json 给毫秒；Win32 用 100ns 单位
info.BasicLimitInformation.PerJobUserTimeLimit = (ms as i64) * 10_000;
```

忘了乘 → `2000` 就是 0.2 毫秒 → 进程连 node 初始化都来不及就被杀。

**实测（故意破坏后）**：耗时 0.00 秒，`status = null`。

## ★★★ 破坏 ③ 三次才抓到 —— 断言逐层暴露

| 断言版本 | 结果 |
|---|---|
| 只 `elapsed < 30` | **抓不到**（5.7s ✓ / 0.0s ✓ 都满足） |
| 加 `elapsed >= 1.8` | **仍抓不到** |
| 加 `status !== null` | **抓到了** |

> **断言要指向原因，不只是发现问题。**

## ★★ 两条过时的断言（同类问题第二次）

| 测试 | 原断言 | 现在 |
|---|---|---|
| `混合时只写有效的那些` | `cpu` 字段**不该**出现 | **应该**映射 |
| `未实现的配额不写进 policy` | JOB_MEMORY / CPU **不该**写 | **四项全映射** |

> **「不改」与「改」都可能是对的 —— 关键是有没有新的证据。**

## 验证

```text
quota-four-e2e   8/8
全量测试         1,734 / 1,733 / 0（连续 3 次）
破坏验证         5/5
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
