# 第 140 轮 · 第 43 步：JOB_MEMORY 与 CPU 时间限额实测有效（两项 unknown → enforced）

> 设计文档 §54。探针 `sandbox/src/bin/probe_job_quota.rs` 扩展。

## 产出

- `quota.ts` 两项 `unknown` → `enforced`
- `quota.test.ts` +2 条测试
- 又修一条漏网 flaky（`fsx-race.test.ts`）

## 实测

```text
[5] JOB_MEMORY = 64 MB，2 个进程各分配 ~100 MB
    → 两个进程退出码 0xFFFF0000
    → Job 峰值卡在 64.5 MB（正好是限额）      ★ 生效

[6] PerJobUserTimeLimit = 2 秒，忙循环 60 秒
    → 实际 2.6 秒就结束                        ★ 生效
```

**为什么必须起 2 个进程**：`JOB_MEMORY` 是整树限额，单进程测不出来（那是 `PROCESS_MEMORY`）。

**诚实说明**：2.6s vs 2s 限额，多出的 0.6s 是进程启动与 PowerShell 初始化；限额是「用户 CPU 时间」，不含启动开销。

## ★★ 为什么敢把 unknown 改成 enforced

第 32 步的顾虑是对的：「只实测了 PROCESS_MEMORY，没单独测 JOB_MEMORY，同族不等于同一个，不编」。

> **「不编」不是永远不写，而是「没有证据就不写」。有了证据就能写。**

## ★★★ 又一条 flaky（第 150 轮的漏网）

```text
not ok 394 - 200 并发写同一路径：全部成功、无残留
```

那是**原始** flaky 测试（`fsx-race.test.ts`）。第 150 轮我只改了新写的 `fsx-race-retry.test.ts`，漏了这条旧的。

> **教训：修一条 flaky 时要搜遍所有同类断言 —— 同一错误模式往往出现在不止一处。**

## 验证

```text
quota 测试          28/28（+2）
全量测试            1,726 / 1,725 / 0
稳定性              连续 4 次全量全部通过
```

---

> 本文件由第 154 轮的补齐脚本生成 —— 这些轮次的原始记录写在了
> `docs/permission-sandbox-design.md` 的 §54–§67，这里提炼为逐轮日志。
