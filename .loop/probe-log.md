# 可行性实验记录（第一段：消除 §18 不确定项）

> 目标：用**真实实验**回答设计文档 §18 的 13 项不确定。
> 每项结论只允许 PASS / FAIL / INCONCLUSIVE，不允许推测。

## 汇总

| 编号 | 不确定项 | 结论 | 证据强度 |
|---|---|---|---|
| U1 | `confine()` 在 Windows「exe 包住命令」形态下成立 | **PASS** | 强（结构验证） |
| U2 | 硬链接逃逸（E1）可利用 | **PASS（设计需改）** | 强（真实攻击链对照实验） |
| U3 | Job Object 建在哪一层 | **FAIL（原设计）→ 改设计** | 强（嵌套 Job 实测） |
| U4 | `KILL_ON_JOB_CLOSE` 杀整棵进程树 | **FAIL** | 强（三组对照） |
| U6-P1 | 冷启动 < 300 ms | **PASS** | 中（单次 + 中位数） |
| U6-P2 | 热路径 < 100 ms | **PASS** | 强（11 次中位数） |
| U6-P3 | ACL 缓存命中 < 5 ms | **INCONCLUSIVE** | 无缓存可测 |
| U6-P4 | 1 MB 输出额外开销 < 20 ms | **PASS** | 中（负值与噪声） |
| U5 | 常驻授权能省重复物化 | 待测 | — |
| U7 | WFP 是否需管理员 | 待测 | — |
| U8 | capability SID 是否必需 | 待测 | — |
| U9 | 私有桌面是否必需 | 待测 | — |
| U10–U13 | 见设计 §18 其余项 | 待测 | — |

---

## U1：`confine()` 形态 —— PASS

**要验证什么**：DSH 的 seam 是 `confine(argv) → argv`，**只返回新 argv，不执行**。
我们的后端是"exe 包住命令"，返回值应是：

```text
[jlc-sandbox.exe, '--policy', <policy.json>, '--', ...原 argv]
```

**实验**：构造 argv，检查结构完整性，**不 spawn**。

**结果**：

```text
confine 返回值 = [jlc-sandbox.exe, --policy, <path>, --, ...]
原 argv 完整保留在 -- 之后 = true
未 spawn 前没有任何进程被创建（argv 是纯字符串数组）
```

**结论**：seam 形状**成立**。后端只包装，执行交给上层 `spawn`。

**影响设计**：§6.2 的 `ConfinedCommand` 契约不用改。

---

## U2：硬链接逃逸 —— **PASS，但结论与设计相反**

### 第一轮（P1）看到的现象

```text
无沙箱：link OK → read OK → write OK → 受害者 = PWNED（逃逸成功）
沙箱内：受害者仍是 ORIGINAL（没逃逸）
```

但**没定位到哪一步被拒** —— 这决定了安全含义完全不同。

### 第二轮（P1b）定位失败点

```text
沙箱内：
  link            FAIL EPERM        ← 创建硬链接就被拒
  read-via-link   FAIL ENOENT       （因为 link 没建成）
  write-via-link  OK                ← 这是"创建新文件"，不是"通过链接写"
```

### 第三轮（P1c）区分机制

让受害者**也在工作区内**，看跨边界是否是关键：

```text
无沙箱（对照）：
  ① 区内→区内  LINK OK
  ② 区内→区外  LINK OK
  ③ 区外→区内  LINK OK

沙箱内：
  ① 区内→区内  LINK OK      ← 硬链接能力本身**没被禁**
  ② 区内→区外  LINK FAIL EPERM  ← 跨边界被拒
  ③ 区外→区内  LINK FAIL EPERM  ← 目标目录不可写
```

### ★ 结论

**机制**：`WRITE_RESTRICTED` 的 pass-2 检查要求**硬链接的源文件**也在可写集合内。
受害者在外 → 被拒。

**所以**：

| 设计原文 | 实测 |
|---|---|
| E1「硬链接逃逸挡不住」（照抄 DSH） | **现有实现挡住了**，且是在 link 创建这一步 |

**为什么和 DSH 的结论不同**（诚实分析）：DSH 说的是"**部分强制**"，
且他们的 `WRITE_RESTRICTED` 令牌列表与我们的略有差异。
**不能直接照抄别人的结论** —— 这正是必须自己实测的理由。

**设计要改**：

1. E1 从「挡不住」改为「**在 `unelevated`（WRITE_RESTRICTED）下被拒**，
   `elevated`（专用账号）下**未测**」
2. 增加一条验收：**跨边界硬链接必须被拒**
3. §7.8 的硬链接行要改成实测结论

---

## U3 + U4：Job Object —— **FAIL，设计必须改**

### 这是本轮最重要的发现

**第一轮（probe_job v1）**：

```text
[1] CreateJobObjectW ok
[2] SetInformationJobObject(KILL_ON_JOB_CLOSE) ok
[3] CreateProcessW ok（suspended）
[4] AssignProcessToJobObject ok
[5] CloseHandle(job)
[6] CHILD_STILL_ALIVE        ← 关句柄后子进程还活着
→ U4 FAIL
```

