# IPC-client 第六阶段实现日志：收尾（`wait_exit`）

**日期**：阶段二第 64 项（**接线项**）
**来源缺口**：IPC-client（第六阶段：收尾 / 等退出）
**源码依据**：`codex-rs/windows-sandbox-rs/src/lib.rs`
- **`:605-609`**（`enum WaitOutcome { Exited, TimedOut, Cancelled }`）
- **`:611-623`**（`wait_for_process` 无取消令牌分支）
  - **`:617`**（`timeout_ms.map(|ms| ms as u32).unwrap_or(INFINITE)`）
  - **`:618`**（`WaitForSingleObject(process, timeout)`）
  - **`:619`**（★ `res == 0x0000_0102` → `TimedOut`）
- **`:874-882`**（取退出码）：
  - `:875-876`（`timed_out` / `cancelled`）
  - **`:878`**（★ `if !timed_out && !cancelled { GetExitCodeProcess(...) }`）

---

## 一、★★★★★ 本项发现的**真实架构缺口**

**〔`IpcSession` 原本只有 `helper_pid`，没有进程句柄〕**
`WaitForSingleObject` 需要 `hProcess` → **必须扩展 `IpcSession`**。

### ★★★★★ 为什么「PID 不够」

**〔核心〕PID 会被复用。**
进程退出后，PID 可能被**别的进程**占用 →
`WaitForSingleObject` / PID 校验会**误判**。

**〔★★★★ 持有句柄 = 内核不会复用该 PID 直到句柄关闭。〕**

**〔★ 这是第三阶段（`SpawnedHelper`）已记录的同一原则 —— 本项把它落实到了会话上。〕**

---

## 二、★★★★★ 三个照抄 codex 的关键设计

### 2.1 `WAIT_TIMEOUT`（`0x0000_0102`）是**唯一**需要特殊处理的返回值

```rust
if res == WAIT_TIMEOUT { return Ok(None); }
if res == WAIT_FAILED  { return Err(...); }
```

**〔★★★ 若把其它非零值也当超时 → 误判〕**
- `WAIT_OBJECT_0`（0）→ 已退出
- `WAIT_ABANDONED`（`0x80`）→ 进程对象不会 abandoned → 理论上不出现；若出现仍说明「等到了」→ 当作已退出
- **`WAIT_FAILED`（`0xFFFF_FFFF`）→ 真错误**

### 2.2 ★★★★★ 超时后**不该**取退出码（照 codex `:878`）

**〔为什么〕**
进程还在运行 → `GetExitCodeProcess` 会返回 **`STILL_ACTIVE`（259）** →
那是**伪退出码** → 若当真实退出码用 → **调用方误以为正常退出**。

**〔★ 这条是本阶段最重要的安全属性〕**
若把 259 当退出码 → **沙箱的退出状态判断完全错误**。

### 2.3 `INFINITE` 的语义

`timeout_ms = None` → 传 `INFINITE`（`0xFFFF_FFFF`）→ 永久等待。

**〔★★ 注意：`INFINITE` 与 `WAIT_FAILED` 数值相同，但语义完全不同〕**
`INFINITE` 是**入参**（超时值），`WAIT_FAILED` 是**返回值**。
二者数值相同是 Win32 的历史设计，不能混用。

---

## 三、★★★ 一个类型发现：`WaitForSingleObject` 返回 `WAIT_EVENT`

**〔现象〕**
```text
error: expected `WAIT_EVENT`, found `u32`
```

**〔根因〕** `windows` crate 0.58 的 `WaitForSingleObject` 返回 `WAIT_EVENT`（不是 `u32`）→
我自定义的 `u32` 常量**不能直接比较**。

**〔修法〕**
- **比较**时用 `windows::Win32::Foundation::WAIT_TIMEOUT` / `WAIT_FAILED`（也是 `WAIT_EVENT`）
- **我方自定义的 u32 常量保留**（用于文档 + 数值断言）

**〔★★★★ 并且补了一条测试确保两者数值一致〕**
```rust
assert_eq!(WAIT_TIMEOUT, windows::Win32::Foundation::WAIT_TIMEOUT.0 as u32);
```
**→ 若文档常量与行为不符，测试会抓到。**

---

## 四、测试（1045 个，新增 6 个）

