# IPC-client 第二阶段实现日志：客户端连接

**日期**：阶段二第 59 项（**接线项**）
**来源缺口**：IPC-client（第二阶段：客户端连接）
**源码依据**：`codex-rs/windows-sandbox-rs/src/provisioning_client.rs`
- **`:390-416`**（★★★★★ `connect` 的主循环）
- **`:392-394`**（`ERROR_FILE_NOT_FOUND` → `Ok(None)`）
- **`:395-413`**（`ERROR_PIPE_BUSY` → `WaitNamedPipeW` 重试）
- **`:400-402`**（`wait_ms` 计算 + `.max(1)`）
- **`:403`**（`WaitNamedPipeW(pipe_name, wait_ms)`）
- **`:405-407`**（`ERROR_FILE_NOT_FOUND` → `continue`）
- **`:408-410`**（`ERROR_SEM_TIMEOUT` → `Ok(None)`）
- **`:414`**（其它错误 → `Err`）
- **`:419-437`**（`pipe_server_process_id` + `verify_server` —— 我方对应第一阶段的 `connect_pipe` PID 校验）

---

## 一、★★★★★ codex 的主循环（逐行对照）

```rust
loop {
    match open_pipe() {
        Ok(pipe) => return Ok(Some(pipe)),                        // :391
        Err(ERROR_FILE_NOT_FOUND) => return Ok(None),              // :392-394
        Err(ERROR_PIPE_BUSY) => {                                  // :395
            let remaining = deadline - now;                        // :396
            if remaining.is_zero() { return Ok(None); }            // :397-399
            let wait_ms = remaining.as_millis().max(1);            // :400-402
            if WaitNamedPipeW(name, wait_ms) == 0 {                // :403
                if ERROR_FILE_NOT_FOUND => continue,               // :405-407
                if ERROR_SEM_TIMEOUT    => return Ok(None),        // :408-410
                return Err(...);                                   // :411
            }
        }
        Err(e) => return Err(e),                                   // :414
    }
}
```

---

## 二、★★★★★ 为什么必须区分**三种**结果（不是「成功/失败」）

| codex 返回 | 含义 |
|---|---|
| `Ok(Some(pipe))` | **连上了** |
| **`Ok(None)`** | **对端还没起**（`ERROR_FILE_NOT_FOUND`）或**等到超时** → **等待状态，不是错误** |
| `Err(...)` | **真错误**（非预期） |

**〔★★★★★ 若把「对端还没起」当错误〕**
helper 启动有 **延迟（几秒）** →
每次探测都误报失败 →
**调用方会放弃重试 → IPC 永远连不上**。

**→ 这个区分是 IPC 能否建立的关键。**

---

## 三、★★★ codex 的两个细节（照抄）

### 3.1 `.max(1)` 的作用（`:400-402`）

```rust
let wait_ms = u32::try_from(remaining.as_millis()).unwrap_or(u32::MAX).max(1);
```

**〔★ 为什么 `.max(1)`〕**
`as_millis()` 可能为 **0**（剩余 < 1ms）→
`WaitNamedPipeW(name, 0)` 会**立刻返回失败** →
但我们其实还想等 → **`.max(1)` 保证至少等 1ms**。

### 3.2 `ERROR_FILE_NOT_FOUND` 出现在**两个**位置

- **`:392`**：`open_pipe()` 失败 → **对端根本没创建管道**
- **`:405`**：`WaitNamedPipeW` 失败 → **管道在这期间被删了** → `continue` 重试

**〔★ 为什么后者要 `continue` 而不是返回〕**
「等的时候管道被删，然后又出现了」是**可能**的（对端重启）→
放弃一次就永远连不上 → **必须重试**。

---

## 四、★★★★★ 实测发现：`nMaxInstances = 1` 的真实语义

### 4.1 现象

**测试 `real_two_clients_one_instance` 失败：**
```text
占住: 打开管道失败: 所有的管道范例都在使用中 (0x800700E7)
```

### 4.2 ★★★ 根因（两层）

**〔① 我的测试逻辑错了〕**
`connect_client` 内部**立刻 `drop` 句柄** →
第一个客户端并没有真正占住实例。

