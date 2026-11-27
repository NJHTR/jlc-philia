# 真沙箱：可行性评估与落地路径

| 项 | 内容 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-11-25 |
| 配套 | [`tech-stack.md`](./tech-stack.md) D21、[`agent-collaboration-design.md`](./agent-collaboration-design.md) §7 |
| 状态 | 评估结论：**可做，但必须分层** |

> **本文纠正上一版的一个草率结论。** 上一版在 `tech-stack.md` 里写"我们现在做不到 OS 级隔离，因为要平台原生代码"——**这个说法不准确**。
>
> 正确说法是：**可以做到，代价是每个平台一套原生实现，而且不同平台的强度不一样。**

---

## 1. 三个项目到底怎么做的

先看清楚"真沙箱"的规模，再判断我们能不能承担。

### ★ 先纠正一个架构前提：不是 N-API 插件

**〔上一版的假设是错的〕** 我默认"要给 Node 写原生模块"，于是开始纠结 C++ 还是 Rust 的 N-API 绑定。

查了三个项目的实际做法：**沙箱是独立可执行文件，不是 in-process 插件。**

| 证据 | 内容 |
|---|---|
| `codex-rs/linux-sandbox/src/main.rs` | 只有 3 行：`fn main() -> ! { codex_linux_sandbox::run_main() }` |
| `codex-rs/linux-sandbox/Cargo.toml` | 有 `[[bin]] name = "codex-linux-sandbox"` |
| `codex-rs/windows-sandbox-rs/Cargo.toml` | 同样有 `[[bin]]` |
| `codex-rs/apply-patch/src/standalone_executable.rs` | 连补丁工具都是独立 exe |

**所以架构是：**

```text
Node (jlc serve)
  └─ spawn  →  jlc-sandbox.exe  --policy policy.json -- <real command>
                 │
                 ├─ 创建受限令牌
                 ├─ 设置 ACL
                 └─ CreateProcessAsUser(真实命令)
```

**〔这个纠正改变了什么〕**

| | N-API 插件（上一版的假设） | 独立 exe（实际做法） |
|---|---|---|
| ABI 耦合 | 有（Node 升级要重编译） | **无**（只是 argv + 退出码） |
| 调试 | 难（崩在 Node 里） | **独立可跑、可测** |
| 崩溃影响 | **拖垮 Node 主进程** | 只影响这次命令 |
| 语言选择 | 必须能产 N-API | **任何语言** |

**结论：语言选择的问题从"哪个能写 N-API"变成"哪个能写出好的独立 exe"——这简单得多。**

**〔语言选型见 [`sandbox-language-choice.md`](./sandbox-language-choice.md)，已实测：Rust 跑通。〕**

### Codex：一个抽象 + 三套平台后端

```text
sandboxing/            ← 抽象层（SandboxManager、SandboxType）
├─ bwrap.rs           Linux: bubblewrap 包装
├─ landlock.rs        Linux: Landlock LSM
├─ seatbelt.rs        macOS: Seatbelt (sandbox_init)
└─ windows.rs         Windows: 受限令牌 + ACL
```

规模（行数）：

| 平台 | crate | 核心文件 | 量级 |
|---|---|---|---|
| Linux | `linux-sandbox` | `bwrap.rs` 2540 / `landlock.rs` 312 | **约 3000 行** |
| Windows | `windows-sandbox-rs` | `acl.rs` 777 / `token.rs` 480 / `setup.rs` 2012 / `wfp.rs` 385 | **约 8000 行** |
| macOS | 在 `sandboxing` | `seatbelt.rs` 717 | **约 700 行** |
| 抽象 | `sandboxing` | `manager.rs` 653 / `policy_transforms.rs` 516 | **约 1200 行** |

### 各平台的真实机制（不是"路径校验"）