| 测试 | 覆盖 |
|---|---|
| **`wait_constants_match_codex`** | `INFINITE=0xFFFFFFFF` / `WAIT_TIMEOUT=0x102` / 数值相同但语义不同 |
| **`wait_constants_agree_with_windows_crate`** | ★★★★ **我方常量与 windows crate 数值一致** |
| **`wait_exit_errors_without_process_handle`** | ★★★★ **无句柄 → 明确报错**（不能假装成功） |
| **★★★★★ `real_wait_exit_returns_exit_code`** | **真实子进程 → 返回真实退出码 7** |
| **★★★★★ `real_wait_exit_times_out_for_long_process`** | **进程仍在跑 → `Ok(None)`，不能返回 259** |
| **★★★ `real_wait_exit_infinite_waits_for_completion`** | `None` → `INFINITE` → 等到退出，码 3 |

### 4.1 ★★★★★ 最关键的测试：超时必须返回 `Ok(None)`

```rust
let res = sess.wait_exit(Some(80));   // 进程要跑 10 秒
match res {
    Ok(None) => { /* ★ 期望：超时 */ }
    Ok(Some(code)) => panic!(
        "★★★★★ 进程仍在跑 -> 不该返回退出码（拿到 {code}，可能就是 STILL_ACTIVE=259）"
    ),
    ...
}
```

**〔★★ 测试的构造方式〕**
用 `CreateProcessW` 起 `cmd.exe /c timeout /t 10` →
**绕开 `spawn_helper` 需密码的限制**，但仍使用真实进程句柄。

**〔★★★★ 这是一个重要的测试技巧〕**
`spawn_helper` 成功路径不可测（需密码），
但 **`wait_exit` 的逻辑只依赖「进程句柄」** →
用 `CreateProcessW` 就能造出真实句柄 → **完整测试 `wait_exit`**。

---

## 五、★★★ 一次设计简化

**〔草稿的设计〕**
让 `RealSpawner` 持有 `SpawnedHelper`，再从中「取出」`process` →
需要写一个 `into_parts` 用 `ManuallyDrop` + `ptr::read`。

**〔★★★★ 更简单的设计〕**
`RealSpawner` **直接持有** `process: Option<OwnedHandle>` / `thread: Option<OwnedHandle>` / `pid: u32`：
- `take_process()` → `self.process.take()`
- `terminate()` → 直接用 `self.process`

**〔★ 同时给 `SpawnedHelper` 加了 `into_parts(self) -> (OwnedHandle, OwnedHandle, u32)`〕**
因为 `SpawnedHelper` **没有 `Drop`**，字段可以直接移动 →
不需要 `ManuallyDrop` / `ptr::read`。

**〔★★ 教训：先看类型有没有 `Drop` 实现 —— 没有的话字段可以直接移出，不必用 `ManuallyDrop`。〕**

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 业务闭环未实现** | ⚠️ 「启 helper → 发请求 → 读 ready → 循环收发 → 等退出」这条**完整业务流程**未串起来 |
| **★★★ 取消令牌（`CancellationToken`）未实现** | ⚠️ codex 有 `:626-646` 的 50ms 分片 + 取消检查；我方只做无取消分支 |
| **★★★ `IpcSession` 无生产调用方** | ⚠️ 同前五阶段 |
| **★★ 协议版本校验未接入** | ⚠️ `ipc_framed::check_version` 有，但 `recv` 没调它 |

### 6.1 ★★★★★ 如实标注的状态

**IPC-client 已完成六个阶段：**

| 阶段 | 状态 |
|---|---|
| ① 服务端管道 | ✅ 第 58 项 |
| ② 客户端连接 | ✅ 第 59 项 |
| ③ 进程启动 | ✅ 第 61 项 |
| ④ 完整编排 | ✅ 第 62 项 |
| ⑤ 收发帧 | ✅ 第 63 项 |
| **⑥ 收尾（`wait_exit`）** | ✅ **本项** |
| ⑦ 业务闭环 | ❌ **未做** |

**〔★★★★ 六个阶段完成 = IPC-client 的**基础原语**全部就绪。〕**
但**业务闭环**（谁在什么时候调用它们）仍未实现。

---

## 七、下一步

**第七阶段（业务闭环）：**
```rust
/// 一次完整的 helper 交互。
pub fn run_helper_session(
    spawner: &mut dyn HelperSpawner,
    allowed_sid: &str,
    request: &ParentCommand,
    expect_ready: impl Fn(&RunnerEvent) -> bool,
    deadline: Instant,
) -> Result<ExitPayload, ...>
```

**〔★ 顺序〕**
1. `orchestrate` → 会话
2. `session.send(&SpawnRequest)` → 发请求
3. `session.recv(deadline)` → 读 `SpawnReady`
4. 循环收发（业务消息）
5. `session.wait_exit(...)` → 等退出
6. 返回 `ExitPayload`

**〔★★ 可测性〕** 用 mock spawner（真连管道）+ 本进程内线程模拟 helper 端收发 → **全链路可测**。

**→ 下一步：第七阶段（业务闭环）。**