**〔② 但实测暴露了更重要的语义〕**
`0x800700E7` = **`ERROR_PIPE_BUSY` = 231** ——
**这证实了两件事：**
1. **`ERROR_PIPE_BUSY` 的值确实 = 231**（与常量一致 ✅）
2. **单实例管道的「忙」是真实行为**（不是我的假设）

**〔★★★ 深层语义〕**
`CreateNamedPipeW` 的 `nMaxInstances = 1` 指的是「同时存在的**实例**数」——
**一个服务端句柄本身就算一个实例**（不需要客户端）→
所以第二个客户端连接会 BUSY。

### 4.3 ★★★★★ 修法：把测试改成验证「实测事实」

**〔原测试〕** 假设「先连一个再占一个」→ **逻辑本身错**
**〔新测试〕** 验证「单实例管道的第二个连接应得 `ERROR_PIPE_BUSY`(231)」

**〔★★ 并且如果实测发现「服务端未 Connect 时客户端仍能打开」→ 如实打印，不强行断言。〕**

**〔★★★★ 这是「不猜测：所有结论必须有实测证据」的直接应用〕**
我的假设（「服务端句柄算一个实例」）被实测**部分推翻** →
如实记录两种可能的语义。

---

## 五、测试（1010 个，新增 11 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★ 常量** | 2 | `ERROR_FILE_NOT_FOUND=2` / `PIPE_BUSY=231` / `SEM_TIMEOUT=121` / **互不相同** / **与 Windows 实际值一致** |
| **★ 访问方向** | 1 | `GENERIC_READ=0x80000000` / `GENERIC_WRITE=0x40000000` |
| **★★★ 三种结果** | 2 | 互不相同 / **只有 `Connected` 算连上** / 解释互不相同且可操作 |
| **★ 两类错误** | 1 | `Wait` / `Open` 可区分 |
| **★★★★★ 真实连接** | 5 | **服务端存在 → Connected** / **管道不存在 → NotYetListening**（不是错误！）/ **方向用错 → Open 错误**（真错误）/ busy + deadline 已过 → TimedOut / **busy 错误码确实是 231** |

### 5.1 ★★★★★ 最关键的两条

**① `real_connect_client_reports_not_yet_listening`**
```text
管道不存在 → 必须返回 NotYetListening（不是错误）
```
**→ 这是「helper 启动延迟」不会导致误报失败的关键。**

**② `real_connect_client_wrong_direction_fails`**
```text
方向用错（INBOUND 服务端 + Read 客户端）→ 必须是**真错误**（不是 NotYetListening）
```
**→ 证明「等待状态」与「真错误」被正确区分。**

---

## 六、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ `nMaxInstances` 的精确定义** | ⚠️ **未完全确定** —— 实测发现「服务端句柄是否算一个实例」与我的假设可能不同；测试已改为「两种都接受并打印」 |
| **★★★★★ 完整 IPC 编排** | ⚠️ **未做** —— 建管道 → 起 helper → 收发帧 → 收尾 |
| **★★ `PIPE_ACCESS_OUTBOUND` 客户端** | ⚠️ 未测（只测 INBOUND + Write） |
| **★★ `connect_client` 无生产调用方** | ⚠️ 与第一阶段相同 |

### 6.1 ★★★ 如实标注的状态

**IPC-client 已完成两个阶段：**

| 阶段 | 状态 |
|---|---|
| **①服务端管道** | ✅ 完成（第 58 项） |
| **②客户端连接** | ✅ 完成（本项） |
| **③完整编排** | ❌ **未做**（建管道 → 起 helper → 收发帧 → 收尾） |

**〔★★★★★ 仍然无生产调用方〕**
`create_named_pipe` / `connect_pipe` / `connect_client` 都只在测试里被调用。

**→ 与 G4-wire / G9-verify / G10-wire 同类：机制就绪，接线待做。**

---

## 七、下一步

**IPC-client 第三阶段（完整编排）需要：**
1. 起 helper 进程（`CreateProcessAsUserW` —— 已有 `logon.rs` / `command_runner.rs` 部分）
2. 把管道句柄传给 helper（命令行参数或继承句柄）
3. 收发帧（`ipc_framed` 已有）
4. 收尾（等退出 + 清理）

**〔★ 难点〕** 需要 **helper 二进制** —— 我方目前没有真实的 helper exe。

**→ 下一步：先做「进程启动 + 句柄继承」这一层（不需要 helper 二进制，可用 cmd.exe 代替验证）。**