| 平台 | 机制 | Win32 / syscall |
|---|---|---|
| **Windows** | **受限令牌 + ACL deny ACE** | `CreateRestrictedToken(WRITE_RESTRICTED \| LUA_TOKEN \| DISABLE_MAX_PRIVILEGE)` + `SetEntriesInAclW(DENY_ACCESS)` |
| Windows（网络） | **WFP** 过滤 | `FwpmEngineOpen0` / `FwpmFilterAdd` |
| Windows（进程） | **Job Object** | `CreateJobObject` / `AssignProcessToJobObject` |
| **Linux** | **Landlock**（无 root）或 **bubblewrap**（依赖 setuid） | `landlock_create_ruleset` 等 |
| **macOS** | **Seatbelt** | `sandbox_init` + SBPL profile |

**〔关键发现〕** Windows 这条**不需要管理员权限**（unelevated 模式用 restricted token，elevated 模式才需要）。这是最重要的可行性信息。

---

## 2. 我们能不能做：逐平台评估

### 2.1 Windows（我们的主力平台）—— **能做**

| 项 | 评估 |
|---|---|
| 需要的 API | `CreateRestrictedToken`、`SetEntriesInAclW`、`SetNamedSecurityInfoW` — 全是标准 Win32，**不需要驱动** |
| 需要管理员吗 | **不需要**（WRITE_RESTRICTED 令牌模式） |
| 本机前置条件 | **rustc 1.95 已装**（实测可编译）；MSVC 14.44 也已装 |
| 代价 | 写一个**独立 exe**（Rust），约 **500 行**——**不是 N-API 插件** |

**〔可实现的最小版本〕**

```text
1. 创建受限令牌（WRITE_RESTRICTED | LUA_TOKEN | DISABLE_MAX_PRIVILEGE）
2. 给工作区以外需要的目录加 deny-write ACE
3. 用该令牌 CreateProcess 启动子进程
4. 子进程只能写允许的路径；越界会返回 ACCESS_DENIED
```

**〔这是真隔离〕** 不是"我们检查路径后拒绝"，是 **OS 层面拒绝写入**。即使 agent 直接调 `CreateFileW` 也写不进去。

**〔为什么这比现在的方案强一个数量级〕**

| | 现在（进程内校验） | 受限令牌 |
|---|---|---|
| Agent 走我们提供的工具 | ✅ 能拦 | ✅ 能拦 |
| Agent 绕过工具直接写文件 | ❌ **拦不住** | ✅ OS 拒绝 |
| Agent 调外部程序写文件 | ❌ **拦不住** | ✅ OS 拒绝 |

**这是决定性的差别。** 我们现在的"路径前缀校验"只保护了"通过工具"这一条路，而 agent 有 `run_command` 工具——它可以直接跑 `echo x > /etc/passwd`。

### 2.2 Linux —— **能做，但有前提**

| 方案 | 前提 | 强度 |
|---|---|---|
| **Landlock** | 内核 ≥ 5.13（2021 年后） | 强，**无需 root** |
| **bubblewrap** | 需要 `bwrap` 安装且可用 setuid | 更强（含命名空间隔离） |

**〔为什么 Linux 反而容易〕** 因为 Landlock 是一个**无需特权的系统调用接口**，从 Node 可以用 `libc` 直接调，不需要写原生模块——但需要有人写这层绑定。

### 2.3 macOS —— **能做，但代价最高**

**Seatbelt** 用 `sandbox_init` + SBPL 策略文件。问题是：

- `sandbox_init` 是**私有 API**（未公开文档），Apple 随时可能改
- Codex 用了 717 行实现 + 1360 行测试
- 签名要求：需要 entitlement

**〔结论〕** 能做，但**优先级最低**——因为我们的主力平台是 Windows。

---

## 3. 三种可选方案（按成本排序）

### 方案 A：只做 Windows 受限令牌

```text
覆盖：Windows（主力平台）
成本：约 500 行 Rust（独立 exe，无 N-API 绑定）
收益：真正的 OS 级写保护
```

**适用**：我们自己用（本机是 Windows）。

### 方案 B：Windows + Linux（Landlock）

```text
覆盖：两个平台
成本：方案 A + 约 200 行 Linux 分支（同一份 Rust 代码）
收益：跨平台一致
```

### 方案 C：完全对标 Codex

```text
覆盖：三平台 + 网络过滤 + 违规事件上报
成本：约 1 万行（含测试）
收益：生产级
```