**第二轮（probe_job v2）分项验证**：

```text
[0] 当前进程是否在某个 Job 里 = true          ← ★ 根因
[1] Assign 生效（IsProcessInJob = true）
[2] TerminateJobObject 返回成功，但进程仍活着  ← ★ 更严重
[3] KILL_ON_JOB_CLOSE 关句柄后进程仍活着
```

**第三轮（P2c）确认环境**：

```text
[A] 直接 spawn 探针 → 探针自身在 Job 内 = true
[B] 经 cmd start 启动 → 仍在 Job 内 = true
[C] 父进程链：
    powershell.exe → node.exe → powershell.exe
    → DeepSeek Harness.exe → DeepSeek Harness.exe   ← 宿主
```

### ★ 根因

**宿主（`DeepSeek Harness.exe`）已经把整个进程树放进了一个 Job。**
Windows 嵌套 Job 的规则：**内层 Job 不拥有生命周期，外层才是所有者**。

因此：

| 设计假设 | 实测 |
|---|---|
| `KILL_ON_JOB_CLOSE` 会在关句柄时杀掉整棵进程树 | **在嵌套 Job 下无效** |
| `TerminateJobObject` 能杀掉成员 | **在嵌套 Job 下无效**（返回成功但杀不掉） |

### ★ 影响与改法

**§8.1 的原保证"Job Object 防后台进程逃逸"在常见宿主下不成立。**

**要改成三层策略**：

```text
① 首选：Job Object（当且仅当我们的进程不在外部 Job 内时）
   —— 启动时用 IsProcessInJob(self, null) 探测
② 兜底：显式记录子进程 PID 树，命令结束后遍历 taskkill /T /F
   —— 不依赖 Job，但需要我们自己维护 PID 关系
③ 声明限制：即使①②都做，**仍不能保证**杀掉所有逃逸进程
   （例如进程主动 breakaway，或宿主 Job 覆盖）
```

**并且必须写进文档**：这是**已知限制**，不是"已解决"。

**新增验收**：

| # | 标准 |
|---|---|
| 39 | 若宿主在 Job 内，启动时能**探测到并降级**（不假装有 Job 保护） |
| 40 | 命令结束后，PID 树里的进程都不存在（用 PID 记录兜底） |

---

## U6：性能 —— 三个 PASS 一个 INCONCLUSIVE

| 项 | 实测 | 门槛 | 结论 |
|---|---|---|---|
| P1 冷启动 | **46.2 ms** | < 300 | PASS |
| P2 热路径（11 次中位数） | **46.4 ms**（min 38.5 / max 52.0） | < 100 | PASS |
| P4 1 MB 输出额外开销 | **−2.9 ms** | < 20 | PASS（**负值 = 噪声**） |
| P3 ACL 缓存命中 | —— | < 5 | **INCONCLUSIVE** |

**〔P4 的负值怎么解释〕** 大输出中位数 43.5 ms < 热路径 46.4 ms。
说明"额外开销"小于测量噪声。**结论是"没有显著额外开销"**，
不是"大输出更快"。**这个负值必须在文档里如实写，不能包装成"优化"**。

**〔P3 为什么 INCONCLUSIVE〕** 现有 545 行实现**每次调用都重新授 ACL**，
不存在"缓存命中"这个状态。**不能用热路径耗时冒充缓存命中** —— 那是两件事。

**影响设计**：§13.2 的"常驻 ACL 授权省 100–300 ms"是**估算，未验证**。
需要实现缓存后重测。

---

## 待测（下一轮）

| 编号 | 项目 | 怎么测 |
|---|---|---|
| U5 | 常驻授权（marker + mtime）能否省重复物化 | 实现缓存后对比冷/热 |
| U7 | WFP 是否需管理员 | 尝试 `FwpmEngineOpen0` + 装过滤器 |
| U8 | capability SID 是否必需 | 对比单 SID 与多 SID 的多工作区授权 |
| U9 | 私有桌面是否必需 | 不设 `winsta0\default` 看是否失败 |
| U10 | `0xC0000142` 精确触发条件 | 去掉保活组逐项测 |
| U11 | ACL 命名管道/设备对象 | 未开始 |
| U12 | 只读模式下的必需 sink | 测 `\\.\nul` |
| U13 | 诊断脚本能否在非受限下修复 | 需要实现诊断后再测 |

---

## 方法论上的两条教训

### ① 宿主环境会污染实验结论

Job Object 的三轮实验里，前两轮都"看起来是 API 用法错误"，
实际是**宿主已经放了 Job**。**任何关于进程树的实验，都要先打印
`IsProcessInJob(self, null)`。**

### ② PowerShell 不可用时要立刻换方案

本机没有 `pwsh`（只有 5.1），且 PowerShell 的 here-string + 引号
在此会话里失败 ≥6 次。**涉及 Win32 语义验证一律用 Rust 探针**，
有类型检查、错误信息精确。
