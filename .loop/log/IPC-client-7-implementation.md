# IPC-client 第七阶段实现日志：业务闭环（`handshake`）

**日期**：阶段二第 65 项（**接线项**，IPC-client 的业务闭环）
**来源缺口**：IPC-client（第七阶段：业务闭环）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs`
- **`:456-467`**（`startup_result` 闭包 —— 业务闭环的核心）
  - `:459-461`（可选：`verify_registered_core_runner`）
  - **`:462`**（`connect_pipe_with_timeout(h_pipe_in, expected_runner_pid, "pipe-in")`）
  - **`:463`**（`connect_pipe_with_timeout(h_pipe_out, expected_runner_pid, "pipe-out")`）
  - **`:464`**（`transport.send_spawn_request(spawn_request)`）
  - **`:465`**（`transport.read_spawn_ready()`）
- **`:468-473`**（失败 → `TerminateProcess(pi.hProcess, 1)` → 返回错误）
- `:484`（成功 → `Ok(transport)`）
- `:195-210`（`read_spawn_ready` 内部：`wait_for_complete_frame` + `read_frame` + 消息类型匹配）
- **`:202`**（`ok_or_else(|| anyhow!("runner pipe closed before spawn_ready"))`）

---

## 一、★★★★★ codex 的闭环顺序（逐行对照）

```rust
let startup_result = (|| -> Result<()> {
    connect_pipe_with_timeout(h_pipe_in,  expected_runner_pid, "pipe-in")?;   // ①连接
    connect_pipe_with_timeout(h_pipe_out, expected_runner_pid, "pipe-out")?;  // ②连接
    transport.send_spawn_request(spawn_request)?;                             // ③发请求
    transport.read_spawn_ready()?;                                            // ④读 ready
    Ok(())
})();
if let Err(err) = startup_result {
    TerminateProcess(pi.hProcess, 1);    // ★ 失败终止
    return Err(err);
}
Ok(transport)
```

### ★★★★★ 为什么「先连接两条管道，再发请求」

**〔★★★ 若在连接之前发请求〕**
数据会写进管道缓冲区，但**对端还没连上** →
在某些时序下**丢失或阻塞** →
**必须先完成连接握手，再发第一条消息。**

**〔★ 我方 `orchestrate`（第 62 项）已负责 ①②；本项（`handshake`）负责 ③④〕**

---

## 二、★★★★★ `HandshakeError`：五类分开

```rust
pub enum HandshakeError {
    Orchestration(OrchestrationError),   // 建管道/启动/连接失败
    Send(SessionIoError),                // 发请求失败
    ReadyTimeout { waited_ms: u64 },     // 读 ready 超时
    ClosedBeforeReady,                   // 对端在 ready 前关闭
    UnexpectedFirstMessage(String),      // 首条消息不是 SpawnReady
}
```

**〔★★★★ 为什么必须分开〕**
- **`ReadyTimeout`** → helper 启动慢/没读管道 → **可能可重试**
- **`ClosedBeforeReady`** → helper **启动即崩溃** → **不该重试**（照 codex `:202` 的 `"pipe closed before spawn_ready"`）
- **`UnexpectedFirstMessage`** → 对端协议实现错误 → **不该重试**
- **`Orchestration`** → 分层传播（不丢失内部细节）

**〔★★ `From<OrchestrationError>` 保留内部结构，不压平成字符串。〕**

---

## 三、★★★★★ 失败必须 terminate

```rust
if let Err(e) = startup {
    let _ = session.terminate_helper(spawner);
    return Err(e);
}
```

**〔★★★ 为什么必须〕**
helper 已启动且在等管道 → 不终止 → **孤儿进程**（持有资源、可能是提权进程）。

**〔★★ 与 `orchestrate` 的分工〕**
- `orchestrate` 处理「连接失败」→ 自己 terminate（第 62 项已有）
- `handshake` 处理「发请求/读 ready 失败」→ 本函数 terminate

**〔★ 不重复 terminate：`orchestrate` 失败时 `handshake` 直接传播，不再 terminate（helper 没起来）。〕**

---

## 四、★★★★★ 测试的关键技巧：`DuplicateHandle`

### 4.1 需要「假 helper」

**〔问题〕** `handshake` 会 `send` 然后**阻塞**等 `SpawnReady` →
若不并发地「读请求并回 ready」→ **死等**。

**〔解法〕** mock spawner 在 `spawn` 里起一个后台线程扮演 helper。

### 4.2 ★★★★★ 但不能重新 `CreateFileW`

**〔第一次尝试（失败）〕** 线程里 `open_pipe_client_raw` 重新打开管道 →
**`ReadyTimeout`**。

**〔★★★ 根因〕**
`create_named_pipe` 用 `nMaxInstances = 1` →
**mock 已占用唯一实例** →
再 `CreateFileW` 得到 `ERROR_PIPE_BUSY` → **失败**。

**〔★★★★ 修法：`DuplicateHandle`〕**
```rust
DuplicateHandle(
    GetCurrentProcess(), src_handle,
    GetCurrentProcess(), &mut out,
    0, BOOL(0), DUPLICATE_SAME_ACCESS,
)
```

**〔★★ 为什么必须**复制**（不能直接 move `held`）〕**
`held` 里的句柄后面测试还要用 → move 进去会导致「已移动」。
`DuplicateHandle` 得到**独立句柄**（同一管道对象）→ 线程关闭它不影响 `held`。

**〔★ 这是本项最重要的测试工程发现。〕**

---

## 五、测试（1049 个，新增 4 个）

| 测试 | 覆盖 |
|---|---|
| `handshake_error_explanations_are_distinct` | 五类解释可区分 + 各说明阶段 |
| **`handshake_propagates_orchestration_error`** | orchestrate 失败 → 传播 + **不 terminate** |
| **★★★★★ `real_handshake_succeeds_with_ready`** | **完整闭环：orchestrate → send → 假 helper 回 ready → 成功** |
| **★★★★★ `real_handshake_times_out_without_ready`** | **不回 ready → `ReadyTimeout` + 必须 terminate** |

### 5.1 ★★★★★ 最关键的测试：超时必须 terminate

```rust
let r = handshake(&mut s, &test_acl_sid(), &req, dl, short_ready);
match r {
    Err(HandshakeError::ReadyTimeout { .. }) => { /* ★ 期望 */ }
    other => panic!("★★★★ 应 ReadyTimeout，实际 {other:?}"),
}
assert_eq!(s.terminate_calls, 1,
    "★★★★★ ready 超时必须 terminate helper（否则孤儿进程）");
