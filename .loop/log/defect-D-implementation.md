# 缺陷 D 修复日志：`PeekBackend` 返回 `Err(String)` → `Err(PeekError)`

**日期**：阶段二第 68 项
**来源缺口**：**缺陷 D** —— IPC-client-8 实测发现的**接口级缺陷**
**源码依据**：`codex-rs/windows-sandbox-rs/src/framed_io.rs`
- **`:66`**（`return Err(io::Error::last_os_error());` —— **保留错误码**）
- `:56-64`（`PeekNamedPipe` 的参数）

---

## 一、★★★★★ 缺陷 D 的确切形态

### 1.1 接口

```rust
fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), String>;
```

**〔★★★★ 问题〕**
`PeekNamedPipe` 的失败**有明确的 Win32 错误码**（109 = `ERROR_BROKEN_PIPE`），
但接口把它**压成了 `String`**。

### 1.2 由此导致的**两处脆弱代码**

**① `handshake` 里的字符串匹配**
```rust
SessionIoError::Peek(ref msg)
    if msg.contains(&ERROR_BROKEN_PIPE.to_string())
        || msg.to_lowercase().contains("broken pipe") => ClosedBeforeReady
```

**〔★★★★★ 两个具体缺陷〕**
- **依赖错误信息的措辞** → 若格式变了 → **分类静默失效**
- **`contains("109")` 会误匹配** → 例如 `1109` / `2109` / `1090` → **把环境问题当成对端崩溃**

**② `read_frame_when_ready` 里的字符串前缀匹配**
```rust
if e.starts_with("帧声明长度") { BadFrame } else { Peek }
```

**〔★★★★ 同样脆弱〕** 措辞变了 → **帧头非法被当成窥视失败** →
调用方误以为「环境问题可重试」。

---

## 二、★★★★★ codex 的做法（`framed_io.rs:66`）

```rust
if ok == 0 {
    return Err(io::Error::last_os_error());   // ← 保留 OS 错误码
}
```

**〔★★★★ 结论〕必须保留**
**错误码**，用**类型**区分原因，而不是字符串。**

---

## 三、实现

### 3.1 新增 `PeekError`

```rust
pub const ERROR_BROKEN_PIPE: u32 = 109;

pub enum PeekError {
    Win32(u32),        // ★ 真实 OS 错误码
    Other(String),     // mock / 非 OS 原因
}

impl PeekError {
    pub fn is_broken_pipe(&self) -> bool {
        matches!(self, Self::Win32(code) if *code == ERROR_BROKEN_PIPE)
    }
    pub fn win32_code(&self) -> Option<u32> { ... }
    pub fn explain(&self) -> String { ... }
}
```

**〔★★ 为什么保留 `Other(String)`〕**
mock backend 没有真实 Win32 码 → 需要一个「非 OS 原因」的变体，
否则测试无法造各种失败场景。

**〔★★★★ 关键：`Other` 变体 `is_broken_pipe()` 恒为 false〕**
即使字符串里含 `"109"` → **类型优先于内容** → 不会误判。

### 3.2 新增 `WaitError`

```rust
pub enum WaitError {
    Peek(PeekError),      // 窥视失败（环境问题）
    BadFrame(String),     // 帧头非法（协议问题）
}
```

**〔★★★★ 为什么需要〕**
`wait_for_complete_frame` 有两个不同失败来源 →
合并成 `String` 会**丢失「是哪种」** → 调用方无法区分环境问题与协议问题。

### 3.3 接口改造一览

| 位置 | 改前 | 改后 |
|---|---|---|
| `PeekBackend::peek` | `Result<(u32,u32), String>` | `Result<(u32,u32), PeekError>` |
| `PipePeekBackend::peek` | `Err(format!("...Win32 {}", e.0))` | **`Err(PeekError::Win32(e.0))`** |
| `wait_for_complete_frame` | `Result<WaitOutcome, String>` | `Result<WaitOutcome, WaitError>` |
| `ReadReadyError::Peek` | `Peek(String)` | **`Peek(PeekError)`** |
| `SessionIoError::Peek` | `Peek(String)` | **`Peek(PeekError)`** |

### 3.4 ★★★★★ 两处脆弱代码的修复

**① `handshake`**
```rust
// 修复前
SessionIoError::Peek(ref msg) if msg.contains(&ERROR_BROKEN_PIPE.to_string()) || ... => ...

// ★ 修复后
SessionIoError::Peek(ref e) if e.is_broken_pipe() => ClosedBeforeReady
```

