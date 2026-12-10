# IPC-client 第九阶段实现日志：修复缺陷 C（`connect_pipe` 无超时）

**日期**：阶段二第 67 项
**来源缺口**：IPC-client-8 发现的**缺陷 C** —— `connect_pipe` 无超时（真实可用性缺陷）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs`
- **`:238-349`**（`connect_pipe_with_timeout` —— 完整的超时实现）
- **`:245-246`**（两个 `mpsc::sync_channel`）
- **`:251-281`**（子线程：`DuplicateHandle(GetCurrentThread())` → 阻塞 connect）
- **`:275`**（★ **在阻塞前发布线程句柄**）
- **`:287`**（`recv_timeout(RUNNER_PIPE_CONNECT_TIMEOUT)`）
- **`:295-301`**（★ 超时后**先试已完成**）
- **`:303-331`**（`CancelSynchronousIo` + `ERROR_NOT_FOUND` 竞态处理）
- **`:306`**（`if err != ERROR_NOT_FOUND`）
- **`:324-326`**（★ **超时路径不 join 子线程**）

---

## 一、★★★★★ 缺陷 C 的确切形态

**〔原实现〕**
```rust
let ok = unsafe { ConnectNamedPipe(h, None) };   // ← 无超时，永久阻塞
```

**〔实测〕** `orchestrate` 在测试场景下**挂起 >120 秒**。

**〔★★★★ 生产影响〕**
若 helper 没连上管道 → **整个沙箱永久挂起**。

---

## 二、★★★★★ codex 的解法：子线程 + `CancelSynchronousIo`

```rust
// :251-281 子线程
thread::Builder::new().spawn(move || {
    let mut thread_handle = null_mut();
    DuplicateHandle(GetCurrentProcess(), GetCurrentThread(), ..., &mut thread_handle, ...);
    // ★ :275 在阻塞前发布句柄
    let _ = thread_handle_tx.send(Ok(thread_handle));
    let result = connect_pipe(h_pipe.raw(), expected_runner_pid);   // 阻塞
    let _ = connect_result_tx.send(result);
});