**〔我的建议：先做 A，验证有效再做 B〕** 因为 A 解决 90% 的风险（我们跑在 Windows），而 C 的成本与收益不成比例。

---

## 4. 但有一个更重要的判断：**分层**

沙箱不该是"要么全有要么全无"。按**被执行内容的可信度**分层：

| 层 | 场景 | 需要什么 |
|---|---|---|
| **L0 无隔离** | 只跑我们自己写的工具（读文件、grep） | 现有路径校验够 |
| **L1 进程级限制** | 跑 `run_command` | **受限令牌（这次要做的）** |
| **L2 文件系统限制** | agent 可能写任意路径 | L1 + deny-write ACE |
| **L3 网络限制** | agent 可能访问外网 | + WFP 过滤 |
| **L4 完全隔离** | 跑不可信代码 | 虚拟机 / 容器 |

**〔关键〕** 我们现在的缺口是 **L1**——`run_command` 完全不受限。而 L1 是所有其他层的基础。

**所以第一件事不是"做沙箱"，而是"给 run_command 套上受限令牌"。** 这一件事就能把"agent 绕过工具写文件"这条路径堵死。

---

## 5. 落地路径

**〔上一版的分期有个硬错误〕** 原来把"S1 令牌"和"S2 ACL"分开，且 S1 的验收是"写 `C:\Windows` 被拒"。

两个问题：

| 问题 | 说明 |
|---|---|
| **S1 无法单独验收** | `WRITE_RESTRICTED` 令牌本身不等于"只能写工作区"——它只是**降低了令牌权限**。要让"只能写工作区"成立，必须有 ACL 授予工作区写权限。**所以令牌和 ACL 是同一件事的两半。** |
| **`C:\Windows` 是假阳性** | 普通用户本来就写不了 `C:\Windows`。**不管有没有沙箱都会 ACCESS_DENIED**——这个验收测不出任何东西。 |

**〔正确的验收原则〕** 反例必须满足：**不沙箱时"能写"，沙箱后"不能写"**。

```text
✅ 正确目标：C:\Users\<自己>\Documents\sandbox-probe.txt
   （普通用户能写；沙箱后应被拒）

❌ 错误目标：C:\Windows\test.txt
   （普通用户本来就写不了，测不出差别）
```

### 修正后的分期

| 阶段 | 做什么 | 验收（必须能区分有无沙箱） |
|---|---|---|
| **S1** | 受限令牌 **+ ACL 授予工作区写权限**（两者不可分） | 同一命令跑两次：<br>**无沙箱** → 能写 `~\Documents\probe.txt`<br>**有沙箱** → 被拒（ACCESS_DENIED） |
| **S2** | 违规事件上报（`record_sandbox_violation`） | 每次被拒都有结构化记录，进审计链 |
| **S3** | 敏感目录 deny（`.jlc/agents/*/memory` 等） | 沙箱内连自己工作区里的 `.jlc` 私密子目录也写不了 |
| **S4** | Linux Landlock | 同上，Linux 上通过 |
| **S5** | 网络过滤（WFP / netns） | agent 无法访问未授权域名 |

**〔为什么 S1 必须是"令牌 + ACL"一起〕** 因为只有令牌没有 ACL 时，工作区**也会**写不进去——因为令牌权限降低了但没人授予写权限。**那不是沙箱，那是把 agent 关死。**

---

## 5.1 ACL 策略：白名单，不是黑名单

**〔上一版写错了〕** 我原来写"给 `C:\Windows`、`C:\Program Files` 加 deny-write ACE"。

**这是黑名单思路，永远列不完。** 而且会污染系统目录的 ACL（影响其他程序）。

**〔codex 的实际做法（读源码确认）〕**

```rust
// workspace_acl.rs
pub unsafe fn protect_workspace_codex_dir(cwd: &Path, psid: *mut c_void) -> Result<bool> {
    protect_workspace_subdir(cwd, psid, ".codex")
}
// → add_deny_write_ace(&cwd.join(".codex"), psid)
```

`add_deny_ace` 的 trustee 是**受限令牌的 SID**：

```rust
let trustee = TRUSTEE_W {
    TrusteeForm: TRUSTEE_IS_SID,
    ptstrName: psid,          // ← 受限令牌的 SID，不是 Everyone
};
explicit.grfAccessMode = DENY_ACCESS;
```

