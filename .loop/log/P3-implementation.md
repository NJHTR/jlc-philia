# P3 实现日志：私有桌面 / 窗口站

**日期**：阶段二第 7 项
**设计文档**：`.loop/fusion/design/P3.md`
**源码依据**：codex-rs/windows-sandbox-rs/src/desktop.rs（444 行）

---

## 一、实现内容

**文件**：`sandbox/src/desktop.rs`（约 1050 行）

### 1.1 结构（照 codex）

```rust
pub struct PrivateDesktop { handle: HDESK, name: String }
impl Drop for PrivateDesktop { /* CloseDesktop */ }

impl PrivateDesktop {
    pub fn create() -> Result<Self, String>;      // CreateDesktopW + 设 DACL
    pub fn open(name: &str) -> Result<Self, String>;  // 严格校验 + OpenDesktopW
    pub fn startup_name(&self) -> String;         // "winsta0\<name>"
}
```

### 1.2 ★★★ 名字校验：三重（照 codex + 我方放宽）

```rust
① 必须以 JlcSandboxDesktop- 开头     ← 防打开 Default / 别人的桌面
② nonce 非空且 ≤ 64 字符
③ nonce 全部是十六进制字符或 '-'     ← 防注入（路径分隔符/转义符）
```

**〔为什么要校验〕**
若不校验，被污染的名字（如 `JlcSandboxDesktop-..\..\Default`）
会让沙箱**跑在用户桌面上** —— 隔离完全失效。

**〔我方相对 codex 的修改（必须记录）〕**
- codex：`nonce.len() <= 32`，只允许 hex
- 我方：`nonce.len() <= 64`，允许 hex + `'-'`
- 理由：我方在名字里加了 unix 时间戳前缀（便于诊断），格式 `JlcSandboxDesktop-<secs>-<u128hex>`
- **安全性未削弱**：十六进制 + `-` 字符集里没有路径分隔符或转义符

### 1.3 ★★ 桌面 DACL：只授 logonSid

```rust
SetEntriesInAclW([EXPLICIT_ACCESS {
    grfAccessPermissions: DESKTOP_ALL_ACCESS,
    grfAccessMode: GRANT_ACCESS,
    grfInheritance: 0,           // 桌面无子对象
    Trustee: logonSid,           // ★ 只授 logonSid
}], None /* 覆盖式 */, &mut new_dacl);
SetSecurityInfo(handle, SE_WINDOW_OBJECT /* 不是 FILE */, DACL, ..., new_dacl, ...);
```

**〔与文件 ACL 的策略差异〕**

| 对象 | SID 组合 |
|---|---|
| 文件/目录 | logonSid + Everyone + capability SID |
| **桌面** | **只有 logonSid** |

**〔为什么桌面不需要 Everyone〕**
沙箱进程一定在那个登录会话里 → logonSid 足够。
（而文件 ACL 用 Everyone 是为了兜住「当前用户是不是组成员」的不确定性。）

### 1.4 ★ 参与者访问权限

```rust
pub const DESKTOP_PARTICIPANT_ACCESS: u32 =
    DESKTOP_ALL_ACCESS & !(DESKTOP_WRITE_DAC | DESKTOP_WRITE_OWNER | DESKTOP_DELETE);
```

**〔为什么打开时不给这三个〕**
- `WRITE_DAC` —— 能改桌面 ACL（提权）
- `WRITE_OWNER` —— 能改所有者（提权）
- `DELETE` —— 能删桌面（破坏隔离）

---

## 二、★★★ 实测推翻了我设计里的一处「简化」

### 2.1 我在 P3 设计里写的

> 「缓存只存**名字**，句柄由调用方按需 `open`。
> **这是有意的差异**：避免 static 持有句柄导致的关闭时机问题。」

### 2.2 实测（`probe_desktop_lifecycle`）

```text
[1] 创建后**持有句柄**，再按名字 open
    ✓ open 成功（持有期间可打开）

[2] ★ 关闭**最后一个句柄**后再 open
    ✗ open 失败: 系统找不到指定的文件。 (0x80070002) (err=2)
      ⇒ ★★★ 桌面对象**随最后句柄关闭而销毁**
      ⇒ 缓存**必须持有句柄**，只存名字是错的（codex 正是这样做的）

[3] 对照：建桌面但**不设 DACL**，持有句柄后 open
    ✓ open 成功（默认 DACL 也允许自己）
```

### 2.3 结论

**桌面对象随最后一个句柄关闭而销毁。**

→ 若缓存只存名字，`PrivateDesktop::create()` 返回后句柄立刻 Drop，
  桌面对象消失，后续 `open` 全部失败。

**→ 我的设计是错的。codex 存 `PrivateDesktop`（持有句柄）正是为了保活。**

**修正**：
```rust
static SHARED_DESKTOPS: OnceLock<Mutex<HashMap<(String, DesktopPolicy), PrivateDesktop>>> = ...;
```

**〔这条修正的价值〕**
它回答了一个非显然的问题：「为什么 codex 的缓存存对象而不是名字？」
我原本以为是「资源管理风格」，实测证明是**语义必需**。

---

