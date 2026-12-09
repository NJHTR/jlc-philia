# IPC-client 第四阶段实现日志：完整编排

**日期**：阶段二第 62 项（**接线项**，IPC-client 的收官阶段）
**来源缺口**：IPC-client（第四阶段：完整编排）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs`
- **`:351`**（`spawn_runner_transport` —— 编排主函数）
- **`:375`**（`pipe_pair()`）
- **`:377-382`**（创建 `pipe_write`，`PIPE_ACCESS_OUTBOUND`）
- **`:383-389`**（创建 `pipe_read`，`PIPE_ACCESS_INBOUND`）
- `:399-404`（命令行）
- `:420-437`（启动）
- `:449-451`（持有句柄 + PID）
- **`:452-455`**（`RunnerTransport { pipe_write, pipe_read }`）
- **`:462-463`**（连接两个管道，校验 PID）
- **`:470`**（失败时 `TerminateProcess`）

---

## 一、★★★★★ 一个关键发现：双向通信 = **两条单向管道**

```rust
// codex :377-389
let pipe_write = create_named_pipe(&pipe_in_name,  PIPE_ACCESS_OUTBOUND, ...); // 我方写
let pipe_read  = create_named_pipe(&pipe_out_name, PIPE_ACCESS_INBOUND,  ...); // 我方读
```

**〔★★★★ 方向必须「相反」〕**
- `pipe_write`：我方写 → 服务端只写 → **`PIPE_ACCESS_OUTBOUND`**
- `pipe_read`：我方读 → 服务端只读 → **`PIPE_ACCESS_INBOUND`**

**〔★ 若搞反〕** 客户端打开会被拒（实测：方向错 → `ERROR_ACCESS_DENIED`）。

**〔★★ 命名映射〕**
codex 的 `pipe_pair()` 返回 `(base-in, base-out)`；
`:377` 用**第一个**（`-in`）创建 `pipe_write` →
**`-in` 是「helper 的输入」= 我方写。**

---

## 二、★★★★★ `HelperSpawner` trait：把不可测的部分挤到最薄一层

```rust
pub trait HelperSpawner {
    fn spawn(&mut self, pipe_in: &str, pipe_out: &str) -> Result<u32, String>;
    fn terminate(&mut self, pid: u32) -> Result<(), String>;
}
```

**〔★★★★★ 为什么必须抽 trait〕**
`spawn_helper` 的**成功路径无法测**（需明文密码）→
若编排直接调用它 → **整条链路都不可测**。

**〔★★ 抽 trait 后〕** 用 mock 后端即可测「编排逻辑」（顺序 / 错误传播 / 清理）。

**〔★★★★ 这是「把不可测的部分挤到最薄一层」的做法。〕**

---

## 三、★★★★★ `MockSpawner` 可以**真的连上管道**

**〔这是本项最巧妙的设计〕**
`spawn` 收到的**正是两个管道名** →
mock 可以打开客户端句柄 →
于是 `connect_pipe` 走 `AlreadyConnected` + PID 校验通过 →
**成功路径与失败路径都可测**。

```rust
if self.connect {
    // pipe_in 的服务端是 OUTBOUND（服务端写）-> 客户端读
    let c1 = open_pipe_client_raw(pipe_in,  ClientAccess::Read.desired_access());
    // pipe_out 的服务端是 INBOUND（服务端读）-> 客户端写
    let c2 = open_pipe_client_raw(pipe_out, ClientAccess::Write.desired_access());
    ...
}
```

**〔★★★★ 副作用：这条同时验证了「管道方向正确」〕**
若 `orchestrate` 把方向搞反 → mock 打不开客户端句柄 →
`spawn` 返回错误 → **测试抓到方向错误**。

---

## 四、★★★★★ 失败清理：必须 `terminate`

```rust
if let Err(e) = connect_result {
    let _ = spawner.terminate(helper_pid);
    return Err(e);
}
```

**〔★★★ 为什么必须〕**
连接失败时 helper **已经在跑** → 它会一直等管道 →
留下**孤儿进程**（持有资源、可能是提权进程）。

**〔★ 管道由 drop 自动关闭 → 不需要显式清理。〕**

**〔★★ 但 spawn 失败时**不该** terminate〕**
helper 根本没起来 → terminate 无意义（且有误杀别的进程的风险）。

---

## 五、测试（1035 个，新增 5 个）

| 测试 | 覆盖 |
|---|---|
| `orchestration_errors_are_distinct` | 四类错误可区分 + 各说明阶段 |
| **`orchestration_success_returns_session`** | **成功路径**（mock 真连管道 + PID 匹配） |
| **`orchestration_spawn_failure_does_not_terminate`** | spawn 失败 → **不该** terminate |
| **`orchestration_connect_failure_terminates_helper`** | ★★★★★ **连接失败 → 必须 terminate**（防孤儿进程） |
| **`orchestration_passes_correct_pipe_names`** | **`pipe_in` 是 `-in`**（照 codex `:377` 用第一个） |

### 5.1 ★★★★★ 最关键的一条：连接失败必须 terminate

**〔怎么造连接失败〕**
mock **真的连上**管道（避免 `ConnectNamedPipe` 阻塞）+ 返回**错误的 PID**（本进程 PID + 1）→
`connect_pipe` 的 PID 校验失败 → `Connect` 错误 → 走到 `terminate`。

**〔★ 断言〕**
```rust
assert_eq!(s.terminate_calls, 1, "★★★★★ 连接失败必须 terminate helper（否则孤儿进程）");
```

---

## 六、★★★ 一次工程失误：写了一半的草稿

**〔过程〕**
1. 我先写了一个 WIP 测试脚本 → 里面有几处**明显的语法错误**（`pid: Option<u32>;` 用了分号）
2. 但那个 `.cjs` 脚本**自身**有语法错误 → **根本没执行** → 没有污染源文件
3. 我核实了「MockSpawner 未插入」→ **源码干净**
4. 然后用**逐行数组**方式重新写了一份正确的

**〔★★ 教训〕** 写大段 Rust 代码到 JS 数组时，**必须先在草稿里检查语法**，
不要指望「写进去再修」—— 因为多轮转义会让修改变得很难。

**〔★ 另一条教训〕** 每次插入后**立即验证**（`MockSpawner 已插入: 否（干净）`）——
这次正是靠这个验证发现「草稿没执行」，避免了误判。

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `RealSpawner` 的成功路径** | ⚠️ **无法测**（需明文密码）—— 但**编排逻辑**已被 mock 完整覆盖 |
| **★★★ 收发帧（`read_frame_when_ready`）未接入编排** | ⚠️ 编排目前只到「返回会话」；收发帧是下一步 |
| **★★ 收尾（等退出 / 清理）未实现** | ⚠️ `terminate` 有了，但「正常等退出」没有 |
| **★★★ `orchestrate` 无生产调用方** | ⚠️ 同前三个阶段 |

### 7.1 ★★★★★ 如实标注的状态

**IPC-client 已完成四个阶段：**

| 阶段 | 状态 |
|---|---|
| ① 服务端管道 | ✅ 第 58 项 |
| ② 客户端连接 | ✅ 第 59 项 |
| ③ 进程启动 | ✅ 第 61 项 |
| **④ 完整编排（建管道→启动→连接）** | ✅ **本项** |
| ⑤ 收发帧接入 | ❌ **未做** |
| ⑥ 收尾（等退出） | ❌ **未做** |

**〔★★★★ 仍然无生产调用方〕**
`create_named_pipe` / `connect_pipe` / `connect_client` / `spawn_helper` / **`orchestrate`**
**全部只在测试里被调用。**

---

## 八、下一步

**第五阶段（收发帧接入）：**
```rust
// 在 IpcSession 上加方法
impl IpcSession {
    fn send(&mut self, msg: &T) -> Result<(), ...>       // write_frame(write_pipe)
    fn recv(&mut self, deadline) -> Result<Option<T>, ...> // read_frame_when_ready
}
```

**〔★ 可做性〕** 完全可测 ——
`write_frame` 和 `read_frame_when_ready` 都已实现且有测试；
用 mock spawner（真连管道）即可端到端验证收发。

**→ 下一步：第五阶段「收发帧接入」。**