// :287 主线程带超时等
match connect_result_rx.recv_timeout(RUNNER_PIPE_CONNECT_TIMEOUT) {
    Ok(r) => r,
    Err(Timeout) => {
        // :295-301 ★ 先试已完成（竞态）
        if let Some(r) = try_take_completed(...)? { r }
        else {
            // :303 取消那个线程的阻塞 IO
            CancelSynchronousIo(thread_handle);
        }
    }
}
```

### ★★★★★ 三个关键设计（逐条照抄）

**① 必须用子线程**
`CancelSynchronousIo` **只能取消其它线程**的同步 IO →
在当前线程调用等于取消自己（无效）。

**② ★★★★ 必须在阻塞 connect **之前**发布线程句柄**（`:275`）

**〔为什么顺序不能反〕**
一旦进入阻塞的 `ConnectNamedPipe`，子线程**无法再发送任何东西** →
父线程必须先拿到句柄，才能在超时时取消它。

**③ ★★★★ 超时路径**不 join** 子线程**（`:324-326`）

**〔为什么〕**
子线程仍阻塞在 `ConnectNamedPipe` →
若在清理路径上 join → **再永久等待一次**。
**父线程返回后关闭管道句柄 → 阻塞的 connect 会自行退出。**

---

## 三、★★★ 一个竞态处理（`:295-301` / `:303-331`）

**〔场景〕超时与完成**同时**发生**

1. 主线程 `recv_timeout` 超时
2. **但子线程刚好完成**
3. 若直接报超时 → **把成功的连接误判为超时**

**〔codex 的处置〕**
- `:295-301` 超时后**先 `try_recv`** 一次
- `:303-331` `CancelSynchronousIo` 失败且错误是 **`ERROR_NOT_FOUND`(1168)**（该线程没有正在进行的 IO）→ **再试一次 `try_recv`**

**〔★ 我方照抄〕**
```rust
Err(Timeout) => {
    if let Ok(r) = result_rx.try_recv() { join; return r; }   // ① 先试
    if CancelSynchronousIo(...).is_err() {
        if err.0 == ERROR_NOT_FOUND {
            if let Ok(r) = result_rx.try_recv() { join; return r; }  // ② 再试
        }
        return Err(TimedOut);   // ③ 不 join
    }
    Err(TimedOut)               // 取消成功 -> 不 join
}
```

---

## 四、★★★ 新增常量

| 常量 | 值 | 依据 |
|---|---|---|
| `PIPE_CONNECT_TIMEOUT_MS` | `15_000` | codex `:287`（`RUNNER_PIPE_CONNECT_TIMEOUT`） |
| **`ERROR_OPERATION_ABORTED`** | **`995`** | 被 `CancelSynchronousIo` 取消 |
| **`ERROR_NOT_FOUND`** | **`1168`** | codex `:306` |

**〔★★★ 为什么要识别 `ERROR_OPERATION_ABORTED`〕**
被取消的 `ConnectNamedPipe` 返回 **995** →
若归为普通失败 → **超时被误报成连接错误**。

---

## 五、★★★★★ 新错误类型 `ConnectPipeError`

```rust
pub enum ConnectPipeError {
    TimedOut { pipe_label: String, waited_ms: u64 },
    Connect { pipe_label: String, win32: u32 },
    PidMismatch { expected: u32, actual: u32 },
    Prepare { pipe_label: String, reason: String },
    ThreadDied { pipe_label: String },
}
```

**〔★★★★ 为什么必须分开〕**
- **`TimedOut`** → helper 没连上 → **可能可重试**
- **`PidMismatch`** → **有进程冒充** → **安全事件，不该重试**
- **`Connect`** → 管道 API 错误
- **`Prepare`** / **`ThreadDied`** → **环境/实现问题**

**〔★ 实现了 `Display` + `std::error::Error`〕**
便于上层用 `?` 传播 / 打印日志。

---

## 六、测试（1065 个，新增 6 个）

| 测试 | 覆盖 |
|---|---|
| `connect_timeout_constants_match_codex` | 995 / 1168 / 互不相同 |
| `connect_pipe_error_explanations_are_distinct` | **五类可区分** + 只有 `TimedOut` 算超时 |
| `connect_display_matches_explain` | `Display` 与 `explain` 一致 |
| **★★★★★ `real_connect_with_timeout_returns_timed_out_when_no_client`** | **无客户端 → 超时返回（缺陷 C 的验收）** |
| **★★★★ `real_connect_with_timeout_succeeds_when_client_connects`** | 客户端已连 → `AlreadyConnected` |
| **★★★★★ `real_connect_with_timeout_rejects_wrong_pid`** | **PID 校验仍生效**（改造没丢安全属性） |

### 6.1 ★★★★★ 缺陷 C 的核心验收测试

```rust
let start = Instant::now();
let r = connect_pipe_with_timeout(&server, process::id(), "test", 80);
let elapsed = start.elapsed();

match r {
    Err(ConnectPipeError::TimedOut { .. }) => { /* ★ 期望 */ }
    other => panic!("★★★★★ 无客户端时应超时，实际 {other:?}"),
}
assert!(elapsed < Duration::from_secs(2),
    "★★★★★ 必须在超时附近返回（缺陷 C 已修复），实际 {elapsed:?}");
```

**〔★★★★ 这个测试在修复前会**永久挂起**（>120s）→ 现在 80ms 返回。〕**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★ `PeekBackend` 返回 `String`（缺陷 D）** | ⚠️ `BROKEN_PIPE` 只能字符串匹配 → **未修** |
| **★★★ 取消令牌未实现** | ⚠️ codex `:626-646` 的 50ms 分片 |
| **★★★ `orchestrate` / `handshake` 无生产调用方** | ⚠️ 同前 |
| **★★ `PIPE_CONNECT_TIMEOUT_MS` 的具体值** | ⚠️ 15s 是**我选的值**（codex 的常量值未查证） |

### 7.1 ★★★ 如实标注：超时值是我选的

**〔`PIPE_CONNECT_TIMEOUT_MS = 15_000`〕**
codex 的 `RUNNER_PIPE_CONNECT_TIMEOUT` **具体值我未查证** ——
15 秒是**我基于「helper 启动通常在几秒内」的判断**。

**〔★ 这不是从源码抄来的 → 必须如实标注。〕**

---

## 八、下一步

**剩下的真实缺陷：**

| 优先级 | 缺陷 | 影响 |
|---|---|---|
| **中** | `PeekBackend` 返回 `String`（缺陷 D） | **正确性**：错误分类靠字符串匹配 |

**→ 下一步：修缺陷 D（`PeekBackend` 接口）。**
