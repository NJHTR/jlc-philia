# Job Object 实现日志（终止进程**树**）

**日期**：阶段二第 70 项
**源码依据**：`codex-rs/utils/pty/src/win/job.rs`（363 行，**完整实现**）
- **`:43-46`**（`#[link(name = "ntdll")] NtResumeProcess`）
- **`:49-55`**（`struct JobObject { handle: OwnedHandle, preserve_descendants: Mutex<bool> }`）
- **`:72-88`**（`create()` → `KILL_ON_JOB_CLOSE | BREAKAWAY_OK`）
- **`:91-95`**（`create_without_breakaway()` → 只用 `KILL_ON_JOB_CLOSE`）
- **`:125-140`**（`set_limit_flags`）
- **`:146-155`**（`assign_process`）
- **`:161-165`**（`prepare_suspended_spawn` → `CREATE_SUSPENDED`）
- **`:222-238`**（`spawn_contained`：挂起 → assign → `NtResumeProcess`）
- **`:261-278`**（`terminate` → `TerminateJobObject`）
- **`:337-363`**（`member_ids`：缓冲翻倍重试）

---

## 一、★★★★★ 为什么需要 Job Object（真实差异）

**〔我方原有能力〕**
```rust
TerminateProcess(h, 1)   // ← 只杀**根进程**
```

**〔★★★★ 问题〕**
若 helper 自己起了子进程 → **子进程存活** → **孤儿进程**
（持有资源、**可能是提权进程**）。

**〔★★★★★ codex 的方案〕**
Job Object → `TerminateJobObject` → **杀掉整棵树**。

**→ 这是本项存在的唯一理由。**

---

## 二、★★★★★ 核心机制：挂起 → 加入 → 恢复

```rust
// codex job.rs:161-165
prepare_suspended_spawn:  creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)

// codex job.rs:222-238
spawn_contained:
    child = command.spawn()          // ★ 挂起状态
    assign_process(child.raw_handle())  // ★ 先加入 Job
    NtResumeProcess(process_handle)     // ★ 再恢复
```

### ★★★★★ 为什么必须挂起

**`AssignProcessToJobObject` 只对**调用之后**创建的子孙有效。**

**〔★★★ 若进程先跑起来并创建了子进程 → 那些子进程不在 Job 里 → `TerminateJobObject` 杀不到它们 → 残留。〕**

**→ 必须先挂起、加入 Job、再恢复。**

### ★★★★★ 为什么用 `NtResumeProcess` 而不是 `ResumeThread`

**`ResumeThread(hThread)` 只恢复**主线程** →**
若进程创建时就有多个线程（或有线程池预创建）→ **其它线程仍在挂起** → 进程**无法正常工作**。

**`NtResumeProcess(process)` 恢复**所有线程** → 正确。**

**〔★★ 为什么必须 `#[link(name = "ntdll")]`〕**
`NtResumeProcess` **不在 kernel32**，只在 `ntdll.dll` → 必须显式链接。

---

## 三、★★★★ `KILL_ON_JOB_CLOSE`（`0x2000`）

**〔★★★★★ 语义〕** Job 的**最后一个句柄关闭**时 → **杀掉 Job 里的所有进程**。

**〔★★★★ 价值〕** 即使调用方**忘了**调 `terminate`，也**不会留下孤儿进程**。

**〔★★ 与 `BREAKAWAY_OK` 的二选一〕**

| 构造 | 标志 |
|---|---|
| `create()` | `KILL_ON_JOB_CLOSE \| BREAKAWAY_OK`（**允许**断连） |
| **`create_without_breakaway()`** | **只用 `KILL_ON_JOB_CLOSE`**（**禁止**断连） |

**〔★★★★ 沙箱为什么必须禁止断连〕**
若允许断连 → helper 可以**主动脱离 Job** → 之后 `TerminateJobObject` **杀不到它** → **沙箱失去控制**。

---

## 四、★★★ 实测发现的 API 细节

### 4.1 `LimitFlags` 是 newtype，不是 `u32`

```rust
// windows 0.58
pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: JOB_OBJECT_LIMIT = JOB_OBJECT_LIMIT(8192u32);

// 结构体字段
pub struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    pub LimitFlags: JOB_OBJECT_LIMIT,   // ← newtype
}
```

**〔★★★ 直接传 `u32` 会**类型不匹配**。〕**

### 4.2 `CreateJobObjectW` 需要 `Win32_Security`

```rust
CreateJobObjectW(
    Option<*const SECURITY_ATTRIBUTES>,   // ← 需要 Win32_Security feature
    P0: Param<PCWSTR>,
) -> Result<HANDLE>
```

### 4.3 `QueryInformationJobObject` 需要「翻倍重试」

**〔★★★ 问题〕** 调用方必须**预先**给足缓冲 → 不够则返回 `ERROR_MORE_DATA`(234)。

**〔★★★★ codex 的做法（`:363`）〕** `list.resize(list.len() * 2, 0)` → **缓冲翻倍重试**。

**〔★★ 我方加了上限保护〕** `capacity > 65536` → 报错（防无限增长）。

---

## 五、★★★★ `member_pids()` —— 诊断能力

**〔来源〕** codex `job.rs:337-363`

**〔★★★★ 用途〕** 诊断「Job 真的包含 helper 吗」+ **测试断言**。

