# 沙箱实现语言选型：深度分析

| 项 | 内容 |
|---|---|
| 版本 | v0.1 |
| 日期 | 2026-11-25 |
| 配套 | [`sandbox-feasibility.md`](./sandbox-feasibility.md)（可行性）· [`tech-stack.md`](./tech-stack.md)（D21） |
| 状态 | **结论：Rust。已在本机实测跑通。** |

> **本文回答一个问题：Windows 受限令牌沙箱用哪种语言实现。**
>
> 方法：**先纠正架构前提（不需要 N-API），再实测三条路，最后按"实用主义"给出结论。**

---

## 1. 先纠正一个前提：不需要 N-API

上一版我默认"要给 Node 写原生模块"，于是纠结 C++ vs Rust 的 N-API 绑定。

**这个前提是错的。** 查三个项目的实际做法：

| 项目 | 沙箱怎么暴露 |
|---|---|
| **codex** | `linux-sandbox` 有 `[[bin]] name = "codex-linux-sandbox"`，`main.rs` 只有 3 行，调 `run_main()` |
| **codex** | `windows-sandbox-rs` 同样有 `[[bin]]` |
| **codex** | `apply-patch` 有 `standalone_executable.rs` — 补丁工具也是独立 exe |
| **EasyCode** | 同构（fork 自 codex） |

**结论：沙箱是一个独立可执行文件，Node 用 `spawn` 调它，不是 in-process 插件。**

```text
Node (jlc serve)
  └─ spawn  →  jlc-sandbox.exe  --policy policy.json -- <real command>
                 │
                 ├─ 创建受限令牌
                 ├─ 设置 ACL
                 └─ CreateProcessAsUser(真实命令)
```

**〔这个架构带来什么〕**

| | N-API 插件 | 独立 exe |
|---|---|---|
| ABI 耦合 | **有**（Node 升级要重编译） | 无（只是 argv + 退出码） |
| 调试 | 难（崩在 Node 里） | **独立可跑、可测** |
| 跨平台 | 每个平台一套 addon | 每个平台一个 exe，接口一致 |
| 崩溃影响 | **拖垮 Node 主进程** | 只影响这次命令 |
| 语言选择 | 必须能产 N-API | **任何语言** |

**〔为什么这条最重要〕** 独立 exe 把"沙箱实现"和"Node 运行时"彻底解耦。**沙箱崩了不会拖垮服务，Node 升级不用重编译沙箱。**

---

## 2. 三条路实测

### 2.1 环境事实（本机实测）

```text
rustc        1.95.0          ← 可编译 exe
MSVC 14.44   VS 2022 Community，cl.exe 存在（需 vcvars64.bat）
.NET         dotnet 无；只有 .NET Framework 2.0 的 csc（太旧）
WebView2     158.0.4370
```

### 2.2 实测结果

| 路线 | 编译 | 产物大小 | 结果 |
|---|---|---|---|
| **Rust** | ✓ 开箱即用 | **122.5 KB** | ✅ **实测创建出受限令牌** |
| **C++ (MSVC)** | ✓ 需 `vcvars64.bat` 先激活 | 137.5 KB | ✅ 可编译（未测令牌） |
| **C# (.NET)** | ✗ 只有 .NET 2.0 的 csc | — | ❌ 环境不具备 |

**〔Rust 的关键验证〕** 我写了一个最小程序，真的调用了 `CreateRestrictedToken`：

```text
OpenProcessToken 成功
RESTRICTED TOKEN 创建成功 token=HANDLE(0x144)
```

**这不是理论推导，是跑出来的。**

用的 API：

```rust
let flags = DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED;
CreateRestrictedToken(proc_token, flags, None, None, None, &mut restricted)
```

**〔注意〕** `windows` crate 的签名是**安全的 slice 接口**（`Option<&[SID_AND_ATTRIBUTES]>`），不是裸指针——比 C++ 少一类内存错误。

---

## 3. Rust vs C++ 逐项对比

