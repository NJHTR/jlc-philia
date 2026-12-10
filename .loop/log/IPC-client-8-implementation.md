# IPC-client 第八阶段实现日志：补完 handshake 两条路径 + 三个真实缺陷修复

**日期**：阶段二第 66 项
**来源缺口**：IPC-client-7 遗留的两条未测路径
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs`
- **`:202`**（`ok_or_else(|| anyhow!("runner pipe closed before spawn_ready"))`）
- `:203-209`（消息类型匹配 / `other =>` 拒绝）

---

## 一、本项补测的两条路径

| 路径 | codex 依据 | 为什么重要 |
|---|---|---|
| **`ClosedBeforeReady`** | `:202` | 「对端在 ready 前关闭」→ **启动即崩溃** → **不该重试** |
| **`UnexpectedFirstMessage`** | `:206-208` | 对端协议实现错误 → **不该重试** |

---

## 二、★★★★★ 三个真实缺陷（本项最大收获）

### 2.1 缺陷 A：管道「真正的关闭」需要**所有**句柄关闭

**〔现象〕**
第一次实现 `CloseAfterRead`（假 helper 读请求后 drop **副本**句柄）→
```text
★★★★★ 应 ClosedBeforeReady，实际 Err(ReadyTimeout { waited_ms: 3000 })
```

**〔★★★ 根因〕**
`DuplicateHandle` 得到的副本关闭后，`held[1]`（mock 持有的原句柄）**仍开着** →
管道未关 → 对端不会 EOF。

**〔★★★★ 这是真实的 Windows 语义：管道在所有句柄关闭前不会 EOF。〕**

**〔修法〕** 对 `CloseAfterRead` 把 `held[1]` **move** 进线程（而非 `DuplicateHandle`）。

### 2.2 ★★★★★ 缺陷 B：`ERROR_BROKEN_PIPE` 未被识别（**生产代码缺陷**）

**〔现象（修好 A 后）〕**
```text
★★★★★ 应 ClosedBeforeReady，实际 Err(Send(Peek("PeekNamedPipe 失败: Win32 109")))
```

**〔★★★★★ 根因〕**
`Win32 109` = **`ERROR_BROKEN_PIPE`** —— 对端**真的**关了。但代码路径丢失了这个语义：

1. `PeekNamedPipe` 在对端关闭后返回 109
2. `PipePeekBackend::peek` 把它包成 `Peek(String)`
3. `handshake` 把 `Peek` 归为 `SessionIoError::Peek` → 再归为 `HandshakeError::Send`
4. **→ 「对端崩溃」被归成了「发送失败」**

**〔★★★★★ 为什么这是真实缺口（不是测试问题）〕**
调用方拿到 `Send(Peek(...))` 无法判断：

| 实际原因 | 正确处置 |
|---|---|
| **对端崩溃**（BROKEN_PIPE） | **不该重试** |
| **管道坏了**（其它 Peek 错误） | **环境问题**，可重试 |

**〔修法〕**
```rust
pub const ERROR_BROKEN_PIPE: u32 = 109;

SessionIoError::Peek(ref msg)
    if msg.contains(&ERROR_BROKEN_PIPE.to_string())
        || msg.to_lowercase().contains("broken pipe") =>
{
    HandshakeError::ClosedBeforeReady
}
```

**〔★★ 遗留：这是**字符串匹配**，不够严谨 → 见 §4。〕**

### 2.3 ★★★★★ 缺陷 C：`orchestrate` 会挂起（**真实的可用性缺陷**）

**〔现象〕** 新加的测试调 `orchestrate` → **挂起 >120 秒**。

**〔★★★ 根因〕**
`orchestrate` → `connect_pipe` → **`ConnectNamedPipe(h, None)`（无超时，阻塞）**。
在测试场景下 mock 的连接与 connect 之间有竞态 → **永久阻塞**。

**〔★★★★ 这是代码的真实缺陷：`ConnectNamedPipe` 没有超时保护。〕**

**〔★ 本轮的处置〕** 该测试改为**纯逻辑验证**（不碰管道）。

**〔★★ 为什么不在本轮修复〕**
修 `connect_pipe` 的超时需要引入 `ConnectNamedPipe` 的异步 / 轮询模式（`PIPE_NOWAIT`），
改动面较大 → **记为遗留，独立轮次处理。**

---

## 三、★★★★★ 缺陷 B 的连带修复：抽出 `classify_ready_result`

**〔破坏验证暴露〕**
把 `None => ClosedBeforeReady` 改成 `None => ReadyTimeout` →
**75 个测试全过（没抓到）**。

**〔★★★ 根因〕**
那段映射是 `handshake` 里的**内联** match →
真实管道下 `PeekNamedPipe` 返回 BROKEN_PIPE →
**`Ok(None)` 那条分支永远走不到** → 破坏**不可观测**。

**〔★★★★ 修法：抽成纯函数〕**
```rust
pub fn classify_ready_result(
    got: Option<RunnerEvent>,
) -> Result<(), HandshakeError>
```

**〔★★★★★ 抽出后实测：破坏立即被抓到〕**
```text
[2 clean EOF collapses into timeout]  79/1 failed
  failed: classify_none_is_closed_before_ready  PASS  ✅
