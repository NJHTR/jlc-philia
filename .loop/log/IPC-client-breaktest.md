# IPC-client 破坏验证日志（补做 + 三个真实覆盖缺口）

**日期**：阶段二第 60 项（**破坏验证补做** —— 第 58/59 项提交时漏做）
**覆盖模块**：`sandbox/src/ipc_pipe.rs`（IPC-client 第一/二阶段）

---

## 一、★★★ 为什么本项是「补做」

**第 58 项（服务端管道）和第 59 项（客户端连接）提交时**没有跑破坏验证** ——**
这违反了流程要求「写实现 → 写单测 → **破坏验证** → 构建产物检查 → log → state → commit」。

**→ 本轮补做，并如实记录这个流程违规。**

---

## 二、★★★★★ 一开始就发现一个**映射错误**

```text
.bt-backup-ipc': 'sandbox/src/ipc_framed.rs'   ← ★ 错误！应该是 ipc_pipe.rs
```

**〔根因〕** 早前某个轮次已用 `.bt-backup-ipc` 这个名字给 `ipc_framed.rs`（G10 轮），
我的新映射因「已存在」被跳过。

**〔★★★★ 后果〕** 若破坏测试中断 → 检查脚本会去恢复 `ipc_framed.rs`（**错误文件**）→
`ipc_pipe.rs` 保持**被破坏状态** → **下次构建会用被污染的源码**。

**〔修法〕** 改用不冲突的名字 `.bt-backup-ipcp`，并删除错误映射。

---

## 三、★★★★★ 第一轮：13/18 符合预期，5 个不符

### 3.1 两个「我标错了」

| 场景 | 我标的期望 | 实测 |
|---|---|---|
| **2** in/out 不共享 base | 不可观测 | **被抓到了**（2 个测试失败） |
| **4** SDDL 授权 Everyone | 不可观测 | **被抓到了**（`real_create_named_pipe_rejects_bad_sid`） |

**〔★ 教训〕「不可观测」的判断需要实测验证，不能凭推理。**
—— 我以为「测试都用 Everyone，所以改成 Everyone 没影响」，
但 `real_create_named_pipe_rejects_bad_sid` 用**非法 SID** 测，
改成硬编码 Everyone 后**非法 SID 不再被检测** → 被抓到。

### 3.2 三个**真实的覆盖缺口**

| 场景 | 破坏内容 | 结果 |
|---|---|---|
| **11** | `ERROR_PIPE_BUSY` 分支禁用 | ❌ 没抓到 |
| **12** | `ERROR_SEM_TIMEOUT` 未正确映射 | ❌ 没抓到 |
| **14** | `deadline` 检查被忽略 | ❌ 没抓到 |

---

## 四、★★★★★ 定位缺口根因（分两步）

### 4.1 第一步：补 BUSY 分支测试

**〔发现〕** 现有测试**从未进入 `connect_client` 的 BUSY 分支：**
- `real_connect_client_succeeds_when_server_exists` → Ok 分支
- `real_connect_client_reports_not_yet_listening` → FILE_NOT_FOUND 分支
- `real_connect_client_wrong_direction_fails` → Open 错误分支
- `real_busy_error_code_is_231` → **直接调** `open_pipe_client_raw`，**不经** `connect_client`

**〔修法〕** 加 3 个测试，构造「服务端存在 + 实例被占」：
```rust
fn setup_busy_pipe() -> (OwnedHandle, OwnedHandle, String)
```

**〔实测〕** 3 个新测试通过（34 passed）。

### 4.2 第二步：手工验证 11/12/14

```text
=== 11 PIPE_BUSY branch disabled ===   connect_client_enters_busy_branch FAILED  ✅
=== 12 SEM_TIMEOUT not mapped ===      ok 34 passed, 0 failed              ❌
=== 14 deadline check disabled ===     ok 34 passed, 0 failed              ❌
```

**→ 11 抓到了（BUSY 分支现在可达），但 12/14 仍抓不到。**

### 4.3 ★★★★★ 第三步：探针实测，找到真正的根因

**〔探针输出〕**
```text
wait_named_pipe(10ms) = Err(121)      ← 确实返回 SEM_TIMEOUT
wait_named_pipe(50ms) = Err(121)
open_pipe_client_raw = Some(231)      ← BUSY
connect_client(30ms deadline) = Ok(TimedOut), elapsed=31.97ms
deadline 之后 remaining = 0ns, is_zero = true
```

**〔★★★ 关键结论〕**
`WaitNamedPipeW` **确实返回 121**，`remaining.is_zero()` **确实为真**——
**两处代码都被执行了。**

**〔★★★★★ 那为什么破坏抓不到？〕**

**因为 `TimedOut` 有**两条**产生路径：**
1. `remaining.is_zero()` → 直接返回 `TimedOut`（**场景 14 破坏这条**）
2. `ERROR_SEM_TIMEOUT` → 返回 `TimedOut`（**场景 12 破坏这条**）

**→ 破坏任一条，另一条仍能返回 `TimedOut` → 断言仍 pass！**

**〔★★★★★ 这是真实的测试设计缺陷：只断言「结果」，没断言「走了哪条路」。〕**

---

## 五、★★★★★ 修法：让两条路径**可区分**

