# `SetErrorMode` 实现（第 81 项）

**日期**：阶段二第 81 项
**来源缺口**：`SetErrorMode` **未实现** —— 我方只有注释（`ipc_pipe.rs:1554-1580`），代码里没有
**源码依据**：**codex `elevated/runner_client.rs`**
- `:45`（`use windows_sys::Win32::System::Diagnostics::Debug::SetErrorMode`）
- **`:59`**（`const RUNNER_ERROR_MODE_FLAGS: u32 = 0x0001 | 0x0002;`）
- **`:416`**（`let previous_error_mode = SetErrorMode(RUNNER_ERROR_MODE_FLAGS);`）
- **`:439`**（注释：`// Preserve the failure code before SetErrorMode can overwrite it.`）
- `:441`（`let spawn_error = (spawn_res == 0).then(|| GetLastError());`）
- **`:442`**（`SetErrorMode(previous_error_mode);`）

---

## 一、★★★★★ 缺口的确切形态

**〔我方现状（修复前）〕**
`ipc_pipe.rs:1554-1580` 有**完整注释**，逐条说明了三个细节：
1. `si.cb` 必须设为结构体大小
2. **`spawn_error` 必须在 `SetErrorMode` 之前取**
3. `cmdline_vec` 必须是 `mut` + `as_mut_ptr()`

**〔★★★★★ 但 `spawn_helper` 的实现（`:1581+`）**没有** `SetErrorMode` 调用。〕**

**→ 这是典型的「注释写了但代码没写」。**

---

## 二、★★★★★ `SetErrorMode` 的作用与必要性

### 2.1 常量

| 常量 | 值 | 作用 |
|---|---|---|
| `SEM_FAILCRITICALERRORS` | **`0x0001`** | **不弹「严重错误」对话框** |
| `SEM_NOGPFAULTERRORBOX` | **`0x0002`** | **不弹「一般保护错误」对话框** |
| `HELPER_ERROR_MODE` | **`0x0003`** | 两者组合 |

**〔★★★★ 为什么后台进程必须设〕**
若不设 → `CreateProcessWithLogonW` 失败时系统可能弹出对话框 →
**后台进程卡住等人点「确定」** → 整个沙箱启动挂死。

### 2.2 ★★★★★ 必须「先取错误码、再恢复」

```rust
let previous = SetErrorMode(HELPER_ERROR_MODE);
let spawn_res = CreateProcessWithLogonW(...);
let spawn_error = (spawn_res == 0).then(|| GetLastError());   // ★ 先读
SetErrorMode(previous);                                        // ★ 再恢复
```

**〔★★★★★ 为什么顺序不能反〕**
`GetLastError` 是**线程局部**的，**任何**后续 API 调用都会覆盖它 →
若先 `SetErrorMode` 再 `GetLastError` → **读到的是 `SetErrorMode` 的错误码** →
报给调用方一个**完全无关**的错误（例如把「找不到文件」报成「参数无效」）。

### 2.3 ★★★★ 成功也要恢复

**〔为什么〕** 否则**污染进程内后续的启动**（如主程序自己的其它 `CreateProcess`）。

---

## 三、★★★★★ 实现设计：把顺序抽成纯函数

### 3.1 为什么必须抽

**〔★★★★★ 真实 `SetErrorMode` 不能直接测〕**
它改变**进程全局**状态 → 在测试里调用会**污染其它测试**。

**〔★★★★ → 把「先取错误码、再恢复」这个顺序抽象成纯函数，用回调注入。〕**

```rust
pub fn capture_spawn_error(
    is_failure: bool,
    read_last_error: impl FnOnce() -> u32,
    restore: impl FnOnce(),
) -> Option<u32> {
    if !is_failure {
        restore();          /* ★ 成功也要恢复 */
        return None;
    }
    let code = read_last_error();   /* ★ 先读 */
    restore();                      /* ★ 再恢复 */
    Some(code)
}
```

**〔★★★★ 这是本项目第 6 次用「把不可观测的逻辑抽成可测纯函数」。〕**

### 3.2 ★★★★★ 关键：错误码为 0 也要如实返回

**〔★★★★ 为什么〕**
`GetLastError` 返回 0 意味着「上一次调用没设置错误」→
在**失败**路径上拿到 0 → 说明错误码**没被正确捕获** →
仍需如实返回 `Some(0)` → 调用方据此判断「失败但无错误码」。