```

**〔★★ 这是「把不可观测的内联逻辑抽成可测纯函数」的一般性做法 —— 本项目第 3 次使用。〕**

---

## 四、测试（1059 个，新增 10 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ `classify_ready_result`** | 5 | **None → ClosedBeforeReady** / SpawnReady → Ok / **Error 保留 payload** / 其它消息 → unexpected / **四种输入三种结果** |
| **★★★★★ 真实路径** | 2 | **CloseAfterRead → ClosedBeforeReady + terminate** / **SendWrongMessage → UnexpectedFirstMessage + terminate** |
| 其它 | 3 | 行为开关互不相同 / clean EOF 从 `read_frame_when_ready` / `ClosedBeforeReady` 不被描述为超时 |

### 4.1 `MockSpawner` 的 `HelperBehavior`

```rust
enum HelperBehavior {
    Silent,              // 不扮演 helper（超时）
    SendReady,           // 读请求 -> SpawnReady（成功）
    CloseAfterRead,      // 读请求 -> move held[1] 后关闭（启动即崩溃）
    SendWrongMessage,    // 读请求 -> 回 Output（不是 SpawnReady）
}
```

---

## 五、破坏验证（`break-test-ipc8.cjs`）：**BREAK TEST OK**

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **BROKEN_PIPE 不映射到 ClosedBeforeReady** | ✅ |
| **②** | **干净 EOF 塌陷成 timeout** | ✅ **抽函数后抓到** |
| **③** | **UnexpectedFirstMessage 被接受** | ✅ 3 测试 |
| **④** | **SpawnReady 从不接受** | ✅ 3 测试 |
| **⑤** | **`ERROR_BROKEN_PIPE` 常量错** | ✅ |

**5/5 捕获 + 无害改动不误报 + 文件完整性**

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `connect_pipe` 无超时（缺陷 C）** | ⚠️ `ConnectNamedPipe(h, None)` 永久阻塞 → **真实的可用性缺陷**，未修 |
| **★★★★ `PeekBackend` 返回 `String` 而非错误码** | ⚠️ 导致 `BROKEN_PIPE` 只能**字符串匹配**识别 → 不够严谨 |
| **★★★ 取消令牌未实现** | ⚠️ codex `:626-646` |
| **★★★ `handshake` 无生产调用方** | ⚠️ 同前七阶段 |

### 6.1 ★★★★★ 如实标注：`PeekBackend` 的接口级缺陷

```rust
fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), String>;
```

**〔★★★ 为什么 `Err(String)` 是个缺陷〕**
`PeekNamedPipe` 的失败**有明确的 Win32 错误码**（109 / 232 / ...），
但接口把它压成了 `String` → **上层只能靠字符串匹配**绕过。

**〔★★★★ 更正确的接口应该是 `Err(u32)` 或 `Err(PeekError)`。〕**

**〔★★ 为什么不现在改〕**
改接口会影响 `wait_for_complete_frame` / `read_frame_when_ready` / 已有 8 个测试 +
`SessionIoError` + `handshake` 的映射 —— 需要一次独立的「接口重构」轮次。

---

## 七、下一步

**两个待修的真实缺陷（按严重性）：**

| 优先级 | 缺陷 | 影响 |
|---|---|---|
| **高** | `connect_pipe` 无超时 | **可用性**：可能永久挂起 |
| **中** | `PeekBackend` 返回 `String` | **正确性**：错误分类靠字符串匹配 |

**→ 下一步：修 `connect_pipe` 的超时（缺陷 C），这是可用性问题。**
