# Job Object 接线日志（第 71 项）

**日期**：阶段二第 71 项
**前置**：第 70 项实现了 `JobObject`（未接线）
**目标**：把 `JobObject` 接入 `RealSpawner`

---

## 一、★★★★★ 关键前提：`CreateProcessWithLogonW` 是否支持 `CREATE_SUSPENDED`

### 1.1 为什么这是前提

**〔★★★★★ 要让 Job **可靠地**覆盖子孙，必须在进程开始运行**之前**加入〕**
否则进程已经派生的子进程不在 Job 里 → `TerminateJobObject` 杀不到。

**〔★ 需要 `CREATE_SUSPENDED`：挂起 → assign → 恢复。〕**

### 1.2 ★★★★★ 源码证据（Windows SDK）

**`WinBase.h:7802-7814`（SDK 10.0.26100.0）：**
```c
BOOL WINAPI CreateProcessWithLogonW(
    _In_ LPCWSTR lpUsername,
    _In_opt_ LPCWSTR lpDomain,
    _In_ LPCWSTR lpPassword,
    _In_ DWORD dwLogonFlags,
    _In_opt_ LPCWSTR lpApplicationName,
    _Inout_opt_ LPWSTR lpCommandLine,
    _In_ DWORD dwCreationFlags,        // ← 类型是 DWORD，头文件不限制取值
    ...
);
```

**〔★★★ 结论（INCONCLUSIVE）〕**
头文件的 `dwCreationFlags` 是 `DWORD`，**没有**在类型层面排除 `CREATE_SUSPENDED`，
但**"类型是 DWORD" ≠ "运行时接受所有标志"** → **无法从头文件推出结论。**

### 1.3 ★★★★★ 实测尝试（失败）

**〔写了探针 `probe_suspended_logon.rs`〕**
用 `ResumeThread` 的返回值判定是否真挂起（返回 1 = 挂起计数为 1）。

**〔★★★★ 失败原因〕**
`CreateProcessWithLogonW` **需要明文密码** →
环境里没有沙箱账户密码 →
探针输出 `SKIP: JLC_PROBE_PASSWORD 未设置`。

**〔★★ 本机有 `CodexSandboxOffline` / `CodexSandboxOnline` 账户（已启用），
但密码未知；当前非管理员，无法创建测试账户。〕**

### 1.4 ★★★★★ codex 的做法（对照）

**`runner_client.rs:431-432`：**
```rust
windows_sys::Win32::System::Threading::CREATE_NO_WINDOW
    | windows_sys::Win32::System::Threading::CREATE_UNICODE_ENVIRONMENT,
```

**〔★★★★★ 重要发现：codex 的 helper 启动路径**也没有**传 `CREATE_SUSPENDED`，也没有用 Job Object。〕**

**〔★★ codex 的 Job Object 用在 `process.rs` / `conpty` 里，那些走 `CreateProcessAsUserW`（不是 `CreateProcessWithLogonW`）。〕**

**〔★★★★ 结论：codex 的 `CreateProcessWithLogonW` 路径同样没有 Job Object 保护。〕**

### 1.5 ★★★★★ 最终决策

**〔默认关闭 Job〕**
因为 `CREATE_SUSPENDED` 是否被接受**无法实测** →
不猜测 → **默认 `None`（退回 `TerminateProcess`）**，由调用方显式 `with_job()` 启用。

**〔★★ 启用后仍有的限制（如实标注）〕**
进程已经在运行 → 若它已派生子孙 → 那些子孙不在 Job 里 →
**不是完美隔离**，但比「只杀根进程」明显更好。

**〔★★★★ 为什么仍然值得接入〕**
helper 启动后要**先连管道**才继续 →
从 `CreateProcess` 到 `assign` 的窗口极短 →
**大多数情况下子进程还没起来**。

---

## 二、★★★ 接线实现

### 2.1 `RealSpawner` 加 `job: Option<JobObject>`

```rust
pub struct RealSpawner {
    pub exe: String,
    pub cwd: String,
    pub creds: HelperCredentials,
    process: Option<OwnedHandle>,
    thread: Option<OwnedHandle>,
    pid: u32,
    /// ★★★★★ Job Object（终止整棵进程树）—— 默认 None
    job: Option<JobObject>,
}
```

### 2.2 `with_job()` 显式启用

```rust
pub fn with_job(mut self) -> Result<Self, String> {
    self.job = Some(JobObject::create_without_breakaway()?);
    Ok(self)
}
```

### 2.3 `spawn()` 成功后尽力加入

```rust
if let Some(job) = self.job.as_ref() {
    let h = HANDLE(process.as_raw_handle() as *mut c_void);
    let _ = job.assign_process(h);   // 失败不致命
}
```

### 2.4 ★★★★★ `terminate()` 优先用 Job

