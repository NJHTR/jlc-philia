# 第 127 轮 · 第二段第 19 步：exit-classify 接进 ExecResult —— **发现诊断前缀污染分类**

> §17 第 19 步。第四次「模块存在但不生效」，**并且暴露了一个更严重的设计缺陷。**

## ① 产出

| 文件 | 变化 |
|---|---|
| `local/src/sandbox-exec.ts` | 加 `class` / `basis` / `hint` 三个字段 |
| `local/src/sandbox-seam.ts` | `ConfinedCommand` 加 `mode` |
| `local/src/exit-classify.ts` | 新增 `SANDBOX_STDERR_NOTE_PREFIX` |
| `sandbox/src/main.rs` | **6 处诊断信息改前缀** |
| `local/test/sandbox-exec-class.test.ts` | **14 条测试** |
| `.loop/destroy-exec-class.cjs` | 破坏验证（4 条） |
| `docs/permission-sandbox-design.md` | **v1.14**：新增 §32 |

## ② 缺口一：`ExecResult` 没有分类

```text
[②] 写工作区外 → exitCode = 1（不是 126！）
```

Node 的 `fs.writeFileSync` 抛 EPERM → 进程退出码 1。
**沙箱没把「被拒」映射成 126** —— 上层无法区分
「命令自己失败（1）」与「被沙箱拒绝（EPERM→1）」。

**`exit-classify.ts`（25 条测试）就是为了解决这个，但没被调用。**

## ③ ★★★ 缺口二：接上之后发现更严重的设计冲突

```text
命令失败(7) → class=sandbox-failed
成功(0)     → class=sandbox-failed   ← 成功被误判！
```

**根因：**

```text
正常成功（exit=0）的 stderr：
  "jlc-sandbox: job-degraded —— 本进程在外部 Job 内..."
```

§9.1 规定 `jlc-sandbox:` 开头 → SANDBOX_UNAVAILABLE。
而 `job-degraded` 是第 14 步加的**诊断提示**（命令仍然正常跑了）。

**于是每一次成功都被判成沙箱失败。**

### 为什么这是设计缺陷

同一个通道、同一个前缀承载两种语义完全不同的话：

| 话 | 处置 |
|---|---|
| "沙箱坏了，命令没跑" | 告诉模型「重试没用」 |
| "沙箱降级了，但命令正常跑了" | 无需处置 |

**混在一起，分类就失去意义。**

## ④ 修法：两个前缀

```text
jlc-sandbox:       故障        → sandbox-failed
jlc-sandbox-note:  诊断/警告   → 不影响分类
```

**改了 6 处诊断**：`job-degraded` / `D2 已应用` / `D2 未应用` /
`清理了 N 个残留进程` / `诊断模式（剥离 SID）` / `诊断模式（跳过 D2）`

**保留 `jlc-sandbox:` 的**：所有 `return Err` 路径（真正的故障）。

**〔为什么不改成 stdout〕** stdout 是命令输出，混进诊断会污染结果。

## ⑤ 修复后实测：7/7

```text
✓ 成功(0)                    → succeeded
✓ 命令失败(7)                → command-failed
✓ 退出码 125                 → sandbox-failed
✓ 退出码 126                 → denied
✓ 不存在命令                 → sandbox-failed
✓ 应用打印 Access denied     → command-failed   ← 验收 20
✓ 应用打印行首 jlc-sandbox:  → sandbox-failed
```

## ⑥ 破坏验证 4/4

| # | 破坏 | 抓到 |
|---|---|---|
| ① | 不调用 `classify` | **10 条** |
| ② | 故障前缀与 note 混淆 | **6 条** |
| ④ | `hint` 恒为空 | 3 条 |
| ⑤ | `hint` 不带模式名 | 1 条 |

## ⑦ ★ 破坏 ② 打了三次 —— 又是「多层保护」

| 版本 | 问题 |
|---|---|
| 1 | 破坏 `sandbox-exec.ts`，但判断在 **`exit-classify.ts`** → 锚点不匹配 |
| 2 | 只改第二道，**note 行已被第一道 `continue` 跳过** → 抓不到 |
| 3 | **同时去掉 `continue` + 放宽前缀** → 抓到 6 条 |

**顺带给破坏脚本加了两个能力：**
- `src` 字段（跨文件破坏）
- `edits[]`（一次打穿多层保护）

## ⑧ ★ 一条删掉的破坏

| 破坏 | 为什么不可观测 |
|---|---|
| 不传 `timedOut`/`aborted` 给 `classify` | `classify` **根本没读这两个字段** → 传不传一样 |

## ⑨ ★ 一条既有断言随行为修正

`verify-sandbox2` 的验收 41 原来断言「诊断带 `jlc-sandbox:` 前缀」——
**那正是本步修的 bug 的一半**。

改成断言 `jlc-sandbox-note:`，并**加了一条反向前提**：

```text
★★ 诊断信息不用故障前缀（否则成功会被误判为 sandbox-failed）
```

> **修正断言时顺手加反向前提，能让同类 bug 不再复发。**

## ⑩ 验证

```text
sandbox-exec-class   14/14
全量测试             1,478 tests / 1,477 pass / 0 fail
破坏验证             4/4 抓到且还原干净
六脚本               全绿（verify-sandbox2 现 39 条）
```

## ⑪ 四次「模块存在但不生效」的完整谱系

| 步 | 模块（测试数） | 缺口后果 |
|---|---|---|
| 16 | `approval` / `violation`（27） | 审批与审计完全没生效 |
| 17 | `file-fence`（22） | apply_patch 能改 `.git/config` 与 `.env` |
| 18 | `env-policy`（27） | 凭证明文泄漏 |
| **19** | `exit-classify`（25） | **成功被判成沙箱失败** |

**四次都是「写了模块 + 测试全绿，但没接进真实路径」。**

> **这是本项目最危险的一类问题。**
> 而且第 19 次接上之后，**又暴露了一个在模块内部测不出来的设计冲突** ——
> 只有真接上才看得见。

## ⑫ 进度与下一步

```text
§17 已完成：1–19
外加：脚本解析修复（§27）
剩余：20–30
```

**下一步 §17 第 20 步：`sandbox-mode` / 升权接进工具层的 `preExecute` 闸门。**

第五次同样的模式 —— `sandbox-mode.ts`（第 7+8 步，25 条测试）已写好，
但没人调用 `resolveMode` / `checkEscalation`。
