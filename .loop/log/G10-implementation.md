# G10 实现日志：`wait_for_complete_frame`（等待完整 IPC 帧）

**日期**：阶段二第 53 项
**来源缺口**：**G10**（H3 的 `wait_for_complete_frame` 未实现）
**源码依据**：`codex-rs/windows-sandbox-rs/src/framed_io.rs`（92 行）
- `:14`（`use windows_sys::Win32::System::Pipes::PeekNamedPipe;`）
- `:17`（`MAX_FRAME_LEN = 8 * 1024 * 1024`）
- `:18`（`FRAME_POLL_INTERVAL = Duration::from_millis(5)`）
- `:49`（**`wait_for_complete_frame`**）
- `:50`（`let mut len_buf = [0_u8; 4];`）
- `:56-64`（`PeekNamedPipe(handle, len_buf, 4, &mut bytes_read, &mut total_available, null)`）
- `:69`（`if bytes_read == len_buf.len()`）
- `:70`（`u32::from_le_bytes(len_buf)`）
- `:71-76`（`if frame_len > MAX_FRAME_LEN { return Err(InvalidData) }`）
- `:77-78`（`if total_available >= 4 + frame_len { return Ok(()) }`）
- `:82`（`deadline.saturating_duration_since(Instant::now())`）
- `:83-88`（`remaining.is_zero()` → `TimedOut`）
- `:89`（`sleep(remaining.min(FRAME_POLL_INTERVAL))`）
- 调用方：`elevated/runner_client.rs:196` / `provisioning_client.rs:330`

---

## 一、★★★★★ 修的是什么

### 1.1 缺口的确切形态

**我方 `ipc_framed.rs` 只在**文档注释**里提到 `wait_for_complete_frame`（`:21`），**
**实际没有实现。**

**〔实测〕**
```text
wait_for_complete_frame / PeekNamedPipe 相关:
  21: //!   · `:48`（`wait_for_complete_frame` —— `PeekNamedPipe` 轮询）
```
**→ 只有一行注释，零实现。**

### 1.2 ★★★ 没有它会怎样

`read_frame` 用 `read_exact` —— **阻塞读完**。

**若对端只写了一半（长度头写了、payload 没来）→
`read_exact` 会**永久阻塞** → 进程卡死。**

**→ `wait_for_complete_frame` 是本项要消除的问题的**唯一**解法。**

---

## 二、★★★★★ 设计：分层（纯逻辑 + 真实系统调用）

### 2.1 `frame_is_complete`（纯逻辑，可完整测试）

```rust
pub fn frame_is_complete(
    header: &[u8; 4],
    header_bytes_read: u32,
    total_available: u32,
    max_frame_len: usize,
) -> Result<bool, String>
```

**〔★★★ 为什么抽出来〕**
`PeekNamedPipe` 需要真实管道句柄 →
但「帧完整性判定」是**纯算术**（4 字节头 + total_available）→
抽出来可以完整测试各种边界（0/3/4 字节头、payload 缺失、超长、恰好等于上限）。

**〔逐行对照 codex `:69-80`〕**
```text
① if bytes_read == 4              (:69)  → 头读满
② frame_len = u32::from_le_bytes  (:70)  → 小端解析
③ if frame_len > MAX { Err }      (:71-76) → 拒绝超长
④ if total >= 4 + frame_len       (:77)  → 完整
```

### 2.2 `PeekBackend` trait（可注入）

```rust
pub trait PeekBackend {
    fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), String>;
}
```

**〔★★ 为什么〕** 抽象后「轮询 + 超时 + 帧判定」的编排可完整测试。

### 2.3 `wait_for_complete_frame`（编排）

```rust
pub fn wait_for_complete_frame(
    backend: &mut dyn PeekBackend,
    deadline: Instant,
    max_frame_len: usize,
) -> Result<WaitOutcome, String>
```

**〔★★ 为什么用 `Instant` 而不是 `Duration`〕**
用 `Duration` 每轮都要重新减 → 累积误差；
用 `Instant` 算 `deadline - now` → **精确**。
（codex `:82` 也是 `deadline.saturating_duration_since(Instant::now())`。）

---

## 三、★★★★★ 三个关键设计决策

### 3.1 超长帧必须**立即**报错（不能等）

```rust
Err(e) => return Err(e),   // 不等，直接返回
```

**〔为什么〕** 这个长度永远不可能合法 →
继续等只会浪费到超时 → **且掩盖了「对端发来畸形帧」这个真实问题**。

**〔有测试 `wait_rejects_oversized_frame_immediately` 断言只窥视一次〕**

### 3.2 `sleep(min(remaining, 5ms))`

```rust
std::thread::sleep(remaining.min(Duration::from_millis(5)));
```

**〔★ 为什么要 `min`〕**
若剩余时间只剩 1ms，睡 5ms 会**超过 deadline** →
用 `min` 保证不越界。（照 codex `:89`。）

### 3.3 `total_available >= 4 + frame_len` 是本函数的**存在理由**

**〔★★★★★ 只看「头读满」不够〕**
长度头到了但 payload 还没来 →
若此时就 `read_frame` → `read_exact(payload)` 会**阻塞** →
**这正是本函数要消除的问题。**

**〔破坏场景①（只判头）→ 被抓到 3 个测试〕**

---

## 四、★★★★★ 真实管道测试（本项最大的收获）

### 4.1 关键发现：`PeekNamedPipe` 对**匿名管道**也有效

