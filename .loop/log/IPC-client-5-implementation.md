# IPC-client 第五阶段实现日志：收发帧接入

**日期**：阶段二第 63 项（**接线项**）
**来源缺口**：IPC-client（第五阶段：收发帧）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs`
- **`:184`**（`impl RunnerTransport`）
- **`:185-193`**（`send_spawn_request` → `write_frame(&mut self.pipe_write, &msg)`）
- **`:195-210`**（`read_spawn_ready`）：
  - **`:196-200`**（`wait_for_complete_frame(&self.pipe_read, deadline)`）
  - **`:201-202`**（`read_frame(&mut self.pipe_read)` + `ok_or_else("pipe closed")`）
  - `:203-209`（匹配消息类型，区分 `SpawnReady` / `Error` / 其它）
- `:212-214`（`into_files`）

---

## 一、★★★★ codex 的收发模式（逐行对照）

```rust
impl RunnerTransport {
    fn send(&mut self, ...) -> Result<()> {
        write_frame(&mut self.pipe_write, &msg)               // :192
    }

    fn recv(&mut self) -> Result<()> {
        wait_for_complete_frame(&self.pipe_read, deadline)?;  // :196-200
        let msg = read_frame(&mut self.pipe_read)?            // :201
            .ok_or_else(|| anyhow!("pipe closed"))?;          // :202
        match msg { ... }                                     // :203-209
    }
}
```

**〔★★★ 我方已有 `read_frame_when_ready`〕**
它把 `wait_for_complete_frame` + `read_frame` **合成一个函数**（第 56 项 / G10-wire）→
**接线时直接用它，不会漏掉等待。**

---

## 二、★★★★★ 实现的两个关键细节

### 2.1 用 `ManuallyDrop<File>` 借出裸句柄

```rust
let raw = self.write_pipe.as_raw_handle();
let mut file = std::mem::ManuallyDrop::new(unsafe {
    <File as FromRawHandle>::from_raw_handle(raw as _)
});
write_frame(&mut *file, msg)
```

**〔★★★ 为什么必须 `ManuallyDrop`〕**
`File::from_raw_handle` 会**接管所有权** →
若不用 `ManuallyDrop`，`File` 在作用域结束时**关闭句柄** →
**`IpcSession` 持有的管道会被提前关闭** → 后续收发全部失败。

**〔★ `ManuallyDrop` 保证：作用域结束时**不**调用 `File::drop` → 句柄仍由 `IpcSession` 持有。〕**

### 2.2 ★★★★★ `recv` 必须用 `read_frame_when_ready`

**〔为什么不能直接 `read_frame`〕**
对端可能只写了一半 →
`read_frame` 会**永久阻塞** →
`read_frame_when_ready` 先等完整帧，**超时就返回错误**。

**〔★ 这是第 56 项（G10-wire）的直接价值 —— 现在它真正被用上了。〕**

**〔★★★★ 注意：这就是把「机制」变成「接线」的关键一步〕**
G10-wire 当时诚实标注「无调用方」；
**本项让它有了**第一个生产调用方**（`IpcSession::recv`）。**

---

## 三、★★★★ `SessionIoError`：五类错误分开

```rust
pub enum SessionIoError {
    Write(String),                    // 写帧失败
    ReadTimeout { waited_ms: u64 },   // 读帧超时
    Peek(String),                     // 窥视失败
    BadFrame(String),                 // 帧头非法
    Read(String),                     // 读帧失败
}
```

**〔★★ 为什么要五类（不能合并成 `Io(String)`）〕**
调用方据此决定**是否重试**：
- `ReadTimeout` → 对端可能还没准备好 → **可重试**
- `Peek` → 管道坏了 → **环境问题**
- `BadFrame` → 对端有 bug → **不该重试**
- `Write` / `Read` → IO 错误

**〔★ `From<ReadReadyError>` 保留分类，不合并。〕**

---

## 四、测试（1039 个，新增 4 个）

| 测试 | 覆盖 |
|---|---|
| `session_io_errors_are_distinct` | 五类解释可区分 + 各说明阶段 + 只有 `ReadTimeout` 算超时 |
| **`session_io_error_from_read_ready_error`** | **转换保留分类**（不合并成同一个） |
| **★★★★★ `real_session_send_and_recv_roundtrip`** | **端到端双向收发** |
| **★★★★ `real_session_recv_times_out_when_nothing_sent`** | **对端不发 → 超时返回**（不是永久阻塞） |

### 4.1 ★★★★★ 最关键的测试：端到端双向收发

```rust
// 1. orchestrate 建会话（mock 真连管道）
let mut sess = orchestrate(&mut s, &test_acl_sid(), deadline).unwrap();