**所以真实策略是三层：**

| 做什么 | 针对谁 | 针对哪个路径 |
|---|---|---|
| **① 降低令牌权限** | `WRITE_RESTRICTED \| LUA_TOKEN` | — |
| **② 授予工作区写权限** | 受限 SID | 工作区根 |
| **③ 拒绝写敏感子目录** | 受限 SID | 工作区内的 `.jlc`、`.git` 等 |

**〔为什么这是白名单〕** 因为**没有第 ② 步的授权，受限令牌什么都写不了**。所以"能写工作区"是显式授予的，其余默认不可写。

**〔我们不需要给 `C:\Windows` 加 deny〕** 因为受限令牌本来就没有管理员组权限——**它写不进去是默认状态，不是我们额外拦的**。

**〔这带来一个重要的实现简化〕** 我们只需要：

```text
1. 创建受限令牌
2. 给受限 SID 授予工作区写权限（GRANT_ACCESS）
3. 在敏感子目录上加 DENY_ACCESS
```

**不需要枚举"哪些目录不能写"。**

### 5.1.1 ★ 实测修正（2026-11-27）

**上面这段有一个没写到的前提。** 见 [sandbox-s1-measurements.md](sandbox-s1-measurements.md)。

实测发现两点：

| 现象 | 原因 |
|---|---|
| 传 `WRITE_RESTRICTED` 但不传 `SidsToRestrict` 时，**连 System32 的 exe 都读不到** | 默认行为把当前用户 SID 也变成 deny-only |
| 传 `SidsToRestrict=[Everyone]` 后能读，但**任何 exe 都执行不了**（cmd 内建命令可以） | Everyone 变 deny-only 后 `FILE_EXECUTE` 一起被剥夺 |

**为什么"给受限令牌的 SID 授予工作区"不够：** 受限令牌有多个 SID，
访问检查取**交集**。GRANT 加在用户 SID 上，但 restricting SID（Everyone）
那一侧没有权限，交集仍为空——实测：复制 `whoami.exe` 到已授权的工作区，仍然跑不了。

**所以真实的策略是四步，不是三步：**

```text
① 创建受限令牌（WRITE_RESTRICTED + SidsToRestrict=[Everyone]）
② 给 restricting SID 授予 READ_EXECUTE —— 在系统目录/PATH/工具链目录
③ 给 restricting SID 授予 WRITE        —— 只在工作区
④ 工作区内 deny 敏感子目录
```

**第 ② 步是原设计漏掉的。** 没有它，沙箱不是"限制 agent"而是"关死 agent"。

---

## 6. 代价与边界（诚实）

### 6.1 必须接受的代价

| 代价 | 说明 |
|---|---|
| **引入独立 exe** | 破了 D2 的"Node 零依赖"——但沙箱是独立二进制，**不进 Node 的依赖树**；Node 侧仍零依赖。供应链风险仍是零（自己写 + 微软官方 crate） |
| **构建复杂度** | 用户装的时候要编译，或者我们预编译多平台二进制 |
| **平台差异** | Windows 用令牌，Linux 用 Landlock，macOS 用 Seatbelt——三套实现行为不完全一致 |
| **调试变难** | 沙箱内的失败可能是权限问题，错误信息不如我们自己的清晰 |

### 6.2 受限令牌**做不到**的事

| 做不到 | 为什么 | 缓解 |
|---|---|---|
| **读保护**（只防写不防读） | `WRITE_RESTRICTED` 只限写；读要靠 deny-read ACE，而那需要 elevated | 用 ACL deny-read（需提权）或接受读不受限 |
| **网络隔离** | 令牌不管网络 | 需要 WFP 单独做（S5） |
| **防止提权** | 若 agent 找到提权路径仍可逃逸 | LUA_TOKEN 降低风险，但不是零 |
| **跨平台一致** | 三平台机制不同 | 文档写明差异 |

**〔关于"读保护"这一条要特别注意〕** Codex 的 `windows.rs` 里明确写了：

> `windows unelevated restricted-token sandbox cannot enforce deny-read restrictions directly`