```rust
if let Some(job) = self.job.as_ref() {
    if job.terminate().is_ok() {
        return Ok(());      // ★ 杀掉整棵树
    }
    /* Job 失败 -> 继续走 TerminateProcess 兜底 */
}
let Some(process) = self.process.as_ref() else { return Ok(()) };
...TerminateProcess...
```

**〔★★★★ 为什么优先 Job〕**
`TerminateProcess` 只杀根进程 → 子进程存活 → **孤儿进程**。

---

## 三、测试（1094 个，新增 3 个）

| 测试 | 覆盖 |
|---|---|
| **`real_spawner_job_is_opt_in`** | **默认 `job.is_none()`**（诚实标注） |
| `real_spawner_with_job_creates_a_job` | `with_job()` 真的创建 Job |
| **★★★★★ `real_spawner_terminate_with_job_kills_tree`** | **接线后 terminate 杀整棵树** |

### 3.1 ★★★★★ 最关键的测试

```rust
// 手搓 RealSpawner（绕过 spawn_helper 需密码的限制）
CreateProcessW(..., CREATE_SUSPENDED)    // cmd.exe /c ping（会派生 ping）
job.assign_process(pi.hProcess)
NtResumeProcess(...)
sleep(700ms);
assert!(job.member_pids().contains(&cmd_pid));

let mut spawner = RealSpawner { ..., process: Some(...), job: Some(job) };

spawner.terminate(pi.dwProcessId).expect("terminate 应成功");
sleep(500ms);
assert_eq!(spawner.job.as_ref().unwrap().member_pids().unwrap().len(), 0,
    "Job 应杀掉所有成员，残留 {after:?}");
```

**〔★★★★ 这验证了「接线后 terminate 走 `TerminateJobObject` 而非 `TerminateProcess`」—— 真的杀子进程。〕**

---

## 四、★★★★★ 本轮最重要的技术发现：**CRLF 行尾**

### 4.1 现象

**〔★★★ 我的多行锚点全部匹配失败〕**
`FAIL: struct anchor` / `FAIL: ctor anchor` / `FAIL: terminate anchor` × 多次。

### 4.2 ★★★★★ 根因

**实测：**
```
CRLF: 5149   单独 LF: 457
→ CRLF 为主
```

**〔★★★★★ 源码是 `\r\n` 行尾，而我的多行锚点用 `\n` 拼接 → 永远匹配不到。〕**

**〔★★ 之前几轮能匹配，是因为那些锚点是**单行**（不含 `\n`）——
单行字符串不涉及行尾符，所以能匹配。〕**

### 4.3 ★★★★★ 修法（已落地）

```js
const raw = fs.readFileSync(p, 'utf8');
const crlf = (raw.match(/\r\n/g) || []).length;
const lf = (raw.match(/(?<!\r)\n/g) || []).length;
const useCrlf = crlf > lf;

// ★ 统一转 LF 再操作
let t = raw.replace(/\r\n/g, '\n');
...多行替换正常工作了...

// ★ 写回时转回原风格
const finalText = useCrlf ? t.replace(/\n/g, '\r\n') : t;
fs.writeFileSync(p, finalText, 'utf8');
```

**〔★★★★★ 这个模式已用于本轮所有写源文件的脚本，以及破坏验证脚本。〕**

**〔★★ 破坏验证脚本也必须这样处理 —— 否则 `from` 锚点（多行）匹配不到源码。〕**

---

## 五、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★★★ `CreateProcessWithLogonW` + `CREATE_SUSPENDED` 未实测** | ⚠️ **需明文密码，环境不具备** → 无法验证「完美隔离」 |
| **★★★★ `assign` 之前的窗口期** | ⚠️ 进程已在运行 → 已派生的子孙不在 Job 里 |
| **★★★ `spawn_helper` 成功路径未测** | ⚠️ 同前（需密码）→ 场景 2 的破坏**不可观测** |
| **★★ 跨用户 Job 是否可用未测** | ⚠️ Job 由 `NJHTR` 创建、成员是沙箱账户进程 → **未实测** |

### 5.1 ★★★★★ 如实标注：**这不是完美隔离**

**〔做到的事〕** `RealSpawner` 能持有 Job、`terminate` 优先用 `TerminateJobObject`。

**〔★★★★ 没做到的事〕**
**无法保证「Job 覆盖所有子孙」** ——
因为需要 `CREATE_SUSPENDED`，而它在 `CreateProcessWithLogonW` 上**无法实测**。

**〔★★★ codex 自己在这条路径上也没有 Job —— 我方是**超出** codex，但仍不完美。〕**

**→ 必须如实说明，不能声称「与 codex 同等或更好」而不加限定。**

---

## 六、下一步

**方向：补 `G4-wire`（哈希注入）或 `codex-916-branch`（源码分支）。**

**〔★★ 其余 8 个 INCONCLUSIVE 缺口都需要环境能力（提权/双用户/明文密码），
短期内无法推进 → 转向「可修的代码层缺口」。〕**