// 2. 我方 send -> 从 mock 的客户端句柄读出来验证
sess.send(&msg).expect("send 应成功");
let got = read_frame(&mut reader).unwrap().unwrap();
assert_eq!(got, msg, "★★★★★ 我方 send 的消息应能被对端读到");

// 3. 从 mock 的另一个客户端句柄写 -> 我方 recv 读出来验证
write_frame(&mut writer, &msg2).unwrap();
let back = sess.recv(dl).unwrap();
assert_eq!(back, Some(msg2), "★★★★★ 对端写的消息应能被我方 recv 读到");
```

**〔★★★★ 这条验证了「我方写」与「我方读」两条管道**方向都正确**〕**
若方向搞反 → `send` 写不进去 / `recv` 读不到。

---

## 五、★★ 一次枚举变体猜错

**〔现象〕**
```text
error: no variant or associated item named `Ping` found for enum ParentCommand
error: no variant or associated item named `HelperUnknownError` found for enum ErrorStage
error: missing field `windows_error_code` in initializer of ErrorPayload
```

**〔根因〕** 我**猜**了变体名（`Ping` / `HelperUnknownError`），没查实际定义。

**〔★★ 实际定义（查证后）〕**
```rust
pub enum ParentCommand {
    SpawnRequest { payload: SpawnRequest },
    Stdin { payload: StdinPayload },
    CloseStdin { payload: EmptyPayload },   // ← 我用这个
    Resize { payload: ResizePayload },
    Terminate { payload: EmptyPayload },
}
pub enum ErrorStage {
    ReadSpawnRequest,   // ← 我用这个
    SpawnChild,
    WriteSpawnReady,
}
pub struct ErrorPayload {
    pub message: String,
    pub stage: ErrorStage,
    #[serde(default)]
    pub windows_error_code: Option<u32>,   // ← 必须有
}
```

**〔★★★★ 教训：不猜 —— 先读源码定义再写测试。〕**
这正是「不猜测：所有结论必须有源码或实测证据」约束的直接应用。

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★ `orchestrate` + 收发的完整闭环** | ⚠️ 收发已验证，但「启 helper → 发请求 → 读 ready → 循环收发」这个**业务闭环**未实现 |
| **★★★ 收尾（等退出 / 清理）未实现** | ⚠️ `terminate` 有了，但「正常等退出（`WaitForSingleObject`）」没有 |
| **★★★ `IpcSession` 无生产调用方** | ⚠️ 同前四个阶段 |
| **★★ 协议版本校验未接入** | ⚠️ `ipc_framed::check_version` 有，但 `recv` 没调它 |

### 6.1 ★★★★★ 如实标注的状态

**IPC-client 已完成五个阶段：**

| 阶段 | 状态 |
|---|---|
| ① 服务端管道 | ✅ 第 58 项 |
| ② 客户端连接 | ✅ 第 59 项 |
| ③ 进程启动 | ✅ 第 61 项 |
| ④ 完整编排（建管道→启动→连接） | ✅ 第 62 项 |
| **⑤ 收发帧** | ✅ **本项** |
| ⑥ 收尾（等退出） | ❌ **未做** |
| ⑦ 业务闭环（发请求→读 ready→循环） | ❌ **未做** |

**〔★★★★ 仍然无生产调用方〕**
`orchestrate` / `IpcSession::send` / `IpcSession::recv` 都只在测试里被调用。

**〔★ 但本项有一个实质性进步〕**
`read_frame_when_ready` **第一次有了生产调用方**（`IpcSession::recv`）→
G10-wire 的「无调用方」标注可以**部分关闭**。

---

## 七、下一步

**第六阶段（收尾 + 业务闭环）：**
```rust
impl IpcSession {
    /// 等 helper 退出（带超时）。
    fn wait_exit(&mut self, deadline) -> Result<ExitPayload, ...>
}
```

**〔★ 需要 `SpawnedHelper` 的 `hProcess`〕**
`IpcSession` 目前只存 `helper_pid`，**没存进程句柄** →
`WaitForSingleObject` 需要句柄 → **必须扩展 `IpcSession`**。

**〔★★★ 这正是一个真实的架构缺口〕**
`PID` 不够（PID 会被复用）→ **必须持有进程句柄**。

**→ 下一步：第六阶段（把 `hProcess` 传进 `IpcSession`，实现 `wait_exit`）。**