**② `read_frame_when_ready`**
```rust
// 修复前
if e.starts_with("帧声明长度") { BadFrame } else { Peek }

// ★ 修复后
return match e {
    WaitError::BadFrame(s) => Err(ReadReadyError::BadFrame(s)),
    WaitError::Peek(e) => Err(ReadReadyError::Peek(e)),
};
```

---

## 四、测试（1075 个，新增 10 个）

| 测试 | 覆盖 |
|---|---|
| `peek_error_broken_pipe_constant_is_109` | ★ **109 必须精确** |
| **`peek_error_broken_pipe_detected`** | **`Win32(109)` → `is_broken_pipe()`** |
| **★★★★★ `peek_error_other_win32_codes_are_not_broken_pipe`** | **1109/2109/1090/995/1168 都不算** |
| **★★★★ `peek_error_other_variant_is_not_broken_pipe`** | **`Other("Win32 109")` 不算（类型优先于内容）** |
| `peek_error_explanations_distinguish_broken_pipe` | broken pipe 解释点明「关闭」 |
| `peek_error_display_matches_explain` | `Display` 与 `explain` 一致 |
| `peek_error_from_u32` | `From<u32>` 便于 `?` |
| **★★★★★ `wait_error_distinguishes_peek_from_bad_frame`** | **类型级区分** |
| `wait_error_from_peek_error` | `From<PeekError>` 让 `?` 可用 |
| **★★★★★ `read_frame_when_ready_classifies_by_type_not_string`** | **超长帧 → `BadFrame`（不是 `Peek`）** |

### 4.1 ★★★★★ 最关键的测试：误匹配防护

```rust
for code in [0u32, 1, 5, 232, 1109, 2109, 1090, 995, 1168] {
    let e = PeekError::Win32(code);
    assert!(!e.is_broken_pipe(), "★★★★★ Win32 {code} 不该算 broken pipe");
}
```

**〔★★★★★ 这正是缺陷 D 的核心问题〕**
旧的 `msg.contains("109")` 会**误匹配** `1109` / `2109` / `1090` →
**把环境问题当成对端崩溃** → 调用方**不重试** → 一次偶发故障就永久失败。

---

## 五、破坏验证（`break-test-ipcd.cjs`）

**〔★★ 本项破坏验证是**双文件**的（`ipc_framed.rs` + `ipc_pipe.rs`）→ 两个备份映射。〕**

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **`ERROR_BROKEN_PIPE` 常量错** | 捕获 |
| **②** | **`is_broken_pipe` 恒 true** | 捕获 |
| **③** | **`is_broken_pipe` 匹配任意 Win32 码** | 捕获 |
| **④** | **`handshake` 不再映射 broken pipe** | 捕获 |
| **⑤** | **`WaitError` 分类对调** | 捕获 |
| ⑥ | `PipePeekBackend` 丢掉错误码 | 不可观测（需真实管道故障） |
| ⑦ | 只改注释 | 不误报 |

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★ `PipePeekBackend` 返回 `Win32` 这个路径未测** | ⚠️ 需真实的 `PeekNamedPipe` 失败（如对端关闭）→ 场景 ⑥ 不可观测 |
| **★★★ 取消令牌未实现** | ⚠️ codex `:626-646` |
| **★★★ 全链路无生产调用方** | ⚠️ 同前 |

### 6.1 ★★★★ 如实标注

**〔场景 ⑥ 不可观测〕**
把 `PeekError::Win32(e.0)` 改成 `PeekError::Other(...)` →
**测试仍全过**。

**〔★★ 原因〕** 现有测试里没有**真实的 `PeekNamedPipe` 失败**场景
（`close_after_read` 场景走的是 `handshake` → `recv` → 真实管道，
但那条路径的**断言在 `ipc_pipe` 里**，不在 `ipc_framed` 的 `PipePeekBackend` 测试里）。

**〔★★★★ 这是一个真实的覆盖缺口 → 如实记录。〕**

---

## 七、下一步

**```PipePeekBackend``` 的真实失败路径值得补测**（缺陷 D 的最后一块）：

```rust
#[test]
fn pipe_peek_backend_returns_win32_broken_pipe() {
    // 创建一个管道 -> 关闭写端 -> peek -> 应得到 PeekError::Win32(109)
}
```

**〔★ 这能覆盖场景 ⑥，让缺陷 D 的修复完整可验证。〕**

**→ 下一步：补这个测试。**