## 三、测试（27 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| 名字校验 | 11 | 合法、缺前缀、codex 前缀、空 nonce、相似前缀、**路径注入 ×6**、超长、正好最大、大写 hex、非 hex 字母 |
| 生成的名字 | 3 | 通过自己的校验、两次不同、含时间戳 |
| startup_name | 1 | `winsta0\` 前缀 |
| 真实创建 | 3 | 持有期间可 open、**关闭后不可 open**、非法名字在系统调用前被拒 |
| 缓存 | 4 | 同策略复用、**缓存的名字真的可打开**、清空后销毁、不同 SID 不同 |
| 策略 | 3 | 哈希跨插入顺序稳定、不同 capability SID 不同、**None ≠ Some(空)** |
| 常量 | 4 | 参与者排除危险位、保留必要位、ALL 含 WRITE_DAC |

### 3.1 ★ 两处测试修正（都由失败驱动）

**① `create_then_open_by_name` → `create_then_open_by_name_while_held`**

原测试：create → `drop` → open → 期望成功。**实测失败**（err=2）。
根因：桌面随最后句柄关闭而销毁。
修正为「持有句柄期间 open」。

**② 补 `opening_after_last_handle_closed_fails`**

钉住「关闭后不可打开」这个语义 —— 它是「缓存必须持句柄」的根因证据。

### 3.2 ★★ 并发不稳定（已修）

**现象**：`clearing_cache_destroys_desktops` 的「清空前应可打开」**偶发失败**。

**根因**：`SHARED_DESKTOPS` 是**全局 static**，而 `cargo test` 默认**并行**。
四个缓存相关测试互相 `clear_desktop_cache()` → 把对方的桌面销毁。

**修正**：加一把 `CACHE_TEST_LOCK` 把这四个测试串行化。

**验证**：连跑 5 次 → 每次都 `27 passed / 0 failed`。

---

## 四、破坏验证（`break-test-p3.cjs`）

**6 场景全部断言失败 + 无害改动通过 + 文件完整性通过**

| # | 破坏 | 抓到者 |
|---|---|---|
| ① | 名字校验不检查前缀 | 8 个测试 |
| ② | 不校验十六进制（允许路径注入） | 3 个测试 |
| ③ | `PARTICIPANT_ACCESS` 包含 DELETE | `participant_access_excludes_dangerous_bits` |
| ④ | `PARTICIPANT_ACCESS` 包含 WRITE_DAC | 同上 |
| ⑤ | `ALL_ACCESS` 去掉 WRITE_DAC 位 | 8 个测试 |
| **⑥** | **缓存只存名字（实测推翻的方案）** | **`cached_desktop_is_actually_usable` + `clearing_cache_destroys_desktops`** |
| ⑦ | 只改注释 | ✅ 不误报 |

### 4.1 ★★★ 场景⑥ 一开始没被抓到 → 补了测试

**第一版**：`shared_desktop_name_reuses_same_policy` 只验证「两次调用返回同一名字」。
→ 缓存只存名字时，名字仍然相同 → **测试通过** → 缺口。

**〔缺口本质〕**
名字相同 ≠ 桌面可用。

**补的测试**：`cached_desktop_is_actually_usable`
```rust
let name = shared_desktop_name(...)?;
let opened = PrivateDesktop::open(&name);   // ★ 必须真的能打开
assert!(opened.is_ok());
```

**→ 补完后场景⑥ 立即被抓到。**

### 4.2 ★★ 一个删除而非硬造的场景

**原场景⑦**：`read_roots` 的 `None` 与 `Some(空)` 不区分。

**无法构造「能编译但断言失败」的破坏**：
该属性由 `Option` 的 `PartialEq` 在**类型层面**保证。
改类型 → 测试自己的 `a.read_roots = None;` 编译不过 → **编译错误，不是断言失败**。

**→ 与 I1 的 `PASSWORD_LEN` 是同一类陷阱：测试自己使用了被测类型。**

**处置**：删除该场景，如实记录限制，靠文档+注释防回归。

---

## 五、构建产物检查

```text
[1] build --release    exit 0
[2] jlc-sandbox.exe (226 KB)
    probe_desktop_lifecycle.exe (121 KB)
    probe_desktop.exe (115 KB)
[3] --recon: exit=0, 612 字节
[4] lib 单测 130 passed（A10:10+A11:9+A12:18+A6:20+A9:11+I1:29+I1win:6+P3:27）
    no_reparse 集成 6 passed
    acl_mutex 集成 5 passed（首跑偶发失败，重跑 3 次稳定）
```

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| 私有桌面上**实际跑 node/pwsh** | `probe_desktop` 只测了 `cmd /c echo`；真实工具未测 |
| 私有桌面下的**剪贴板隔离**是否真的生效 | 未测（需两个进程交互） |
| 跨**会话**（不同登录用户）的桌面隔离 | 本机单用户，未测 |
| `DESKTOP_PARTICIPANT_ACCESS` 是否足够让沙箱进程正常跑 | 只测了 open 成功，未测完整进程启动 |
| 桌面对象残留（进程退出后多久被回收） | 未测 |

**〔最重要的遗留〕**
**私有桌面下能否运行真实命令（node/pwsh）仍未验证。**
设计文档 §8.4 已记录这一项，必须在 P4 或集成测试阶段补测。