| 维度 | Rust | C++ (MSVC) | 谁赢 |
|---|---|---|---|
| **工具链就绪** | `cargo build` 直接用 | 需先 `call vcvars64.bat` | **Rust** |
| **Win32 绑定** | `windows` crate（微软官方生成） | `<windows.h>` 直接用 | 平手 |
| **API 签名安全** | slice 参数，编译期检查 | 裸指针，手算长度 | **Rust** |
| **产物大小** | 122.5 KB | 137.5 KB | 平手 |
| **内存安全** | 编译期保证 | 靠人 | **Rust** |
| **构建依赖** | cargo + crates.io（**需网络**） | 只依赖已装的 VS | **C++** |
| **首编译时间** | 慢（要编译 `windows` crate） | 快（1 秒） | **C++** |
| **错误信息** | 清晰（`E0432` 直接说模块不对） | 报错冗长 | **Rust** |
| **跨平台复用** | 同一份代码 Linux/macOS 分支 | 每个平台重写 | **Rust** |
| **团队熟悉度** | 低 | 中 | **C++** |
| **源码可读性** | 高（模式匹配、无手动释放） | 中（CloseHandle 要记得） | **Rust** |

### 3.1 一个具体的实证：API 签名差异

**Rust（`windows` crate）：**

```rust
CreateRestrictedToken(proc_token, flags, None, None, None, &mut restricted)
//                                    ↑ 三个 Option<&[T]>，编译器检查类型
```

**C++：**

```cpp
CreateRestrictedToken(token, flags,
    0, NULL,        // DisableSidCount, DisableSids
    0, NULL,        // DeletePrivilegeCount, DeletePrivileges
    0, NULL,        // RestrictedSidCount, RestrictedSids
    &restricted);
//   ↑ 六个参数全是指针+计数，写错顺序编译期不报错
```

**〔为什么这在实际中重要〕** Win32 的 "count + pointer" 双参数是 C 的经典坑——把 count 和 pointer 顺序写反，编译能过、运行崩。Rust 的 slice 接口从类型上消除了这类错误。

### 3.2 一个诚实的反面：我踩的坑

写 Rust 版本时，`OpenProcessToken` 的模块路径我试了三次：

```text
❌ windows_sys::Win32::Security::OpenProcessToken
❌ windows_sys::Win32::System::Threading::GetCurrentProcessToken（不存在）
✅ windows::Win32::System::Threading::OpenProcessToken   ← 在这里
```

**〔这说明什么〕** Rust 的 `windows` crate 按 Win32 头文件的物理位置组织模块，而这个位置**不符合直觉**（`OpenProcessToken` 在 `Threading` 而不在 `Security`）。

**代价**：查模块路径要花时间，`windows-sys` 和 `windows` 的 feature 划分还不一样。

**对比 C++**：`#include <windows.h>` 一次搞定，不用想模块。

**〔所以这条是 C++ 的优势，要如实记〕**

---

## 4. 结论：Rust

### 4.1 选择的理由（按权重）

| # | 理由 | 权重 |
|---|---|---|
| 1 | **已经实测跑通**——`RESTRICTED TOKEN 创建成功` | 决定性 |
| 2 | **工具链开箱即用**，不需要先激活 VS 环境 | 高 |
| 3 | **slice 接口消除了一整类 Win32 内存错误** | 高 |
| 4 | **同一份代码可扩展到 Linux/macOS**，不用重写 | 高 |
| 5 | 沙箱是安全敏感代码，内存安全不是加分项而是必需 | 高 |
| 6 | 独立 exe 崩了不影响 Node | 中 |

### 4.2 放弃的（C++ 的优势）

| 放弃 | 影响 | 缓解 |
|---|---|---|
| **构建不需要网络** | Rust 要拉 `windows` crate（首次约 30 秒） | 预编译 + vendor 依赖 |
| **首次编译快** | Rust 要编译 `windows` crate（约 20~30 秒） | 只在构建期一次 |
| **模块路径直观** | 要查 API 在哪个 module | 文档里记录用到的每个 API 路径 |
| **团队更熟 C++** | 学习成本 | 代码量小（约 500 行），只需熟悉一次 |

### 4.3 ⚠️ 一个会让结论反转的条件

**如果网络不可用**（比如离线构建环境），Rust 路线会卡住——因为拉不到 `windows` crate。

**〔缓解〕**

```text
cargo vendor   把依赖 vendor 进仓库，之后完全离线
```

**〔我们是否接受〕** 接受。理由：构建机有网络（刚才实测成功拉取），CI 可以缓存。

---

## 5. 实现骨架（约 500 行）

### 5.1 结构