**〔这意味着〕**
不需要创建**命名管道**（需要更多权限）→
用 `CreatePipe` 造一对匿名管道 → **本环境可真实执行**。

```rust
fn make_pipe() -> (File, File) {
    let mut read_handle = HANDLE::default();
    let mut write_handle = HANDLE::default();
    CreatePipe(&mut read_handle, &mut write_handle, None, 0)?;
    (File::from_raw_handle(read_handle), File::from_raw_handle(write_handle))
}
```

### 4.2 三个真实测试

| 测试 | 覆盖 |
|---|---|
| **`real_peek_detects_complete_frame`** | 写完整帧 → 窥视报「完整」+ **数据未被消费** |
| **`real_peek_reports_incomplete_for_header_only`** | **只写头** → 报「不完整」→ 超时（**本函数的存在理由**） |
| `real_peek_on_empty_pipe_reports_zero` | 空管道 → `(0, 0)` |

**〔★★★★★ 第一个测试还验证了「窥视不消费」〕**
窥视后 `read_exact` 仍能读到完整数据 →
**证明 `PeekNamedPipe` 的语义被我方正确使用。**

---

## 五、测试（919 个，新增 19 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ `frame_is_complete`** | 8 | 头短不完整 / 完整 / **payload 缺失** / 零长 payload / **超长报错** / 恰等上限 / **小端解析**（含反证大端）/ 常量 |
| **★★★★ 轮询编排（Mock）** | 8 | 立即完整 / **多次轮询** / **超时** / **不是忙等** / 窥视失败传播 / **超长立即报错** / 零 deadline / 常量 |
| **★★★★★ 真实管道** | 3 | **完整帧** / **只头** / 空管道 |

### 5.1 ★★★ 一次 Mock 的 bug（我自己的测试代码错了）

**〔现象〕** `wait_polls_until_frame_complete` 只轮询 3 次（预期 4 次）。

**〔根因〕** `MockPeek` 从 `avail` **反推声明长度**：
```rust
let len = avail.saturating_sub(4);   // 序列项 (4, 4) → len = 0
```
→ 写成「完整帧，0 字节 payload」→ **提前返回**。

**〔修法〕** 序列项改为**三元组** `(bytes_read, total_available, declared_len)` →
显式指定声明长度，不再反推。

**〔★ 教训〕Mock 的「推理」逻辑本身可能引入 bug ——
显式给值比「从其它字段推」更可靠。**

---

## 六、破坏验证（`break-test-g10.cjs`）

| # | 破坏 | 结果 |
|---|---|---|
| **①** | **只判头读满、不判 payload** | ✅ **3 个测试** |
| **②** | **超长帧不报错** | ✅ **3 个测试** |
| **③** | 头没读满也判完整 | ✅ |
| **④** | **长度按大端解析** | ✅ **7 个测试** |
| **⑤** | **轮询一次就放弃** | ✅ **3 个测试** |
| **⑥** | 窥视失败当成没数据 | ✅ |
| **⑦** | **不检查超时（永久循环）** | ✅ **挂起 → 有效捕获** |
| ⑧ | 只改注释 | ✅ 不误报 |

### 6.1 ★★★ 场景⑦ 的判读修正（重要）

**〔现象〕** 首次运行报 `⏱ 挂起` → 判为 ❌。

**〔★★★ 修正〕挂起本身就是这个破坏的正确后果** ——
真实代码里「不检查超时」的表现正是**进程卡死**，而不是「测试断言失败」。

**〔修法〕**
```js
const correct = expectFail
  ? (r.kind === 'test_fail' || r.kind === 'crashed' || r.kind === 'hang')
  : r.kind === 'pass';
```

**〔★ 但只对 `expectFail = true` 接受 `hang`〕**
`expectFail = false`（无害改动）挂起仍然是 ❌ ——
否则「测试太慢」会被误判为「有效捕获」。

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ 与 `read_frame` 的端到端** | ⚠️ **未接线** —— `wait_for_complete_frame` 目前是独立函数，**没有调用方** |
| **★★ 超时值的实际选择** | ⚠️ codex 由调用方传 deadline（`runner_client.rs:196` 传什么未查） |
| **★ 命名管道场景** | ⚠️ 未测（只用匿名管道） |
| **★ 消息模式管道** | ⚠️ 未测（`lpbytesleftthismessage` 参数不用） |

### 7.1 ★★★ 一个必须诚实标注的状态

**`wait_for_complete_frame` 已实现 + 真实测试通过，但**没有调用方**。**

**〔与 codex 的对比〕**
codex 有两处调用：`elevated/runner_client.rs:196` / `provisioning_client.rs:330`。

**〔我方为什么没有〕**
我方的 IPC 客户端（H2 `command_runner.rs`）用的是同步 `read_frame` ——
**没有「先窥视再读」的模式**。

**→ 这是一个**真实的未接线**，如实标注为 `G10-wire`。**

---

## 八、下一步

**剩余缺口（2 个 + 2 新增）：**
| # | 缺口 | 优先级 |
|---|---|---|
| **G10-wire** | **`wait_for_complete_frame` 无调用方**（需接进 H2 的 IPC 读路径） | **中** ← 本项新增 |
| G5 | H1 提权场景 ACL | 中 |
| G4 | S1 helper 签名校验 | 低 |
| G9-verify | WFP 读回校验 | 中 |
| G8-fqdn | `USERDNSDOMAIN` 死代码 | 低 |

**~~G10~~ 本项已修复（函数层面），但调用方未接线 → 记为 G10-wire。**
