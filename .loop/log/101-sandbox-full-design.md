# 第 101 轮 · 沙箱章节按完整规模重写（545 行 → 目标 5,700 行）

> 用户：「我觉得确实是大工程呀 545行远远不够吧 我们是宇宙级的大项目
> 你看看 codex dsh claudecode easyCode 他们是怎么设计的」

## ① ★ 实测规模：545 行是 4.6%

| 实现 | Windows 沙箱 | Linux 沙箱 | 抽象层 |
|---|---|---|---|
| **codex** | **11,937 行 / 35 文件** | 7,046 行 / 13 文件 | 6,898 行 / 16 文件 |
| **easyCode** | **21,677 行 / 73 文件** | 8,534 行 / 20 文件 | — |
| **jl** | **545 行 / 1 文件** | 无 | 无 |

**easyCode 比 codex 大一倍**（多了 `mxc-sandbox` 和 `windows-sandbox-service`）。

## ② ★★ 最重要的发现：1,312 行是"沙箱"，10,625 行是"产品"

拆开 codex 的 11,937 行：

| 文件 | 行数 | 性质 |
|---|---|---|
| `token.rs` | 510 | ✅ **沙箱核心** |
| `acl.rs` | 802 | ✅ **沙箱核心** |
| `setup.rs` | 2,181 | ❌ 一次性环境搭建（提权 helper、沙箱账号、防火墙） |
| `spawn_prep.rs` | 719 | ❌ capability SID 组装 |
| `helper_materialization.rs` | 566 | ❌ helper exe 物化 |
| `resolved_permissions.rs` | 489 | ❌ 权限档解析 |
| `wfp.rs` | 422 | ❌ 网络过滤 |
| `identity.rs` | 406 | ❌ 就绪检查 |
| `deny_read_resolver.rs` | 384 | ❌ 禁止读解析 |
| `allow.rs` | 380 | ❌ 允许路径 |
| `audit.rs` | 366 | ❌ 违规上报 |
| `process.rs` | 356 | ❌ 进程管理 |
| 其余 22 个 | ~4,800 | ❌ logging / wrapper / stdio_bridge / dpapi / desktop / hide_users / cap / env / path_normalization / ssh_config_dependencies |

> **我们的 545 行 ≈ 那 1,312 行的 40%，缺的全是产品化部分。**

## ③ 读了 DSH 的完整架构（asar 里 4 个独立包）

| 包 | 大小 | 作用 |
|---|---|---|
| `dsh-bash-sandbox` | 6,170 B | bash 执行器 |
| `dsh-pwsh-sandbox` | 10,407 B | PowerShell 执行器 |
| `dsh-fs-sandbox` | 8,047 B | 文件操作沙箱 |
| `dsh-sandbox-local` / `-policy` | — | provider / 策略 |

### ★★ 核心抽象：`confine(argv) → argv` 只包装不执行

DSH 原文：

> 本执行器是 `ctx.shell` seam 的沙箱 Service Provider：它**继承 `dsh-bash-local`
> 的进程机制**，通过 `ctx.sandbox.confine()` 等待每条命令的 argv 完成限制准备，
> **再直接 spawn 返回的 argv**。

**好处**：职责单一、可替换 runner、可测试、失败关闭容易。

### ★ DSH 的三种模式

```text
read-only（默认） / workspace-write / danger-full-access
```

**我们原来默认 `workspace`，改成 `read-only`** —— 因为大多数命令只是读。

### ★★ DSH 承认的四条限制（两条我们完全没想到）

| 限制 | 我们原来 |
|---|---|
| 只覆盖文件影响，不保证网络与进程可见性 | ❌ 没考虑 |
| **拒绝从 stderr 特征推断** —— 应用打印相同文字会被误判 | ❌ **完全没想到** |
| 异步后台 runner 失败没有即时错误通道 | ❌ 没考虑 |
| `danger-full-access` 有意绕过 provider | ❌ 没考虑 |

## ④ ★ 我们在一条上比 DSH 强（有理由的）

DSH 必须兼容 bwrap / Landlock / Seatbelt，**它们只有 stderr**，所以只能靠方言特征猜。

**我们有自己的沙箱进程，可以给干净信号：**

```text
0    命令成功
n    命令自己的退出码
125  沙箱自身失败（SANDBOX_UNAVAILABLE）
126  被沙箱拒绝（SANDBOX_DENIED）  ← 独立通道
```

**三路信号取优先级**：退出码 → 沙箱内部前缀 → 命令退出码。
**stderr 只用于"沙箱失败原因"，不用于"判定是否被拒"。**