---

## 四、★★★ 一个 feature 依赖

**〔现象〕**
```
error[E0432]: unresolved import `windows::Win32::System::Diagnostics::Debug`
note: found an item that was configured out
   = the item is gated behind the `Win32_System_Diagnostics_Debug` feature
```

**〔★★★ 根因〕** `SetErrorMode` 在 `Win32::System::Diagnostics::Debug` 模块里，
需要 `Win32_System_Diagnostics_Debug` feature。

**〔★★★★ 修法〕** `sandbox/Cargo.toml` 的 features 列表里加：
```toml
"Win32_System_Diagnostics_Debug",
```

**〔★★ 注意：windows crate 的 `SetErrorMode` 用 `THREAD_ERROR_MODE`（newtype），不是 `u32`〕**
—— 与之前 `JOB_OBJECT_LIMIT` 的坑相同。

---

## 五、测试（1,145 个，新增 6 个）

| 测试 | 覆盖 |
|---|---|
| **`error_mode_constants_match_codex`** | ★★★★★ **`0x0001` / `0x0002` / `0x0003` 精确** |
| **`error_mode_constants_agree_with_windows_crate`** | ★★★★ **与 windows crate 数值一致** |
| **★★★★★ `capture_spawn_error_reads_before_restore`** | **事件序列验证顺序** |
| **★★★★ `capture_spawn_error_restores_on_success`** | **成功也恢复 + 不读错误码** |
| `capture_spawn_error_propagates_zero_code` | 错误码 0 也如实返回 |
| `capture_spawn_error_restore_called_exactly_once` | restore 恰好一次 |

### 5.1 ★★★★★ 最关键的测试：事件序列

```rust
let log = RefCell::new(Vec::<&str>::new());

let r = capture_spawn_error(
    true,
    || { log.borrow_mut().push("read"); 1234 },
    || { log.borrow_mut().push("restore"); },
);

assert_eq!(r, Some(1234));
assert_eq!(*log.borrow(), vec!["read", "restore"],
    "★★★★★ 必须先 read 再 restore（否则读到 restore 的错误码）");
```

**〔★★★★ 用「事件序列」而不是「返回值」验证顺序 —— 因为返回值在两种顺序下都是 1234。〕**

---

## 六、破坏验证（`break-test-setem.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **`SEM_FAILCRITICALERRORS` 常量错** | 捕获 |
| **②** | **`SEM_NOGPFAULTERRORBOX` 常量错** | 捕获 |
| **③** | **`HELPER_ERROR_MODE` 组合错** | 捕获 |
| **④** | **★★★★★ `restore` 在 `read` 之前**（经典 bug） | 捕获 |
| **⑤** | **成功路径不恢复** | 捕获 |
| **⑥** | **`restore` 调用两次** | 捕获 |
| ⑦ | 只改注释 | 不误报 |

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 真实 `SetErrorMode` 调用未测** | ⚠️ 改变进程全局状态 → **不适合在单测里执行** |
| **★★★ `spawn_helper` 成功路径仍不可测** | ⚠️ 需明文密码（同前） |

### 7.1 ★★★★★ 如实标注

**〔做到〕**
- 常量（`0x0001` / `0x0002` / `0x0003`）+ 与 windows crate 一致性验证
- `capture_spawn_error` 纯函数（顺序保证）
- **`spawn_helper` 里真的调用 `SetErrorMode`**（设置 + 恢复）
- 6 个测试 + 6 个破坏场景

**〔★★★★ 没做〕**
**真实 `SetErrorMode` 的运行时效果验证** ——
因为它改变**进程全局**状态，在单测里执行会污染其它测试。

**〔★★★ 但**调用本身**已经写进 `spawn_helper` → 走真实启动路径时会执行。〕**

---

## 八、下一步

**剩余 INCONCLUSIVE 4 个（全部环境限制）：**
- `G5-elevated`（需 Elevated）
- `G8-fqdn-env`（需域）
- `IPC-client-dacl`（需两个用户）
- `IPC-client-spawn-success`（需明文密码）

**〔★★★★ 代码层可修的缺口已全部处理完。〕**

**→ 下一步：更新融合设计文档到 v1.1（反映第 79-81 项的进展 + 修正 codex WFP 的错误引用）。**
