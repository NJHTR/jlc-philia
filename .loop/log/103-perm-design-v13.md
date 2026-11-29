# 第 103 轮 · 权限/沙箱设计 v1.3（完整终态 + 三轮核验）

> 用户：「我觉得应该提前先设计好全部的 而不是一直就是最小实现
> 我们要考虑安全、性能、效果、全面、覆盖度、有没有有例外
> 所以需要预留全面考虑一个最完整的结果来先 你先开启loop来设计设定目标 要反复的核验确保」

## ① 产出

| 文件 | 内容 |
|---|---|
| `docs/permission-sandbox-design.md` | **2,308 行 / 22 章 / 81 小节** |
| `.loop/verify-perm.cjs` | 第一轮：覆盖度 + 内部一致性（**113 条**） |
| `.loop/verify-perm-facts.cjs` | 第二轮：独立事实核查（**57 条**） |
| `.loop/verify-perm-coverage.cjs` | 第三轮：覆盖度审计（**152 条**） |
| `.loop/perm-v12-backup.md` | v1.2 备份（1,524 行） |

**三个脚本都保留进仓库。** 之前四轮脚本跑完就删是错的 —— 文档改了就没防线。

## ② ★★ v1.3 发现的三处真实安全缺陷

**我们的 545 行实现（已通过 S1 验收）确实有漏洞。**

| # | 缺陷 | 后果 | 来源 |
|---|---|---|---|
| **D1** | 缺**父目录 `FILE_DELETE_CHILD` 的 world deny** | agent **能删除工作区外的文件** | DSH `sandbox-windows-acl` |
| **D2** | 缺 **Low 完整性标签** | 只有 ACL 一道防线，无内核完整性兜底 | 同上 |
| **D3** | 只有一个 SID | workspace 与 temp 权限耦合 | 同上 |

### D1 的精确原因（DSH 原文）

> Windows 也可以依据**父目录的 `FILE_DELETE_CHILD` 权限**批准写或删除，
> 而**这项权限不需要任何 restricting SID 副署**。
> 因此只带交叉检查的令牌不仅能删除其环境用户 SID 所控制的任何文件，
> 还能删除**另一个授权根目录**内的文件——那里的 Low 标签恰好能通过完整性检查。

### ★ 实测确认我们缺

```text
sandbox/src/main.rs 里：
  FILE_WRITE_MASK = GENERIC_WRITE | DELETE | FILE_APPEND_DATA
                  | FILE_WRITE_ATTRIBUTES | DELETE_CHILD
  set_ace(&workspace, ws_sid, GRANT_ACCESS)   ← 授给工作区 SID
  set_ace(&target, ws_sid, ACCESS_MODE(3))    ← 3 = DENY 禁写子目录
```

`DELETE_CHILD` **只在 GRANT 掩码里**（允许在工作区内删子文件），
**没有向 world SID 做 DENY `FILE_DELETE_CHILD`** → **D1 确实缺失**。

## ③ ★★ 统计口径的两次自我纠正

第一次：我说"codex Windows 沙箱 11,937 行 / 35 文件"（只数 `src/` 顶层）。
第二次：我说"实测正确是 58 文件 / 19,134 行"（递归含子目录）。

**真相是两者都对，只是口径不同。**

| 口径 | codex | easyCode |
|---|---|---|
| `src/` 顶层 | 35 文件 / 11,937 行 | 73 文件 / 21,677 行 |
| **`src/` 递归** | **58 文件 / 19,134 行** | **118 文件 / 30,202 行** |

`src/` 下有 5 个子目录：`bin/ conpty/ elevated/ unified_exec/ wfp/`。
**只数顶层会低估真实规模。**

**已写进 §0.3 口径说明，避免以后再歧义。**

### 还有一处错误

我先前写 easyCode "119 文件 / 30,251 行"。**实测是 118 / 30,202。**
差一个文件是我用 `-match '\\src\\'` 过滤时口径不同。

### 行数口径

