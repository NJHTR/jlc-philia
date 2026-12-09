# G10-wire 实现日志：`read_frame_when_ready`（把「等帧 → 读帧」钉成一体）

**日期**：阶段二第 56 项（**接线项**，非原始缺口）
**来源缺口**：**G10-wire**（`wait_for_complete_frame` 无调用方）
**源码依据**：`codex-rs/windows-sandbox-rs/src/elevated/runner_client.rs:195-209`
```rust
pub(crate) fn read_spawn_ready(&mut self) -> Result<()> {
    crate::framed_io::wait_for_complete_frame(
        &self.pipe_read,
        Instant::now() + RUNNER_SPAWN_READY_TIMEOUT,
    )
    .context("wait for runner spawn_ready")?;                    // ① 先等
    let msg = read_frame(&mut self.pipe_read)?                    // ② 再读
        .ok_or_else(|| anyhow::anyhow!("runner pipe closed before spawn_ready"))?;
    match msg.message {
        Message::SpawnReady { .. } => Ok(()),
        ...
    }
}
```

---

## 一、★★★★★ 接线前的实际状态（必须先核实）

**用脚本扫 `sandbox/src` 全部 `.rs`，找 `read_frame` / `write_frame` 的所有出现：**

```text
ipc_framed.rs:427  [生产] pub fn write_frame<...>(...)          ← 定义
ipc_framed.rs:478  [生产] pub fn read_frame<...>(...)           ← 定义
ipc_framed.rs:896  ... write_frame(&mut buf, &msg)              ← 测试
ipc_framed.rs:898  ... read_frame(buf.as_slice())               ← 测试
（其余全部在 #[cfg(test)] 内）
```

**〔★★★★★ 核实结果〕**
**`read_frame` / `write_frame` 只有「定义 + 测试」使用 ——**
**生产路径上根本没有 IPC 读取。**

**〔★ 这意味着〕**
我方 H2/H3 的 IPC **还没有真正接线** —— 只有帧编解码 + 等待逻辑。

**〔★★ 所以 G10-wire 的正确做法不是「改某个调用方」〕**
而是**提供一个把两步钉在一起的 API**，
让未来接线的调用方**无法**只调 `read_frame` 而漏掉等待。

---

## 二、★★★★★ 为什么必须提供**组合**函数

**〔问题〕** `wait_for_complete_frame` 和 `read_frame` 是**两个独立函数** →
调用方完全可以只用 `read_frame` →
**对端只写一半时永久阻塞**（这正是 `wait_for_complete_frame` 要消除的问题）。

**〔★★★★ 解法〕把两步钉成一个函数 —— 调用方**无法**跳过等待。**

**〔★★ 这是「用 API 形状防止误用」的做法〕**
与 A10 的 `HelperLookup`（**结构上**禁止 PATH 兜底）是同一个思路。

---

## 三、★★★★ 实现

```rust
pub fn read_frame_when_ready<R: Read, T: for<'de> Deserialize<'de>>(
    backend: &mut dyn PeekBackend,
    reader: R,
    deadline: Instant,
    max_frame_len: usize,
) -> Result<Option<T>, ReadReadyError>
```

### 3.1 四类错误必须分开

```rust
pub enum ReadReadyError {
    WaitTimeout { waited_ms: u64 },   // ★ 等不到完整帧
    Peek(String),                     // 窥视失败（管道错误）
    BadFrame(String),                 // 帧头声明长度非法
    Frame(String),                    // 读帧失败（截断 / JSON / IO）
}
```

**〔★★★ 为什么区分 `Peek` 与 `BadFrame`〕**
- **`Peek`** = **环境问题**（管道坏了）→ **可重试**
- **`BadFrame`** = **协议问题**（对端有 bug）→ **不该重试**

**〔★ 怎么区分（实现细节）〕**
`wait_for_complete_frame` 的 `Err` 有两种来源 →
用错误信息前缀 `"帧声明长度"` 判别（这是我方 `frame_is_complete` 的错误文案）。

### 3.2 ★★★ 为什么 `backend` 和 `reader` 要分开传

`PeekNamedPipe` 需要**句柄**；`read_frame` 需要 `Read` ——
**二者指向同一个管道**，但类型不同（`HANDLE` vs `File`）→
用两个参数表达「同一个管道的两种视图」。

**〔★ 若传成两个不同管道〕** 窥视看到的和读到的**不是一回事** →
这正是 codex `runner_client.rs` 里 `pipe_read` **同时用于两者**的原因。

---

## 四、测试（960 个，新增 10 个）

| 组 | 数量 | 覆盖 |
|---|---|---|
| **★★★★★ 正常路径** | 1 | 等帧 → 读帧 → 得消息 |
| **★★★★★ 超时** | 1 | **帧不完整 → 超时返回，不去读帧** |
| **★★ 窥视失败** | 1 | 立即报错，不尝试读帧 |
| **★★★ 错误分类** | 1 | **超长 → `BadFrame`（不是 `Peek`）** |
| **★★★ 截断** | 1 | 窥视说完整但 reader 数据不足 → `Frame` 错误 |
| **★★★ 干净 EOF** | 1 | 空 reader → `Ok(None)` |
| **★★★ 错误可区分** | 1 | 四类解释互不相同 / 只有 `WaitTimeout` 算超时 |
| **★★ 解释质量** | 1 | 超时解释含**时长 + 两种原因** |
| **★★★★★ 真实管道端到端** | 2 | **完整帧读到** / **只写头 → 超时** |