**〔★★ 实现要点〕**
- 缓冲布局 = `offset_of!(ProcessIdList)` 头部 + `capacity * 4`
- `NumberOfProcessIdsInList == NumberOfAssignedProcesses` 才算稳定
- 不一致（有进程在列表生成期间加入/退出）→ **重试**

---

## 六、测试（1091 个，新增 5 个）

| 测试 | 覆盖 |
|---|---|
| **`job_limit_flags_match_codex`** | ★★★★★ **`8192` 精确** + 与 windows crate 一致 |
| `job_create_and_drop_works` | 创建 + 空成员 + Drop |
| **★★★★★ `job_assigns_suspended_process_and_kills_tree`** | **真的杀掉整棵树** |
| **★★★★★ `job_kill_on_close_semantics`** | **drop 即杀**（不需 terminate） |
| `job_assign_fails_for_invalid_handle` | 无效句柄报错 |

### 6.1 ★★★★★ 最关键的测试：真的杀掉整棵树

```rust
// cmd.exe /c ping -n 30 127.0.0.1 >nul  ← 会派生 ping 子进程
CreateProcessW(..., CREATE_SUSPENDED)     // ① 挂起
job.assign_process(pi.hProcess)           // ② 加入 Job
NtResumeProcess(pi.hProcess)              // ③ 恢复

sleep(700ms);                             // 让它派生 ping
let before = job.member_pids();
assert!(before.contains(&pi.dwProcessId), "Job 应包含 cmd 的 PID");

job.terminate().expect("TerminateJobObject 应成功");
sleep(500ms);

let after = job.member_pids();
assert_eq!(after.len(), 0,
    "★★★★★ TerminateJobObject 应杀掉**所有**成员（含子进程），残留 {after:?}");
```

**〔★★★★★ 为什么这个测试能证明「杀整棵树」〕**
`cmd.exe /c ping` 会**派生 ping 进程** →
若只杀根进程 → **ping 存活** → 成员列表仍有成员 → **测试会失败**。

### 6.2 ★★★★★ KILL_ON_JOB_CLOSE 的验收

```rust
// 加入 Job + 恢复
drop(job);                    // ★★★ 不调 terminate，直接 drop

sleep(500ms);

let w = WaitForSingleObject(pi.hProcess, 2000);
assert_eq!(w, WAIT_OBJECT_0,
    "★★★★★ drop Job 后进程必须退出（KILL_ON_JOB_CLOSE）");
```

**〔★★★★ 这是「忘了调 terminate 也不留孤儿」的直接证明。〕**

---

## 七、★★★★★ 一个事故（本轮）

### 7.1 替换文本吃掉了函数体

**〔现象〕** `error: mismatched closing delimiter: '}'` × 4

**〔★★★ 根因〕** 我用多行 `\n` 拼的替换数组不完整 ——
`set_limit_flags(...)` 的**调用参数和右括号**被删掉了：

```rust
Self::set_limit_flags(      // ← 参数没了

Ok(Self { handle })         // ← 右括号也没了
```

**〔★★★★ 恢复〕** `git checkout -- sandbox/src/ipc_pipe.rs` → 210,006 字节 → 构建通过。

**〔★★★ 教训〕** 多行替换必须**逐字符核对** `from` 块的完整性 ——
最好用**单行锚点** + 插入，而不是替换多行块。

---

## 八、遗留（INCONCLUSIVE）

| 项 | 说明 |
|---|---|
| **★★★ Job Object 未接入 `orchestrate` / `spawn_helper`** | ⚠️ 已实现且测过，但**生产路径仍用 `TerminateProcess`** |
| **★★★ `preserve_descendants` 未实现** | ⚠️ codex `:246-258` 允许「根进程正常退出后保留子孙」 |
| **★★ `terminate_and_wait` 未实现** | ⚠️ codex `:281-335`（含 `IsProcessInJob` 防 PID 复用） |
| **★★ 跨用户场景未测** | ⚠️ Job Object 跨用户是否可用 —— **未实测** |

### 8.1 ★★★★★ 如实标注：**接线未完成**

**〔本项做了什么〕** 实现了 `JobObject` + 5 个测试（含 2 个真实进程树测试）。

**〔本项**没做**什么〕**
`orchestrate` / `RealSpawner` **仍然**用 `TerminateProcess` →
**生产路径没有用到 Job Object**。

**〔★★★★★ 这是一个**真实的缺口** —— 不是「已完成」。〕**

**〔★ 为什么本轮没接〕**
接入需要改 `spawn_helper`（加 `CREATE_SUSPENDED`）+ `HelperSpawner` trait（返回 Job）→
改动面大，且当前 `spawn_helper` 的成功路径本身**不可测**（需明文密码）。

**→ 下一轮处理。**

---

## 九、下一步

**最高价值：把 Job Object 接入生产路径。**

```rust
// RealSpawner 持有 Job
pub struct RealSpawner {
    job: Option<JobObject>,
    ...
}

// spawn_helper 内部：CREATE_SUSPENDED -> assign -> NtResumeProcess
```

**〔★★ 但 `spawn_helper` 用 `CreateProcessWithLogonW`（不是 `CreateProcessW`）→
需要确认它支持 `CREATE_SUSPENDED`。〕**

**→ 下一步：确认 `CreateProcessWithLogonW` 的 `dwCreationFlags` 是否支持 `CREATE_SUSPENDED`（读 MSDN / 实测）。**