```text
sandbox/
├─ Cargo.toml
└─ src/
   ├─ main.rs        解析 argv，退出码
   ├─ policy.rs      读 policy.json
   ├─ token.rs       创建受限令牌（实测过的部分）
   ├─ acl.rs         deny-write ACE
   ├─ spawn.rs       CreateProcessAsUser + Job Object
   └─ violation.rs   违规事件上报
```

### 5.2 调用约定

```text
jlc-sandbox.exe --policy <policy.json> -- <command...>

policy.json:
{
  "read_scope": "workspace",
  "write_scope": "workspace",
  "workspace": "C:\\dev\\jl",
  "deny_write": ["C:\\Windows", "C:\\Program Files"],
  "network": "allow"
}

退出码:
  0      命令成功
  非 0   命令的退出码
  125    沙箱自身失败（无法创建令牌等）
  126    命令无法执行（权限拒绝——这是我们要的"真拦截"）
```

**〔为什么 126 单独一个码〕** 让调用方能区分"命令自己失败"和"被沙箱拒绝"。

### 5.3 关键实现（已验证的部分）

```rust
// token.rs —— 这段已经实测跑通
pub fn create_restricted_token() -> Result<HANDLE, Error> {
    unsafe {
        let mut proc_token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, &mut proc_token)?;

        let flags = DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED;
        let mut restricted = HANDLE::default();
        CreateRestrictedToken(proc_token, flags, None, None, None, &mut restricted)?;

        CloseHandle(proc_token)?;
        Ok(restricted)
    }
}
```

---

## 6. 落地顺序

| 步 | 内容 | 验收 |
|---|---|---|
| **1** | `token.rs` —— 创建受限令牌 | 与刚才的 probe 一致，能打印 token |
| **2** | `spawn.rs` —— 用令牌 `CreateProcessAsUser` 起命令 | 能跑 `cmd /c echo hi` |
| **3** | 验证拦截 —— 在受限令牌下写 `C:\Windows\test.txt` | **返回 ACCESS_DENIED**（这就是关键时刻） |
| **4** | `policy.rs` + 从 Node 传入策略 | Node 能传工作区路径 |
| **5** | `acl.rs` —— deny-write ACE | 工作区外只读 |
| **6** | `violation.rs` —— 违规上报 | 每次拒绝进审计链 |

**〔第 3 步是分水岭〕** 在那之前只是"能创建令牌"，在那之后才是"真的挡住了"。**建议 1-3 步一起做，做完立刻验证。**

---

## 7. 与现有决策的关系

| 决策 | 影响 |
|---|---|
| **D2 零依赖** | 破了——但只破在 `local/` 之外：沙箱是独立 exe，Node 侧仍零依赖 |
| **D21 分层沙箱** | 这是 S1 的实现选型 |
| **D5 桌面壳** | 无影响（Tauri/Electron 都不关心沙箱语言） |

**〔关于 D2 的准确表述〕** 应该说：

> **Node 运行时零依赖**；沙箱是一个独立 exe，用 Rust 写，不进入 Node 的依赖树。

这比"整个项目零依赖"更准确，也仍然保住了"供应链风险为零"（自己写的代码 + 微软官方 crate）。

---

## 8. 一句话结论

> **用 Rust，因为已经实测跑通、工具链开箱即用、slice 接口消除了一类内存错误、且能复用到 Linux/macOS。**
>
> **但沙箱做成独立 exe 而不是 N-API 插件** —— 这条比语言选择更重要，它让沙箱崩了不拖垮服务、Node 升级不用重编译。

---

## 附录：实测记录

```text
# 环境
rustc 1.95.0 | MSVC 14.44 (VS 2022 Community) | .NET 无（只有 2.0 csc）

# Rust 编译
rustc t.rs -o t.exe            → ✓ 126 KB
cargo build --release (含 windows crate) → ✓ 122.5 KB

# Rust 创建受限令牌（关键验证）
OpenProcessToken 成功
RESTRICTED TOKEN 创建成功 token=HANDLE(0x144)

# C++ 编译
call vcvars64.bat && cl /nologo /O2 t.cpp /Fe:t.exe → ✓ 137.5 KB

# 踩的坑
windows_sys::Win32::Security::OpenProcessToken          ❌ 不存在
windows_sys::Win32::System::Threading::GetCurrentProcessToken ❌ 未导出
windows::Win32::System::Threading::OpenProcessToken    ✅ 正确
```