### 4.1 ★★★★★ 怎么证明「超时路径**没有**去读帧」

**〔这是本项最关键的设计〕**
用**空 reader**：
- 若代码**真去读了** → `read_frame` 立刻 EOF → 返回 `Ok(None)` →
  结果会是 **`Ok(None)` 而不是 `Err(WaitTimeout)`**
- 若代码**正确先等** → 帧不完整 → 超时 → `Err(WaitTimeout)`

**→ 一个断言就区分了两种实现。**

### 4.2 ★★★★★ 真实管道端到端（最重要的两个）

| 测试 | 覆盖 |
|---|---|
| **`real_pipe_end_to_end_read_when_ready`** | 写完整帧 → `read_frame_when_ready` 读到**相同的消息** |
| **`real_pipe_end_to_end_timeout_for_header_only`** | **只写长度头** → 必须超时 → **证明不永久阻塞** |

**〔★★ 第二个测试还断言了耗时〕**
```rust
assert!(elapsed < Duration::from_secs(2),
    "★★★★★ 必须在 deadline 附近返回，实际 {elapsed:?}");
```
**→ 若真的永久阻塞，测试会挂到 harness 超时（表现为 hang）→ 也算被抓。**

---

## 五、破坏验证（`break-test-g10w.cjs`）

| # | 破坏 | 期望 |
|---|---|---|
| **①** | **完全跳过等待步骤**（G10-wire 回归） | 抓到 |
| **②** | **超时不返回错误**（当成成功） | 抓到 |
| **③** | 窥视失败误分类为 `BadFrame` | 抓到 |
| **④** | 帧头非法误分类为 `Peek` | 抓到 |
| **⑤** | **帧错误被吞成 `Ok(None)`** | 抓到 |
| **⑥** | `is_timeout` 恒 true | 抓到 |
| **⑦** | 超时解释丢失原因 | 抓到 |
| ⑧ | 只改注释 | 不误报 |

**〔★★★ 场景①是 G10-wire 的**核心回归**〕**
它破坏的正是「有没有真的先等」——
**若抓不到，G10-wire 就等于没接线。**

---

## 六、★ 一次脚手架缺陷的修正

**〔现象〕** 第一版生成脚本里场景⑧的 `from` 和 `to` **完全相同**。

**〔为什么这是缺陷〕**
`orig.replace(from, to)` 在 `from === to` 时**返回同一字符串** →
脚本判为 `anchor mismatch` → **场景不计入结果** → 最终判读会失败。

**〔修法〕**
1. 场景函数加前置检查：`if (from === to) { ...invalid scenario...; return false; }`
2. 场景⑧改成**真正无害的改动**（`pub enum ReadReadyError {` → 加注释）

**〔★ 教训〕**
**「无害改动」场景必须**真的有改动** —— 否则它不是「无害」而是「无操作」。**

---

## 七、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ 真实调用方仍未接线** | ⚠️ `read_frame_when_ready` **本身也没有生产调用方** |
| **★★★ IPC 客户端整体缺失** | ⚠️ H2/H3 的 IPC **客户端**（建管道 → 起 helper → 收发帧）**尚未实现** |
| **★★ `RUNNER_SPAWN_READY_TIMEOUT` 的值** | ⚠️ codex 用了具名常量，我方调用方传什么未定 |

### 7.1 ★★★★★ 必须诚实标注的状态

**本项做的是「提供一个不会误用的 API」，但：**

```text
read_frame_when_ready  —— 没有生产调用方
read_frame             —— 也没有生产调用方
write_frame            —— 也没有生产调用方
wait_for_complete_frame—— 现在有了内部调用方（read_frame_when_ready）
```

**〔这意味着〕**
- ✅ **三个原语已合成一个安全入口**（调用方无法漏掉等待）
- ✅ 端到端真实管道验证
- ❌ **整个 IPC 客户端还没接进业务流程**

**〔★★★ 这与 G4-wire / G9-verify / G5-elevated 是**同一类**〕**
但更根本：**IPC 客户端本身缺**，不只是「少一个调用点」。

**〔★ 为什么本项仍值得做〕**
**「把两个可能被误用的原语合成一个安全入口」本身就是改进** ——
未来接 IPC 客户端时，**只能**用这个入口，不会退回「只调 `read_frame`」。

**→ 记为 `IPC-client`（比 G10-wire 更准确的缺口名）。**

---

## 八、下一步

**剩余缺口（全部为接线/环境类）：**
| # | 缺口 | 性质 |
|---|---|---|
| **IPC-client** | IPC 客户端整体未实现（建管道/起 helper/收发帧） | **大块** |
| G5-elevated | 提权端到端未实测 | 环境限制 |
| G4-wire | 哈希未注入 + 门禁无调用方 | 接线 |
| G9-verify | WFP 读回校验 | 需提权 |
| G8-fqdn | `USERDNSDOMAIN` 死代码 | **清理（可做）** |

**→ 下一步：G8-fqdn（最简单的清理），然后评估 IPC-client 的规模。**