**但要如实说**：将来加 Linux 后端（Landlock/bwrap）时，**这个限制会回来**。

## ⑤ ★ 承认与 codex 的强度差异（不能只说好话）

| 维度 | codex | 我们 |
|---|---|---|
| 身份 | **独立沙箱用户账号**（DPAPI 保护密码） | 当前用户的受限令牌 |
| 提权 | 需要（一次性 UAC setup） | **不需要** |
| 强度 | 更强（不同用户） | 稍弱（同用户其他令牌） |
| 部署 | 高（账号生命周期） | **低** |

**文档里明确写了**：

> 我们选受限令牌是**工程取舍**，不是"更强的方案"。
> **不能声称"和 codex 一样安全"。**

## ⑥ 产出

| 文件 | 变化 |
|---|---|
| `docs/permission-sandbox-design.md` | **§8 从 48 行 → 411 行**；全文 848 → **1,253 行** |
| `.loop/verify-permission-3.cjs` | 第三轮核验 **58 条断言** |

### §8 新增内容（14 小节）

```text
8.0  规模实测（11,937 / 21,677 / 545）
8.1  四层 seam 架构 + DSH→jl 映射表
8.2  三种模式（默认 read-only）+ 为什么
8.3  ★★ 拒绝识别：退出码 vs stderr（我们比 DSH 强，但承认 Linux 后端会退化）
8.4  ★★ 拒绝后的提示文案（照 DSH 的三条精确标记）
8.5  升权流程（sandbox_permissions + justification + 只能一次）
8.6  三条不变式（失败关闭 / seam 只报拒绝 / 只约束文件影响）
8.7  Job Object（kill-on-close + 限进程数 + 限内存）
8.8  WFP 网络过滤（persistent 模式 + 为什么）
8.9  沙箱环境搭建（codex setup.rs 的做法 + 我们为什么不用）
8.10 错误分类 8 类（从 codex 的 32 类缩）
8.11 私有临时目录（不用系统 %TEMP%，因为共享面）
8.12 拒绝判定对比表（DSH vs 我们）
8.13 要补的完整清单（12 项，约 5,150 行）
8.14 与 codex 的强度差异（如实承认）
```

## ⑦ 验收与顺序同步更新

```text
验收标准   18 → 28 条
破坏验证    10 → 14 条
实现顺序    11 → 22 步（含依赖链图）
不确定处     7 → 13 项
```

**新增验收里最重要的三条：**

| # | 标准 | 为什么重要 |
|---|---|---|
| **19** | 默认模式是 read-only | 不带参数的写命令应被拒 |
| **20** | ★ 拒绝用退出码而非 stderr | 命令自己打印 "Access denied" **不算**沙箱拒绝 |
| **21** | ★ 沙箱失败与命令失败可区分 | 杀掉沙箱 exe → SANDBOX_UNAVAILABLE |

## ⑧ 核验

| 轮次 | 断言 | 结果 |
|---|---|---|
| 第一轮 | 46 | ✅（重跑通过） |
| 第二轮 | 34 | ✅（重跑通过） |
| **第三轮（新）** | **58** | ✅ 规模数据与实测一致、四层映射完整、退出码与 main.rs 一致、承认强度差异、22 步与 28 条验收对应 |

**第三轮特别查了"不虚报"**：
- 545 与 `main.rs` 实际行数差 < 60
- 11,937 / 21,677 / 35 / 73 都是从文件系统实测的
- 明确写了"比 codex 小是因为省了什么"

## ⑨ 遗留（§11 已列 13 项）

新增的六项不确定处：

| 项 | 不确定什么 |
|---|---|
| `confine()` 在 Windows 上的形状 | DSH 是 Linux/macOS 后端。受限令牌能否同样"只包装不执行"**未验证** |
| capability SID 是否值得做 | 单一 workspaceSid 够不够，**未验证** |
| 私有桌面/窗口站是否必需 | codex 用了，不用的风险**没评估** |
| Job Object 建在哪一层 | 沙箱里还是 Node 里，**未验证** |
| 我们与 codex 的强度差距多大 | 只能说"稍弱"，**说不出差多少** |

## 结果

**PASS（文档重写完成）**。§8 从 48 → 411 行；全文 1,253 行；
三轮核验 138 条断言全过；规模数据全部来自实测；
**明确承认我们的沙箱不是 codex 那个强度**；实现顺序 22 步全部要做。

**仍未写实现代码** —— 这轮只改文档。