```rust
pub enum ConnectClientOutcome {
    Connected,
    NotYetListening,
    /// 〔★★★★★ 为什么带 reason〕
    /// 原实现只有 `TimedOut` 一个变体 —— 但它有两条产生路径：
    /// ①remaining.is_zero()（deadline 已到）
    /// ②ERROR_SEM_TIMEOUT（WaitNamedPipeW 等超时）
    /// → 破坏任一条，另一条仍返回 TimedOut → 测试无法区分 → 破坏抓不到。
    TimedOut { reason: TimeoutReason },
}

pub enum TimeoutReason {
    /// remaining.is_zero() —— deadline 已到，**没有**调用 WaitNamedPipeW。
    DeadlineExhausted,
    /// ERROR_SEM_TIMEOUT —— WaitNamedPipeW 等满了 wait_ms 仍无实例。
    WaitSemTimeout,
}
```

**〔★★★ 测试改为精确断言来源〕**
```rust
// deadline 已过 → 必须走 DeadlineExhausted（不应调用 WaitNamedPipeW）
assert_eq!(reason, TimeoutReason::DeadlineExhausted);

// future deadline + 永久占用 → 必须走 WaitSemTimeout（证明 WaitNamedPipeW 被调用）
assert_eq!(reason, TimeoutReason::WaitSemTimeout);
```

**〔★★ 这是「让不可区分的结果变得可区分」的一般性做法。〕**

### 5.1 ★★★★★ 实测验证修复有效

```text
=== 11 PIPE_BUSY branch disabled ===   connect_client_enters_busy_branch FAILED  ✅
=== 12 SEM_TIMEOUT mapped to wrong rea === connect_client_busy_with_future_deadline FAILED ✅
=== 14 deadline check disabled ===     connect_client_enters_busy_branch FAILED  ✅
```

**→ 三个全部抓到。**

---

## 六、★★ 两次破坏脚本自身的语法错误

| 场景 | 错误 | 根因 |
|---|---|---|
| **12** | `unexpected closing delimiter` | `to` 里把 `from` 整段又包含进来（重复） |
| **14** | `expected value, found struct variant` | `to` 还是旧的无 `reason` 版本 |

**〔★ 这是「破坏代码本身有 bug」，不是实现缺陷 → 修破坏脚本。〕**

---

## 七、★★★ 结果汇总

| 场景 | 破坏内容 | 结果 |
|---|---|---|
| 1 | 管道名 nonce 改回非定长 | ✅ |
| 2 | in/out 不共享 base | ✅（修正期望） |
| 3 | SDDL 无 ACE（默认 DACL） | ✅ 8 个测试 |
| 4 | SDDL 授权 Everyone | ✅（修正期望） |
| 5 | `ERROR_PIPE_CONNECTED` 当失败 | ✅ 3 个测试 |
| **6** | **客户端 PID 校验移除** | ✅ |
| **7** | **PID 校验取反** | ✅ 3 个测试 |
| **8** | **CSPRNG 换成常量** | ✅ 14 个测试 |
| 9 | CSPRNG 失败被忽略 | ✅ 不可观测（本环境不会失败） |
| **10** | **`FILE_NOT_FOUND` 当错误** | ✅ |
| **11** | **BUSY 分支禁用** | ✅ **补测试后抓到** |
| **12** | **SEM_TIMEOUT 映射错误** | ✅ **加 reason 后抓到** |
| 13 | `wait_ms` 未 clamp | ✅ 不可观测 |
| **14** | **deadline 被忽略** | ✅ **加 reason 后抓到** |
| **15** | **访问方向被忽略** | ✅ 3 个测试 |
| **16** | **`ERROR_PIPE_BUSY` 常量错** | ✅ 2 个测试 |
| **17** | **`is_connected` 恒 true** | ✅ |
| 18 | 只改注释 | ✅ 不误报 |

---

## 八、★★★★★ 三个工程教训

### 8.1 「不可观测」必须实测验证
场景 2/4 我标「不可观测」，实测**都被抓到**。
**→ 推理不等于实测。**

### 8.2 「结果相同但路径不同」是隐蔽的覆盖缺口

**〔这是本项最重要的发现〕**
`TimedOut` 由两条路径产生 → 破坏任一条，结果**看起来一样** →
**测试无法区分 → 破坏静默逃逸**。

**〔★★★★ 一般性教训〕** 当一个函数的返回值可以由**多条路径**产生时，
**必须让路径可区分**（加字段/加枚举变体），否则测试只能验证「结果范围」，
不能验证「走对了路」。

### 8.3 映射表的名字冲突会导致**静默的错误恢复**

`.bt-backup-ipc` 重名 → 我的映射被跳过 → 中断时会恢复**错误的文件**。
**→ 映射表必须检查名字唯一性。**

---

## 九、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★ `nMaxInstances` 精确语义** | 仍未完全确定（见第 59 项） |
| **★ 完整 IPC 编排** | 仍未做 |
| **★ `PIPE_ACCESS_OUTBOUND`** | 未测 |

---

## 十、★ 流程违规记录（如实）

**第 58/59 项提交时漏做破坏验证** ——
这违反了「每步都要破坏验证」的约束。

**〔本项补做了，并额外发现了 3 个真实覆盖缺口和 1 个映射错误。〕**
**〔→ 漏做破坏验证的代价是：3 个测试缺口 + 1 个映射错误可能长期潜伏。〕**