**这意味着：不提升权限时，我们只能防写，不能防读。** 而"能读整个磁盘"本身就是信息泄漏风险（agent 可以读 `.ssh`、`.env`）。

**所以 READ_ONLY 的语义要诚实定义：**

```text
READ_ONLY（unelevated）= 能读全盘，不能写任何东西
                        ❌ 不是"只能读工作区"
```

**〔这是重要的语义修正〕** 我们的 §7.2 现在说 `read_scope: workspace` 意味着"只看工作区"——**在 OS 层做不到**，除非提权或改用进程内校验（而进程内校验挡不住绕过）。

---

## 7. 对现有设计的修正

### 7.1 权限模型要区分"两层防线"

| 防线 | 在哪 | 强度 | 作用 |
|---|---|---|---|
| **进程内校验** | 我们的工具层 | 弱（可绕过） | 挡误操作、给清晰错误 |
| **OS 沙箱** | 受限令牌 / Landlock | 强（不可绕过） | 挡真实越界 |

**两者都要有。** 进程内校验不是多余的——它给**清晰的错误信息**（"这个文件不在你的工作区"vs OS 的 ACCESS_DENIED），而 OS 沙箱是兜底。

### 7.2 `read_scope` 的诚实定义

| 值 | 进程内校验 | OS 沙箱 | 实际含义 |
|---|---|---|---|
| `workspace` | 只允许工作区路径 | **做不到**（unelevated 无法限制读） | **仅工具层限制，可绕过** |
| `fs` | 不限制 | 不限制 | 全盘可读 |

**〔所以要重新定义〕** 当前 `read_scope: workspace` **不是安全边界**，只是便利性约束。真正的安全边界是：

```text
write_scope: workspace   ← OS 强制，真的挡得住
read_scope: workspace    ← 仅工具层，agent 可以绕过（用 run_command）
```

**〔这是一个必须写进文档的诚实说明〕** 否则使用者会误以为"只读工作区"是安全的。

---

## 8. 结论

| 问题 | 答案 |
|---|---|
| 能做真沙箱吗 | **能**，Windows 用受限令牌 + ACL，Linux 用 Landlock |
| 要多少代价 | Windows **400~800 行**原生代码；Linux 约 200 行绑定 |
| 现在应该做吗 | **应该做 S1**（给 `run_command` 套受限令牌）——这是最大的洞 |
| 能做到 Codex 那样吗 | 能，但约 1 万行；**不值得一次做完** |
| 有什么必须妥协 | **unelevated 只能防写不能防读**——语义要诚实 |

**一句话：**

> 上一版说"做不到"是错的。正确说法是"能做，但要分层做，而且要在文档里诚实写明哪些是真隔离、哪些只是便利约束"。

---

## 9. 参考：Codex 的实现要点（照抄清单）

| 要点 | 文件 | 抄什么 |
|---|---|---|
| 抽象层 | `sandboxing/src/manager.rs` | `SandboxManager` 统一入口；`get_platform_sandbox()` 按平台选后端 |
| 策略转换 | `policy_transforms.rs` | 权限 profile → 具体路径列表的转换逻辑 |
| 违规上报 | `violation.rs` | `record_filesystem_sandbox_violation` 结构化事件 |
| Windows 令牌 | `windows-sandbox-rs/src/token.rs` | `CreateRestrictedToken` 的三个 flag 组合 |
| Windows ACL | `windows-sandbox-rs/src/acl.rs` | `SetEntriesInAclW` + `DENY_ACCESS` 的用法 |
| Windows 进程 | `windows-sandbox-rs/src/process.rs` | Job Object 绑定子进程 |
| Linux Landlock | `linux-sandbox/src/landlock.rs` | 规则集构建顺序（先 deny 再 allow） |
| macOS | `sandboxing/src/seatbelt.rs` | SBPL profile 模板 |

**〔最值得先读的三个文件〕**

```text
sandboxing/src/manager.rs          看抽象怎么切
windows-sandbox-rs/src/token.rs   看令牌怎么建（480 行，最短的完整示例）
windows-sandbox-rs/src/acl.rs     看 ACL 怎么改（777 行）
```