```

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `UnexpectedFirstMessage` 路径未测试** | ⚠️ 假 helper 只发 `SpawnReady` → 「首条消息不是 ready」的分支**未被覆盖** |
| **★★★★ `ClosedBeforeReady` 路径未测试** | ⚠️ 假 helper 从不「关闭而不发 ready」 |
| **★★★ 取消令牌未实现** | ⚠️ codex `:626-646` 的 50ms 分片 + 取消检查 |
| **★★★ `handshake` 无生产调用方** | ⚠️ 同前六阶段 |
| **★★ 协议版本校验未接入** | ⚠️ `ipc_framed::check_version` 有，但未在 `handshake` 里调 |

### 6.1 ★★★★★ 如实标注的状态

**IPC-client 已完成七个阶段：**

| 阶段 | 状态 |
|---|---|
| ① 服务端管道 | ✅ 第 58 项 |
| ② 客户端连接 | ✅ 第 59 项 |
| ③ 进程启动 | ✅ 第 61 项 |
| ④ 完整编排 | ✅ 第 62 项 |
| ⑤ 收发帧 | ✅ 第 63 项 |
| ⑥ 收尾 `wait_exit` | ✅ 第 64 项 |
| **⑦ 业务闭环 `handshake`** | ✅ **本项** |

**〔★★★★ 七个阶段完成 = IPC-client 的**全部基础能力**就绪。〕**

**〔★★★ 但仍无生产调用方〕**
`orchestrate` / `handshake` / `send` / `recv` / `wait_exit`
**全部只在测试里被调用** ——
「谁在什么时候调用它们」仍由未来的业务流程决定。

---

## 七、下一步

**IPC-client 的**能力层**已完整。下一步有两个方向：**

### 方向 A：补完 `handshake` 的两条未测路径
- `ClosedBeforeReady`（假 helper 读了请求后**直接关闭**）
- `UnexpectedFirstMessage`（假 helper 回一条 `Output` 而不是 `SpawnReady`）

**〔★ 两者都可测，只需给假 helper 加行为开关。〕**

### 方向 B：回到原始缺口清单
**〔★★ 原始缺口已全部关闭（18 个）。〕**
剩余的是环境/接线类：
- `G5-elevated`（提权端到端）— 环境限制
- `G9-verify`（WFP 读回校验）— 需提权
- `G4-wire`（哈希未注入）— 需打包流程
- `IPC-client-*` 无生产调用方 — 需业务流程

**→ 下一步：方向 A（补完两条路径，成本低、价值明确），然后评估整体收敛。**
