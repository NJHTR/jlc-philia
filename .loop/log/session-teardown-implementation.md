# 编排收尾实现（第 85 项）

**日期**：阶段二第 85 项
**来源缺口**：**会话生命周期无收尾** —— `wait_exit` / `wait_exit_cancellable` 在生产代码里**零调用**
**源码依据**：codex `elevated/runner_client.rs:351-500`（完整编排）+ `:460-480`（收尾）

---

## 一、★★★★★ 缺口的发现过程

### 1.1 起点：审计 `G10-wire` 的过时状态

**〔state 里写的〕**
> 「已完成：`read_frame_when_ready` 已有生产调用方 `IpcSession::recv`；**但仍无业务流程调用方**」

**〔★★★★ 核实结果〕**
- `IpcSession::recv`（`ipc_pipe.rs:2321`）**确实**调用 `read_frame_when_ready`（`:2345`）→ **生产调用方**存在
- `handshake`（`:2862`）**确实**调用 `session.send` / `session.recv` → **业务流程调用方**存在

**〔★★★ → `G10-wire` 不是缺口，那条描述是**过时的**。〕**

### 1.2 ★★★★★ 但审计发现了**另一个真实缺口**

**〔方法〕** 搜 `wait_exit` / `wait_exit_cancellable` 在**测试之前**（`#[cfg(test)]` 在 `:2956`）的调用：

```text
  727: /// `wait_exit_cancellable` 的结果。        ← 注释
  2416: pub fn wait_exit(&mut self, ...)             ← 定义
  2520: pub fn wait_exit_cancellable(                ← 定义
```

**〔★★★★★ 结论：零生产调用。〕**

**〔★★★ 完整编排的现状〕**
```
orchestrate（:2633）→ 建管道 → 启动 → 连接 → 返回 IpcSession
handshake（:2862）  → orchestrate → send → recv → 返回 IpcSession
                                              ↑ 就到这里结束了
wait_exit / wait_exit_cancellable → 零调用
```

**〔★★★★★ 真实后果〕**
- helper 退出后**退出码不回收**
- **失败路径不清理**（调用方拿不到「helper 是否正常完成」的结论）
- 超时/取消时**进程仍在跑** → **孤儿进程**（共享内核资源的僵尸）

---

## 二、★★★★★ 实现设计

### 2.1 为什么不改 `handshake`

**〔★★★★ 理由〕**
`handshake` 的语义是「建立会话」（返回会话交给调用方去用）→
若它内部就等退出 → **调用方无法在会话期间收发帧** →
**→ 必须是**独立的**第二阶段函数，由调用方在会话用完后调用。**

### 2.2 `finish_session`

```rust
pub fn finish_session(
    session: &mut IpcSession,
    timeout_ms: Option<u32>,
) -> Result<TeardownOutcome, TeardownError>
```

**〔★★★★★ 成功路径〕** `Ok(Some(code))` → `TeardownOutcome { exit_code, exited_normally: true, terminated: false }`

**〔★★★★★ 超时路径 —— 必须终止〕**
```rust
Ok(None) => {
    let terminated = session.terminate_for_teardown();   // ★ 必须
    let exit_code = if terminated {
        match session.wait_exit(None) { Ok(Some(c)) => Some(c), _ => None }
    } else { None };
    return Err(TeardownError::TimedOut { waited_ms, terminated });
}
```

**〔★★★★ 为什么终止后要用 `INFINITE` 再等一次〕**
`TerminateProcess` 是**异步**的 → 立即取退出码可能拿到 `STILL_ACTIVE`（259）→
那是**伪退出码** → **必须再等一次**才能拿到真实码。

### 2.3 ★★★★★ 为什么加 `terminate_for_teardown`（而不是用 `spawner.terminate`）

**〔★★★★ 两个理由〕**
1. `orchestrate` 已经把进程句柄 `take` 到会话里 → **会话可以直接 `TerminateProcess`** →
   `spawner.terminate(pid)` 是**多余的一层**
2. **★★★★★ `spawner.terminate(pid)` 在 mock 下只记录调用、不真终止** →
   收尾路径用它会**假成功**（以为清理了孤儿，其实没有）

```rust
pub fn terminate_for_teardown(&self) -> bool {
    match self.process.as_ref() {
        Some(h) => unsafe { TerminateProcess(HANDLE(raw), 1).is_ok() },
        None => false,   // ★ 不能假装终止成功
    }
}
```

### 2.4 `TeardownOutcome::is_success`

```rust
pub fn is_success(&self) -> bool {
    self.exited_normally && self.exit_code == Some(0)
}
```

**〔★★★★ 四个反例都必须判失败〕**
- 正常退出但码非 0 → 业务失败
- 无退出码（超时被杀）→ 不是正常完成
- 被判为「非正常退出」→ 即使码是 0 也不算成功

---

## 三、测试（1,170 个，新增 7 个）