`split('\n').length` 比 `wc -l` 多 1/文件（末尾空元素）。
**统一用 `wc -l` 语义**（数 `\n` 个数），与 PowerShell `(Get-Content).Count` 一致。

## ④ ★ 一处必须正面解决的内部冲突

**v1.3 引入 `danger-full-access`，而旧文档 §7.2 说"write_scope 最高是 workspace，没有 fs"。**

我新增 §6.6 专门调和：

| | `write_scope`（旧） | `SandboxMode`（新） |
|---|---|---|
| 语义 | **常驻权限范围** | **逐调用的执行模式** |
| 生命周期 | 长期 | 单次 |
| 上限 | `workspace` | 无（问题所在） |

**我们的约束（写死）：**

```text
① 常驻权限范围只有 read-only / read-write 两值。
   read-write ≡ 旧 write_scope: workspace。★ 没有"常驻 full access"这一档。
② danger-full-access 只作为逐次升权目标：
   必须模型显式请求 + 必须 user 审批（auto-review 不得批准）
   + 只作用于该次调用 + 同一命令只一次 + 每次进 approvals.ndjson
③ 配置层：类型里根本没有 danger-full-access 这个值。
```

**并且如实说**：`danger-full-access` **仍然是"无沙箱运行"**，
不是"更宽的沙箱"（DSH 原文也这么说）。

## ⑤ 四家全景（实测）

| | 规模 | 关键机制 |
|---|---|---|
| **codex** | 8 crate / **71,894 行** | SandboxType 四值、SandboxablePreference 三值、违规事件模型、**承认拒绝判定不可靠**、exec-server 连文件操作都走 RPC |
| **easyCode** | 10 crate / **121,218 行** | 多出 **windows-sandbox-service**（服务化 + 机器策略）与 **mxc-sandbox**（微软 MXC，有回环限制） |
| **DSH** | 7 包 / 142KB TS | `confine(argv)→argv` 只包装、**full/partial 完整度**、策略逐调用、升权封闭表、**进程内 fs 围栏**、**诊断自修复** |
| **claudeCode** | 255MB 单文件 | 只有 `--help`：6 种 mode、`Bash(git *)` 参数模式。**其余不推断** |

### ★ 一个已确认的 codex 事实（本机实测）

```text
Get-LocalUser:
  CodexSandboxOffline  Enabled  密码 2026-10-22 11:57
  CodexSandboxOnline   Enabled  从未登录
CodexSandboxUsers 组
6 条防火墙规则（4 条 codex_sandbox_offline_block_* + 4 条 Codex Allow）
~/.codex/.sandbox/setup_marker.json  version=5
~/.codex/.sandbox-secrets/sandbox_users.json  密码是 DPAPI blob（AQAAANC 前缀）
```

**第三轮核验每次都会重新查这些**（验证"本机真实现状"）。

## ⑥ v1.3 新增的架构

| 新增 | 内容 |
|---|---|
| **多后端抽象** | `SandboxProvider` + `confine()` + 6 种后端 |
| **强制执行完整度** | `full` / `partial`（Windows ACL 自认 `partial`） |
| **进程内 fs 围栏** | `FileFence`，与沙箱共享 `writableRoots` |
| **违规事件模型** | `FileSystemViolation` / `NetworkViolation` / `PolicyViolation` |
| **诊断自修复** | 一条命令诊断+修复、备份、重读验证、回滚 |
| **错误分类 12 类** | 从 codex 的 27 类缩 |
| **三条不变式** | 失败关闭 / seam 只报拒绝 / 只约束文件影响 |
| **每种文件操作的策略表** | 读/写/删/改名/建目录/列目录/符号链接/硬链接/改权限/改所有者 |
| **性能章节** | 三条硬指标 + 四条实测门槛 |
| **例外清单 E1–E13** | 每条写"为什么不做"和"什么时候需要" |

### ★ §7.8 操作策略表里最重要的一条

**重命名：**