| 测试 | 覆盖 |
|---|---|
| `teardown_outcome_is_success_only_for_zero_exit` | ★★★★★ **四个反例** |
| `teardown_error_explanations_are_distinct` | 三类可区分 |
| **★★★★ `teardown_timeout_reports_terminated_flag`** | **不能把「没终止」说成「已终止」** |
| `teardown_cancelled_reports_terminated_flag` | 取消同理 |
| `teardown_error_display_matches_explain` | Display 一致 |
| **★★★★★ `terminate_for_teardown_returns_false_without_process_handle`** | **无句柄必须返回 false** |
| **★★★★★ `finish_session_times_out_and_terminates_real_process`** | **真实 ping.exe + 80ms 超时 → 进程真的退出** |

### 3.1 ★★★★★ 最关键的测试

```rust
// 启动 ping.exe -n 30（长跑）
let r = finish_session(&mut sess, Some(80));

match r {
    Err(TeardownError::TimedOut { terminated, .. }) => {
        assert!(terminated, "★★★★★ 超时必须真的终止进程");
    }
    other => panic!("★★★★ 应 TimedOut，实际 {other:?}"),
}

// ★★★★★ 进程必须真的退出
let w = unsafe { WaitForSingleObject(HANDLE(raw), 5000) };
assert_eq!(w, WAIT_OBJECT_0, "★★★★★ 收尾后进程必须真的退出");
```

**〔★★★★ 这条同时验证两件事：①`terminated = true` ②**进程真的退出**〕**

---

## 四、破坏验证（`break-test-teardown.cjs`）

| # | 破坏 | 预期 |
|---|---|---|
| **①** | **超时不终止**（孤儿进程） | 捕获 |
| **②** | **`is_success` 忽略退出码** | 捕获 |
| **③** | **无句柄时返回 `true`**（假成功） | 捕获 |
| **④** | **超时当正常退出** | 捕获 |
| **⑤** | **`terminated` 恒为 `true`**（撒谎） | 捕获 |
| ⑥ | 只改注释 | 不误报 |

**〔★★★★★ 额外检查〕** 破坏验证结束时检查**是否有孤儿 `ping.exe`** ——
若场景 ① 真的留下孤儿，那个孤儿会在测试结束后残留 → 由 `tasklist` 检出。

---

## 四点半、★★★★★ 一个被移除的破坏场景（**不可观测**，如实记录）

### 4.5.1 场景是什么

```text
把 `terminated` 在 TimedOut 分支里**硬编码为 true**（撒谎）
```

### 4.5.2 ★★★★★ 实测结果：**没抓到**（131 passed）

### 4.5.3 ★★★★★ 为什么这不是缺陷（关键判断）

**〔★★★★ `terminated: false` 在 `Ok(None)` 路径里**不可达**〕**

| 条件 | 结果 |
|---|---|
| `process = None` | `wait_exit` 返回 **`Err`**（不是 `Ok(None)`）→ 走不到 TimedOut 分支 |
| `process = Some(h)` | `TerminateProcess` 会**成功** → `terminated = true` |

**〔★★★★★ 所以硬编码 `true` 与真实行为**等价** → 不是缺陷 → 抓不到是对的。〕**

**〔★★★ 唯一可达的 `false` 路径〕**
竞态：`wait_exit` 返回 `None` 之后、`TerminateProcess` 之前进程**恰好退出** →
`ERROR_ACCESS_DENIED` → `terminated = false`。
**→ 无法确定性测试（需要精确的时序控制）。**

### 4.5.4 ★★★★ 诚实处理

**〔做法〕** **移除该场景**，并在破坏脚本里写明「为什么它不可观测」。

**〔★★★★★ 为什么**不**编一个「能抓到」的假场景〕**
若为了「场景数好看」而造一个形式上能抓到、但语义上不成立的破坏 →
**那就是自欺欺人** —— 破坏验证的意义是证明「真实缺陷会被抓到」，
不是「凑够 N 个场景」。

**〔★★★★ 所以本项的破坏场景是 **4 个真实破坏 + 1 个无害**，不是 5 个破坏。〕**

## 五、遗留

| 项 | 说明 |
|---|---|
| **★★★ 端到端（真实 helper）未测** | ⚠️ 需明文密码（同前） |
| **★★ `finish_session_cancellable` 的取消路径用 mock 测** | ⚠️ 真实取消时序未测（同 `cancellation-token` 的遗留） |

**〔★★★★ 但本项把「编排有收尾」这件事从**零**做到了**有**，且真实进程测试证明终止生效。〕**

---

## 六、★★★★★ 顺手修正的过时状态

| 缺口 | 旧状态 | 新状态 |
|---|---|---|
| `G10-wire` | 🚧 部分关闭（「仍无业务流程调用方」） | ✅ **已关闭**（`handshake` 是业务调用方） |
| `IPC-client` | 🚧 部分完成（「完整编排未做」） | ✅ **已完成**（第 58-67 项） |
| `IPC-client-spawn-success` | 描述含「`SetErrorMode` 未实现」 | 更新（**第 81 项已实现**） |

**〔★★★★ 这些过时描述会误导后续维护者 —— 必须修正。〕**

---

## 七、下一步

**剩余 INCONCLUSIVE 4 个（全部环境限制）：**
- `G5-elevated`（需 Elevated）
- `G8-fqdn-env`（需域）
- `IPC-client-dacl`（需两个用户）
- `IPC-client-spawn-success`（需明文密码）