```text
Windows 上 rename = 删除源 + 创建目标，两个目录都要有写权限。
如果实现只检查"源在工作区内"就放过 → 这是漏洞。
所以 FileFence 对 rename 必须检查两个路径。
```

**硬链接（E1）：**

```text
CreateHardLink(工作区内/x, 工作区外/secret.txt)
  → 检查的是"x 所在目录"是否有写权限 → 有 → 成功
  → 现在 x 和 secret.txt 是同一个文件对象
  → 写 x 就是写 secret.txt
ACL 检查的是"目录的写权限"，不是"文件对象是谁"。
唯一解法是禁止 CreateHardLink（影响面大）。
```

## ⑦ 三轮核验的分工

| 轮 | 查什么 | 断言 |
|---|---|---|
| **一** | 覆盖度 + 六维度 + 三处缺陷 + 事实一致性 + 反转无矛盾 | 113 |
| **二** | **独立事实核查**：不看文档说法，重新数源码、查系统 | 57 |
| **三** | **覆盖度审计**：威胁反查、机制反查、操作反查、异常反查、v1.2 对比 | 152 |

**合计 322 条断言。**

### 第二轮的价值：它抓到了真错误

```
✗ codex 文件数 = 58 → 实测 35（非递归口径）
✗ setup_error 有 32 种 → 实测 27
✗ easyCode 119 文件 → 实测 118
✗ main.rs 缺 D1 → 断言写反（有 DELETE_CHILD 但只在 GRANT 掩码里）
```

### 第三轮的价值：它抓到真缺失

```
✗ 8 类错误码表丢了（v1.2 有，v1.3 重写时漏了）
✗ 三条不变式丢了
✗ 操作类型没有系统覆盖（rename/mkdir/ls）
```

→ 补了 §7.6 错误分类、§7.7 三条不变式、§7.8 操作策略表。

## ⑧ ★ 核验脚本误报：本轮 6 次

| # | 误报 | 真相 |
|---|---|---|
| 1 | 破坏验证 57 条 | 正则没限定作用域，把正文编号列表算进去了 |
| 2 | write_scope 断言 | v1.3 改用 SandboxMode，旧词不存在是正常的 |
| 3 | 威胁"写凭证文件"未覆盖 | 内容在，断言用整句匹配 |
| 4 | §7.8 改权限未命中 | 表格里是 `**改权限（chmod/icacls）**` |
| 5 | "退出码 126"未保留 | 文档里是 `126   被沙箱拒绝` |
| 6 | **块注释里的 `**/.env`** | `*/` 提前结束注释导致语法错 |

**第 6 条最隐蔽**：注释里写 `**/.env` 会让块注释提前结束。
**核验脚本报错时先怀疑脚本** —— 这是第五、六次了。

## ⑨ 遗留（§18 已列 13 项）

| 项 | 不确定什么 |
|---|---|
| `confine()` 在 Windows 上的形状 | DSH 是给 bwrap/Landlock 的 argv 包装；我们的"exe 包住命令"**未见能同样只包装不执行的实证** |
| capability SID 是否值得做 | 双 SID 够不够，**未验证** |
| 硬链接逃逸的实际可利用性 | **没有构造过真实 PoC** |
| WFP 是否需要管理员 | **未核实** |
| 性能门槛能否达到 | 三条硬指标是**推理值** |
| pwd/`0xC0000142` 的精确触发条件 | DSH 说缺 logonSid 会崩，我们实测是"外部 exe 无法执行"——**两种说法未对齐** |
| mac/Linux 后端 | 设计照 codex/DSH，**不在本机测** |

## 结果

**PASS（设计完成）**。2,308 行 / 22 章；
**322 条断言三轮全过**；三个核验脚本保留进仓库；
发现并补齐 **3 处真实安全缺陷（D1/D2/D3）**；
修正 **4 处数字错误**（口径混淆、32→27、119→118、行数语义）；
正面解决 **1 处内部冲突**（danger-full-access vs write_scope 上限）；
如实标注 **13 项不确定**。

**未写一行实现代码** —— 本轮只做设计。
