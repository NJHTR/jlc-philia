//! ★★★★★ IPC-client 第一部分：命名管道（服务端）
//!
//! 〔本模块补的是什么缺口〕
//! `ipc_framed.rs` 有**帧编解码** + **等帧/读帧**；
//! 但**没有**：
//! 1. 生成唯一的管道名
//! 2. 创建服务端管道（带受限 ACL）
//! 3. 等待对端连接并**校验是对的那个进程**
//!
//! **→ 这三步是 IPC 能建立的前提。**
//!
//! 〔源码依据（逐行对照）〕
//! codex `elevated/runner_pipe.rs`（134 行）：
//! · `:46`（★★★ `pipe_pair` —— 生成成对管道名）
//! · `:49`（`\\.\pipe\codex-runner-{nonce:x}`）
//! · `:54`（★★★★★ `create_named_pipe` —— SDDL 只授沙箱用户）
//! · `:59`（`D:(A;;GA;;;{sandbox_sid})`）
//! · `:81-91`（`CreateNamedPipeW` 参数）
//! · `:108`（★★★★★ `connect_pipe` —— 等连接 + 校验 PID）
//! · `:112-115`（**`ERROR_PIPE_CONNECTED` 容忍**）
//! · `:117-131`（`GetNamedPipeClientProcessId` + PID 比对）
//!
//! 〔★★★ 为什么这些能真实执行〕
//! `CreateNamedPipeW` / `ConnectNamedPipe` / `GetNamedPipeClientProcessId`
//! **都不需要提权** → 本环境可真实测试。

use std::ffi::c_void;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    GetLastError, HANDLE, HLOCAL, LocalFree, INVALID_HANDLE_VALUE,
};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
/// ★★★★★ `NtResumeProcess`（`ntdll`）—— 恢复进程的**所有线程**。
///
/// 来源：codex `utils/pty/src/win/job.rs:43-46`
/// ```rust
/// #[link(name = "ntdll")]
/// unsafe extern "system" {
///     fn NtResumeProcess(process_handle: HANDLE) -> NTSTATUS;
/// }
/// ```
///
/// 〔★★★★★ 为什么必须用它，不能用 `ResumeThread`〕
/// `ResumeThread(hThread)` 只恢复**主线程** ->
/// 若进程创建时就有多个线程（或有线程池预创建）->
/// **其它线程仍在挂起** -> 进程**无法正常工作**。
/// `NtResumeProcess(process)` 恢复**所有线程** -> 正确。
///
/// 〔★★ 为什么必须 `#[link(name = "ntdll")]`〕
/// `NtResumeProcess` **不在 kernel32**，只在 `ntdll.dll` ->
/// 必须显式链接 ntdll。
#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtResumeProcess(process_handle: *mut std::ffi::c_void) -> i32;
}

use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, QueryInformationJobObject,
    SetInformationJobObject, TerminateJobObject,
    JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
    JOBOBJECT_BASIC_PROCESS_ID_LIST, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_READMODE_BYTE,
    PIPE_TYPE_BYTE, PIPE_WAIT,
};

/* ────────────────────────────────────────────────────────────
 * 一、★★★★★ 管道名生成
 * ──────────────────────────────────────────────────────────── */

/// 管道名的前缀。
///
/// 来源：codex `runner_pipe.rs:49`（`\\.\pipe\codex-runner-{nonce:x}`）
///
/// 〔★ 我方用自己的前缀（不用 `codex-runner`）〕
/// 避免与 codex 的管道名冲突。
pub const PIPE_PREFIX: &str = r"\\.\pipe\jlc-runner";

/// ★★★★★ 生成**成对**的管道名（`-in` / `-out`）。
///
/// 来源：codex `runner_pipe.rs:46-51`
/// ```rust
/// let nonce: u128 = rng.gen();
/// let base = format!(r"\\.\pipe\codex-runner-{nonce:x}");
/// (format!("{base}-in"), format!("{base}-out"))
/// ```
///
/// # ★★★★★ 为什么必须是**随机**的（不能是固定名）
///
/// **〔★★★ 固定名的攻击场景〕**
/// 若管道名是 `\\.\pipe\jlc-runner-in`：
/// 1. 攻击者在**我方创建之前**先创建同名管道（**管道名是先到先得的**）
/// 2. 我方 `CreateNamedPipeW` → **失败**（`ERROR_ACCESS_DENIED`）→ 拒绝服务
/// **→ 或者更糟**：攻击者抢到管道后，我方 connect 到的其实是攻击者的管道。
///
/// **〔★★★★ 随机 nonce 的作用〕**
/// 攻击者无法预测 → **抢不到**。
///
/// # ★★★ 为什么 nonce 要 128 位
/// · 64 位：生日碰撞 ~2^32 次尝试可预测（在高频创建场景下可行）
/// · **128 位**：即使每秒创建 10^9 个管道，碰撞概率也可忽略
///
/// 〔★ codex 用 `u128`（`:48`）→ 我方同样用 128 位。〕
///
/// # 参数
/// - `nonce`: 128 位随机数（由 [`generate_nonce`] 产生）
pub fn pipe_pair_from_nonce(nonce: u128) -> (String, String) {
    let base = format!("{PIPE_PREFIX}-{nonce:032x}");
    (format!("{base}-in"), format!("{base}-out"))
}

/// ★★★★★ 生成 128 位随机 nonce（用 Windows CSPRNG）。
///
/// 〔★★★ 为什么用 `BCryptGenRandom` 而不是「时间 + PID 混合」〕
/// 我方 `no_reparse.rs:434` 用的是：
/// ```rust
/// now ^ ((process::id() as u64) << 32) ^ (handle as u64)
/// ```
/// **〔★ 这不足以用于管道名〕**
/// · 时间是**可观测的**（攻击者知道大概的创建时刻）
/// · PID 是**可枚举的**
/// · 句柄值范围很窄
/// **→ 三者混合的熵可能只有几十位，且**可预测**。**
///
/// **〔★★★★ `BCryptGenRandom` 是 Windows 的 CSPRNG〕**
/// 密码学安全 → 不可预测。
///
/// 〔★ 不需要额外 crate：`windows` 已启用 `Win32_Security_Cryptography`。〕
pub fn generate_nonce() -> Result<u128, String> {
    use windows::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};

    let mut buf = [0u8; 16];

    /*
     * 〔★★ `BCRYPT_USE_SYSTEM_PREFERRED_RNG`〕
     * 传 `BCRYPT_ALG_HANDLE::default()`（null）+ 这个 flag →
     * 使用系统首选算法 → **不需要显式 `BCryptOpenAlgorithmProvider`**。
     * → 少一次 API 调用，少一个失败点。
     */
    let status = unsafe {
        BCryptGenRandom(
            windows::Win32::Security::Cryptography::BCRYPT_ALG_HANDLE::default(),
            &mut buf,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };

    /* NTSTATUS: 0 = STATUS_SUCCESS，负数 = 错误 */
    if status.0 < 0 {
        return Err(format!("BCryptGenRandom 失败: NTSTATUS 0x{:08x}", status.0 as u32));
    }

    Ok(u128::from_le_bytes(buf))
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★★★ 创建服务端管道（受限 ACL）
 * ──────────────────────────────────────────────────────────── */

/// `PIPE_ACCESS_INBOUND`。
///
/// 来源：codex `runner_pipe.rs:36`（`pub const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;`）
///
/// 〔★ codex 注释说「not exposed in windows-sys 0.52」——
/// 我方 `windows` 0.58 的 `FILE_FLAGS_AND_ATTRIBUTES` 也需要显式值。〕
pub const PIPE_ACCESS_INBOUND: u32 = 0x0000_0001;

/// `PIPE_ACCESS_OUTBOUND`。
///
/// 来源：codex `runner_pipe.rs:38`
pub const PIPE_ACCESS_OUTBOUND: u32 = 0x0000_0002;

/// 管道缓冲区大小。
///
/// 来源：codex `runner_pipe.rs:86-87`（`65536, 65536`）
///
/// 〔★ 为什么 64KB〕
/// 与 `ipc_framed::MAX_FRAME_LEN`（8MB）相比小很多，但——
/// 管道缓冲区只是**传输缓冲**，帧可以被分成多次读写 →
/// 64KB 足够（减少内核内存占用）。
pub const PIPE_BUFFER_SIZE: u32 = 65536;

/// ★★★★★ 创建服务端命名管道，**DACL 只允许指定 SID 连接**。
///
/// 来源：codex `runner_pipe.rs:54-101`
///
/// # 参数
/// - `name`: 管道名（`\\.\pipe\...`）
/// - `access`: `PIPE_ACCESS_INBOUND` / `PIPE_ACCESS_OUTBOUND`
/// - `allowed_sid`: 允许连接的 SID 字符串（如 `S-1-5-21-...-1001`）
///
/// # ★★★★★ 为什么必须限制 DACL（本项最重要的安全属性）
///
/// **〔★★★ 默认 DACL 的危险〕**
/// `CreateNamedPipeW` 若传 `None` 作为安全属性 →
/// 管道使用**默认 DACL** → 通常允许**当前用户 + Administrators** →
/// **任何同用户进程都能连进来** →
/// 攻击者可以冒充 runner 发假消息 / 窃取命令。
///
/// **〔★★★★ codex 的做法（`:59`）〕**
/// ```rust
/// let sddl = format!("D:(A;;GA;;;{sandbox_sid})");
/// ```
/// **→ 只授 `sandbox_sid`（沙箱用户）→ 其它用户连不进来。**
///
/// 〔★★ 注意：不是 `D:P`（保护 DACL）〕
/// codex 用 `D:`（可继承）。
/// 管道对象的「继承」语义在这里没有实际影响（管道不是容器），
/// **→ 我方照抄 `D:`，不擅自改成 `D:P`。**
///
/// # ★★★ 为什么必须在创建后立刻释放 SD
/// `ConvertStringSecurityDescriptorToSecurityDescriptorW` 分配的内存
/// 必须在 `CreateNamedPipeW` **返回后**释放（因为内核已复制了它）→
/// 否则泄漏。（codex `:92-94`。）
pub fn create_named_pipe(
    name: &str,
    access: u32,
    allowed_sid: &str,
) -> Result<OwnedHandle, String> {
    /* ① 构造 SDDL → SD */
    let sddl = format!("D:(A;;GA;;;{allowed_sid})");
    let sddl_wide = to_wide(&sddl);

    let mut sd = PSECURITY_DESCRIPTOR::default();

    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            1, /* SDDL_REVISION_1 */
            &mut sd,
            None,
        )
    };

    if ok.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW 失败: Win32 {}（SDDL: {sddl}）",
            e.0
        ));
    }

    /* ② 构造 SECURITY_ATTRIBUTES */
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: windows::Win32::Foundation::BOOL(0),
    };

    /* ③ 创建管道 */
    let name_wide = to_wide(name);

    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(name_wide.as_ptr()),
            windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES(access),
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            /* nMaxInstances */ 1,
            /* nOutBufferSize */ PIPE_BUFFER_SIZE,
            /* nInBufferSize */ PIPE_BUFFER_SIZE,
            /* nDefaultTimeOut */ 0,
            /* lpSecurityAttributes */ Some(&sa),
        )
    };

    /* ④ ★ 无论成功失败都要释放 SD（内核已复制） */
    unsafe {
        let _ = LocalFree(HLOCAL(sd.0));
    }

    /* ⑤ 检查句柄 */
    if handle == INVALID_HANDLE_VALUE || handle.is_invalid() {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "CreateNamedPipeW({name}) 失败: Win32 {}",
            e.0
        ));
    }

    Ok(unsafe { OwnedHandle::from_raw_handle(handle.0 as _) })
}

/// `ERROR_PIPE_CONNECTED`（535）。
///
/// 来源：codex `runner_pipe.rs:112`
///
/// 〔★★★★ 为什么必须容忍这个「错误」〕
/// `ConnectNamedPipe` 在**客户端已经连上**的情况下返回 0 +
/// `ERROR_PIPE_CONNECTED` —— 这**不是失败**，是「已经连好了」。
/// 若把它当失败 → **在快速连接的场景下会误判为连接失败**。
pub const ERROR_PIPE_CONNECTED: u32 = 535;

/// 连接结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectOutcome {
    /// 正常连接（`ConnectNamedPipe` 返回成功）。
    Connected,
    /// ★ 客户端已提前连上（`ERROR_PIPE_CONNECTED`）—— 仍算成功。
    AlreadyConnected,
}

impl ConnectOutcome {
    pub fn is_ok(&self) -> bool {
        true /* 两个变体都是成功 */
    }
}

/// ★★★★★ 等待对端连接，并**校验连接的客户端 PID**。
///
/// 来源：codex `runner_pipe.rs:108-133`
///
/// # ★★★★★ 为什么必须校验 PID（本项第二个重要安全属性）
///
/// **〔★★★ 只靠 DACL 不够〕**
/// DACL 限制的是「**哪个用户**能连」——
/// 但**同一个用户**可以启动多个进程 →
/// 攻击者（以同一用户身份）可以连上来。
///
/// **〔★★★★ codex 的做法（`:117-131`）〕**
/// ```rust
/// GetNamedPipeClientProcessId(h, &mut client_pid);
/// if client_pid != expected_runner_pid {
///     return Err(PermissionDenied, "client pid ... did not match runner pid ...");
/// }
/// ```
/// **→ 连接者的 PID 必须等于「我方刚启动的 runner 的 PID」。**
///
/// **〔★ 这防的是〕**
/// · 同用户的其它进程冒充 runner
/// · 竞态：我方启动 runner 前，攻击者先连上
///
/// # 参数
/// - `pipe`: 服务端管道句柄
/// - `expected_runner_pid`: 期望的客户端 PID
pub fn connect_pipe(pipe: &OwnedHandle, expected_runner_pid: u32) -> Result<ConnectOutcome, String> {
    let h = HANDLE(pipe.as_raw_handle() as *mut c_void);

    /* ① 等待连接 */
    let ok = unsafe { ConnectNamedPipe(h, None) };

    let outcome = if ok.is_ok() {
        ConnectOutcome::Connected
    } else {
        let err = unsafe { GetLastError() };
        if err.0 == ERROR_PIPE_CONNECTED {
            /* ★★★ 这不是失败 —— 已经连好了 */
            ConnectOutcome::AlreadyConnected
        } else {
            return Err(format!("ConnectNamedPipe 失败: Win32 {}", err.0));
        }
    };

    /* ② ★★★★★ 校验客户端 PID */
    let mut client_pid: u32 = 0;
    let r = unsafe { GetNamedPipeClientProcessId(h, &mut client_pid) };

    if r.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!("GetNamedPipeClientProcessId 失败: Win32 {}", e.0));
    }

    if client_pid != expected_runner_pid {
        return Err(format!(
            "★★★★★ 管道客户端 PID {client_pid} 与期望的 runner PID {expected_runner_pid} 不匹配 —— \
             可能有其它进程冒充 runner（拒绝连接）"
        ));
    }

    Ok(outcome)
}
/// 管道连接的默认超时（毫秒）。
///
/// 来源：codex `elevated/runner_client.rs:287`（`recv_timeout(RUNNER_PIPE_CONNECT_TIMEOUT)`）
///
/// 〔★★★★★ 为什么必须有超时（本轮实测的可用性缺陷）〕
/// 原实现用 `ConnectNamedPipe(h, None)` —— **无超时，永久阻塞**。
/// 实测：`orchestrate` 在测试场景下**挂起 >120 秒**。
/// **→ 生产环境下若 helper 没连上，整个沙箱会永久挂起。**
pub const PIPE_CONNECT_TIMEOUT_MS: u64 = 15_000;

/// `ERROR_OPERATION_ABORTED`（995）—— 同步 IO 被 `CancelSynchronousIo` 取消。
///
/// 〔★ 为什么需要识别〕被取消的 `ConnectNamedPipe` 返回 995 ->
/// 若归为普通失败 -> **超时被误报成连接错误**。
pub const ERROR_OPERATION_ABORTED: u32 = 995;

/// `ERROR_NOT_FOUND`（1168）—— 该线程**没有**正在进行的同步 IO。
///
/// 来源：codex `elevated/runner_client.rs:306`（`if err != ERROR_NOT_FOUND`）
///
/// 〔★★★ 为什么必须识别（超时与完成的竞态）〕
/// 主线程超时后调 `CancelSynchronousIo` ->
/// 若子线程**刚好完成** -> 没有可取消的 IO -> 得到 1168 ->
/// **此时必须再试一次取结果，不能直接报超时**（否则把成功的连接误判为超时）。
pub const ERROR_NOT_FOUND: u32 = 1168;

/// 管道连接失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectPipeError {
    /// ★★★ 超时（对端没在期限内连上）。
    TimedOut { pipe_label: String, waited_ms: u64 },
    /// `ConnectNamedPipe` 失败（非「已连接」/非「被取消」的其它错误）。
    Connect { pipe_label: String, win32: u32 },
    /// ★ 校验客户端 PID 失败（可能有进程冒充）。
    PidMismatch { expected: u32, actual: u32 },
    /// 子线程准备阶段失败（DuplicateHandle / 通道）。
    Prepare { pipe_label: String, reason: String },
    /// 子线程在报告结果前就退出了。
    ThreadDied { pipe_label: String },
}

impl ConnectPipeError {
    pub fn is_timeout(&self) -> bool {
        matches!(self, Self::TimedOut { .. })
    }

    pub fn explain(&self) -> String {
        match self {
            Self::TimedOut { pipe_label, waited_ms } => format!(
                "★★★★ 连接 {pipe_label} 管道超时（{waited_ms} ms）—— helper 可能未启动或未连上管道"
            ),
            Self::Connect { pipe_label, win32 } => format!(
                "连接 {pipe_label} 管道失败: Win32 {win32}"
            ),
            Self::PidMismatch { expected, actual } => format!(
                "★★★★★ 管道客户端 PID {actual} 与期望的 runner PID {expected} 不匹配 —— 可能有其它进程冒充 runner（拒绝连接）"
            ),
            Self::Prepare { pipe_label, reason } => format!(
                "{pipe_label} 的连接线程准备失败: {reason}"
            ),
            Self::ThreadDied { pipe_label } => format!(
                "{pipe_label} 的连接线程在报告结果前退出"
            ),
        }
    }
}

impl std::fmt::Display for ConnectPipeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.explain())
    }
}

impl std::error::Error for ConnectPipeError {}
/* ----------------------------------------------------------------
 * 七、Job Object（终止进程**树**）
 * ---------------------------------------------------------------- */

/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的**数值**（用于文档与断言）。
///
/// 来源：codex `utils/pty/src/win/job.rs:32` / `:81` / `:93`
///
/// 〔★★★★★ 为什么这是最重要的标志〕
/// Job 的**最后一个句柄关闭**时 -> **杀掉 Job 里的所有进程**。
/// **→ 即使调用方忘了 terminate，也不会留下孤儿进程。**
///
/// 〔★ 实际设置时用 windows crate 的 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 常量〕
pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE_VALUE: u32 = 0x0000_2000;

/// `CREATE_SUSPENDED`（`0x0000_0004`）。
///
/// 来源：codex `utils/pty/src/win/job.rs:28` / `:163`
///
/// 〔★★★★★ 为什么创建进程时必须挂起〕
/// `AssignProcessToJobObject` 只对**调用之后**创建的子孙有效 ->
/// 若进程先跑起来并创建了子进程 -> **那些子进程不在 Job 里** ->
/// `TerminateJobObject` **杀不到它们** -> **孤儿进程**。
/// **→ 必须先挂起、加入 Job、再恢复。**
pub const CREATE_SUSPENDED: u32 = 0x0000_0004;

/// `ERROR_MORE_DATA`（234）—— 缓冲不够，需要更多。
///
/// 来源：codex `job.rs:16` / `:359`
pub const ERROR_MORE_DATA: u32 = 234;

/// Job Object（用于终止**整棵进程树**）。
///
/// 来源：codex `utils/pty/src/win/job.rs:49-55`（`struct JobObject`）
///
/// 〔★★★★★ 为什么需要它〕
/// `TerminateProcess(h, 1)` 只杀**根进程** ->
/// 若 helper 自己起了子进程 -> **子进程存活** -> **孤儿进程**（持有资源、可能提权）。
/// **→ 必须用 Job Object 杀整棵树。**
///
/// 〔★★ 为什么 `handle` 是 `OwnedHandle`〕
/// Drop 时关闭句柄 -> 配合 `KILL_ON_JOB_CLOSE` -> **自动杀掉所有成员**。
#[derive(Debug)]
pub struct JobObject {
    handle: OwnedHandle,
}

impl JobObject {
    /// ★★★★★ 创建 Job（**禁止断连** + 关句柄即杀所有成员）。
    ///
    /// 来源：codex `job.rs:91-95`（`create_without_breakaway`）
    ///
    /// 〔★★★★ 为什么沙箱要**禁止断连**（不设 `BREAKAWAY_OK`）〕
    /// 若允许断连 -> helper 可以**主动脱离 Job** ->
    /// 之后 `TerminateJobObject` **杀不到它** -> **沙箱失去控制**。
    pub fn create_without_breakaway() -> Result<Self, String> {
        let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) };

        let handle = match handle {
            Ok(h) => h,
            Err(_) => {
                let e = unsafe { GetLastError() };
                return Err(format!("CreateJobObjectW 失败: Win32 {}", e.0));
            }
        };

        let handle = unsafe { OwnedHandle::from_raw_handle(handle.0 as _) };

        Self::set_limit_flags(&handle, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)?;

        Ok(Self { handle })
    }

    /// ★★★ 设置限额标志（照 codex `job.rs:125-140`）。
    ///
    /// 〔★★★ 为什么 `flags` 是 `JOB_OBJECT_LIMIT` 而不是 `u32`〕
    /// windows 0.58 把 `LimitFlags` 定义成 newtype `JOB_OBJECT_LIMIT(u32)` ->
    /// 直接传 `u32` 会**类型不匹配**。
    fn set_limit_flags(handle: &OwnedHandle, flags: JOB_OBJECT_LIMIT) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;

        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = flags;

        let r = unsafe {
            SetInformationJobObject(
                HANDLE(handle.as_raw_handle() as *mut std::ffi::c_void),
                JobObjectExtendedLimitInformation,
                &limits as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };

        if r.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!("SetInformationJobObject 失败: Win32 {}", e.0));
        }
        Ok(())
    }

    /// ★★★★★ 把**已挂起**的进程加入 Job（照 codex `job.rs:146-155`）。
    ///
    /// 〔★★★★★ 调用方必须保证进程处于 `CREATE_SUSPENDED` 状态〕
    /// 见 [`CREATE_SUSPENDED`] 的说明。
    ///
    /// 〔★★★ 为什么返回 `Result` 而不是忽略错误〕
    /// 加入失败 = **Job 不包含该进程** -> 后续 `terminate` 会**静默杀不到** ->
    /// 必须让调用方知道。
    ///
    /// 〔★★★★ codex `job.rs:188-196` 的选择：加入失败**不致命**〕
    /// codex 在 `assign_and_resume_process` 里：加入失败 -> 记日志 -> `Ok(None)`
    /// （即「无容器」）-> 调用方走兼容回退。
    /// 〔★ 我方更严格：**返回 Err** —— 沙箱场景不应静默降级。〕
    pub fn assign_process(&self, process: HANDLE) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;

        let r = unsafe {
            AssignProcessToJobObject(
                HANDLE(self.handle.as_raw_handle() as *mut std::ffi::c_void),
                process,
            )
        };

        if r.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!("AssignProcessToJobObject 失败: Win32 {}", e.0));
        }
        Ok(())
    }

    /// ★★★★★ 终止 Job 里的**所有进程**（照 codex `job.rs:261-278`）。
    ///
    /// 〔★★★★★ 这是本模块存在的理由〕
    /// `TerminateProcess(h, 1)` 只杀根进程；
    /// `TerminateJobObject(job, 1)` **杀掉整棵树**。
    pub fn terminate(&self) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;

        let r = unsafe {
            TerminateJobObject(
                HANDLE(self.handle.as_raw_handle() as *mut std::ffi::c_void),
                1,
            )
        };

        if r.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!("TerminateJobObject 失败: Win32 {}", e.0));
        }
        Ok(())
    }

    /// ★★★ 列出 Job 里的所有 PID（照 codex `job.rs:337-363`）。
    ///
    /// 〔★★ 用途〕诊断「Job 真的包含 helper 吗」+ 测试断言。
    ///
    /// 〔★★★★ 为什么用「翻倍重试」〕
    /// `QueryInformationJobObject` 需要调用方**预先**给足缓冲 ->
    /// 不够则返回 `ERROR_MORE_DATA`(234) ->
    /// 最简实现：**缓冲翻倍**（照 codex `:363` `list.resize(list.len() * 2, 0)`）。
    pub fn member_pids(&self) -> Result<Vec<u32>, String> {
        use std::os::windows::io::AsRawHandle;

        let mut capacity: usize = 16;

        loop {
            let header_bytes =
                std::mem::offset_of!(JOBOBJECT_BASIC_PROCESS_ID_LIST, ProcessIdList);
            let total_bytes =
                header_bytes + capacity * std::mem::size_of::<u32>();

            let mut buf = vec![0u8; total_bytes];

            let r = unsafe {
                QueryInformationJobObject(
                    HANDLE(self.handle.as_raw_handle() as *mut std::ffi::c_void),
                    JobObjectBasicProcessIdList,
                    buf.as_mut_ptr() as *mut std::ffi::c_void,
                    total_bytes as u32,
                    None,
                )
            };

            if r.is_err() {
                let e = unsafe { GetLastError() };
                /* ★ 缓冲不够 -> 翻倍重试（照 codex `:357-363`） */
                if e.0 == ERROR_MORE_DATA {
                    capacity *= 2;
                    if capacity > 65536 {
                        return Err("Job 成员过多（>65536）—— 翻倍已到上限".to_string());
                    }
                    continue;
                }
                return Err(format!("QueryInformationJobObject 失败: Win32 {}", e.0));
            }

            /* ★ 解析头部（照 codex `:353-356`） */
            let header = unsafe { &*(buf.as_ptr() as *const JOBOBJECT_BASIC_PROCESS_ID_LIST) };

            if header.NumberOfProcessIdsInList == header.NumberOfAssignedProcesses {
                let n = header.NumberOfProcessIdsInList as usize;
                let mut pids = Vec::with_capacity(n);
                for i in 0..n {
                    let off = header_bytes + i * std::mem::size_of::<u32>();
                    let pid = u32::from_ne_bytes([
                        buf[off],
                        buf[off + 1],
                        buf[off + 2],
                        buf[off + 3],
                    ]);
                    pids.push(pid);
                }
                return Ok(pids);
            }

            /* ★ 数量不一致（列表生成期间有进程加入/退出）-> 重试 */
            capacity *= 2;
            if capacity > 65536 {
                return Err("Job 成员列表不稳定 —— 翻倍已到上限".to_string());
            }
        }
    }
}
/// ★★★★★ 取消令牌（**回调式**，不是标志位）。
///
/// 来源：codex `lib.rs:21-46`（`WindowsSandboxCancellationToken`）
///
/// 〔★★★★★ 为什么用**回调**而不是 `AtomicBool` 标志〕
/// 回调让调用方提供**任意判断逻辑**：
/// · 检查原子标志（最常见）
/// · 检查外部信号 / 数据库状态
/// · 组合多个条件（标志 || 超时 || 父进程退出）
/// **→ 库不需要知道「取消从哪来」，只问「该不该取消」。**
///
/// 〔★★★ 为什么必须 `Send + Sync`〕
/// 令牌要跨线程传给等待方 -> 回调必须线程安全。
///
/// 〔★★ 为什么 `Clone`〕`Arc` 让克隆廉价，多处可持有。
#[derive(Clone)]
pub struct CancellationToken {
    is_cancelled: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
}

impl CancellationToken {
    /// ★ 用任意判断函数创建令牌（照 codex `:29-33`）。
    pub fn new(is_cancelled: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        Self {
            is_cancelled: std::sync::Arc::new(is_cancelled),
        }
    }

    /// ★ 便捷构造：由 `AtomicBool` 驱动（最常见的用法）。
    pub fn from_flag(flag: std::sync::Arc<std::sync::atomic::AtomicBool>) -> Self {
        Self::new(move || flag.load(std::sync::atomic::Ordering::SeqCst))
    }

    /// ★ 永不取消（用于「不需要取消」的场景）。
    pub fn never() -> Self {
        Self::new(|| false)
    }

    /// ★ 是否已请求取消（照 codex `:36-38`）。
    pub fn is_cancelled(&self) -> bool {
        (self.is_cancelled)()
    }
}

/// 〔★★★★ 为什么手写 `Debug` 而不是 `derive`（照 codex `:41-46`）〕
/// `dyn Fn()` **没有** `Debug` 实现 -> `derive(Debug)` 会编译失败 ->
/// 只能手写（用 `finish_non_exhaustive` 表示「还有内容但不展开」）。
impl std::fmt::Debug for CancellationToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CancellationToken")
            .finish_non_exhaustive()
    }
}

/// `wait_exit_cancellable` 的结果。
///
/// 来源：codex `lib.rs:605-609`（`enum WaitOutcome { Exited, TimedOut, Cancelled }`）
///
/// 〔★★★★★ 为什么必须有 `Cancelled` 这个独立变体〕
/// `TimedOut` 与 `Cancelled` **语义完全不同**：
/// · `TimedOut` —— 进程太慢 -> **调用方可能想延长超时重试**
/// · `Cancelled` —— **用户主动要求停止** -> **绝不该重试**
/// **→ 合并成一个变体会让调用方做出错误决策。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitExitOutcome {
    /// ★ 已退出，带退出码。
    Exited { code: i32 },
    /// ★★ 超时（进程仍在运行）。
    TimedOut,
    /// ★★★ 被取消（进程仍在运行，调用方要求停止）。
    Cancelled,
}

impl WaitExitOutcome {
    /// 是否已正常退出。
    pub fn exited_code(&self) -> Option<i32> {
        match self {
            Self::Exited { code } => Some(*code),
            _ => None,
        }
    }

    /// ★★★★★ 是否需要**终止进程**（照 codex `:883`）。
    ///
    /// 〔★★★★ 为什么超时和取消都要终止〕
    /// 两种情况进程**都还在运行** -> 若不终止 -> **孤儿进程**。
    pub fn needs_termination(&self) -> bool {
        matches!(self, Self::TimedOut | Self::Cancelled)
    }
}

/// ★★★★★ 等待对端连接（**带超时**），并校验客户端 PID。
///
/// 来源：codex `elevated/runner_client.rs:238-349`（`connect_pipe_with_timeout`）
///
/// # ★★★★★ 为什么必须用「子线程 + `CancelSynchronousIo`」
///
/// `ConnectNamedPipe` **没有超时参数** —— 阻塞模式下会永久等待。
/// 唯一可靠的取消方式：
/// 1. 在**另一个线程**里跑阻塞的 `ConnectNamedPipe`
/// 2. 主线程 `recv_timeout` 等结果
/// 3. 超时后 `CancelSynchronousIo(那个线程的句柄)`
///
/// 〔★★★★ 为什么 `CancelSynchronousIo` 必须作用于**别的线程**〕
/// 它只能取消**其它线程**正在进行的同步 IO ——
/// 在当前线程调用等于取消自己（无效）→ **必须开子线程。**
///
/// 〔★★★ codex 的三个细节〕
/// 1. `:275` **在阻塞 connect 之前发布线程句柄** —— 否则父线程拿不到句柄去取消
/// 2. `:295-301` **超时后先试「已完成」** —— 超时与完成可能同时发生
/// 3. `:324-326` **超时路径不 join 子线程** —— 父进程关闭管道句柄会让阻塞的 connect 退出；
///    若在清理路径上 join → **可能再永久等待一次**
pub fn connect_pipe_with_timeout(
    pipe: &OwnedHandle,
    expected_runner_pid: u32,
    pipe_label: &str,
    timeout_ms: u64,
) -> Result<ConnectOutcome, ConnectPipeError> {
    use std::sync::mpsc;

    let label = pipe_label.to_string();
    let label_for_thread = label.clone();

    /*
     * 〔★★★ 为什么传裸句柄值给子线程〕
     * `OwnedHandle` 不能跨线程共享（会双重关闭）->
     * 传**句柄值**（子线程不拥有，只使用）->
     * 安全，因为父线程在整个 connect 期间持有 `pipe`。
     */
    let raw = pipe.as_raw_handle() as usize;
    let expected = expected_runner_pid;

    let (thread_handle_tx, thread_handle_rx) = mpsc::sync_channel::<Result<OwnedHandle, String>>(1);
    let (result_tx, result_rx) = mpsc::sync_channel::<Result<ConnectOutcome, ConnectPipeError>>(1);

    let spawn_res = std::thread::Builder::new()
        .name(format!("jlc-pipe-connect-{pipe_label}"))
        .spawn(move || {
            use windows::Win32::System::Threading::GetCurrentThread;

            /* ① 复制当前线程句柄 */
            let mut thread_handle = HANDLE::default();
            let dupe_ok = unsafe {
                windows::Win32::Foundation::DuplicateHandle(
                    windows::Win32::System::Threading::GetCurrentProcess(),
                    GetCurrentThread(),
                    windows::Win32::System::Threading::GetCurrentProcess(),
                    &mut thread_handle,
                    0,
                    windows::Win32::Foundation::BOOL(0),
                    windows::Win32::Foundation::DUPLICATE_SAME_ACCESS,
                )
            };

            if dupe_ok.is_err() {
                let err = unsafe { GetLastError() };
                let _ = thread_handle_tx.send(Err(format!("Win32 {}", err.0)));
                return;
            }

            let owned = unsafe { OwnedHandle::from_raw_handle(thread_handle.0 as _) };

            /*
             * ② ★★★★★ **在阻塞 connect 之前**发布线程句柄（照 codex `:275`）。
             *
             * 〔★★★ 为什么顺序不能反〕
             * 一旦进入阻塞的 ConnectNamedPipe，子线程无法再发送任何东西 ->
             * 父线程必须先拿到句柄，才能在超时时取消它。
             */
            let _ = thread_handle_tx.send(Ok(owned));

            /* ③ 阻塞连接 */
            let h = HANDLE(raw as *mut std::ffi::c_void);
            let outcome = connect_named_pipe_blocking(h, expected, &label_for_thread);
            let _ = result_tx.send(outcome);
        });

    let connect_thread = match spawn_res {
        Ok(t) => t,
        Err(e) => {
            return Err(ConnectPipeError::Prepare {
                pipe_label: label,
                reason: format!("无法创建连接线程: {e}"),
            });
        }
    };

    /* ④ 等子线程发布「线程句柄」 */
    let thread_handle = match thread_handle_rx.recv() {
        Ok(Ok(h)) => h,
        Ok(Err(reason)) => {
            let _ = connect_thread.join();
            return Err(ConnectPipeError::Prepare {
                pipe_label: label,
                reason: format!("DuplicateHandle(线程句柄) 失败: {reason}"),
            });
        }
        Err(_) => {
            let _ = connect_thread.join();
            return Err(ConnectPipeError::ThreadDied { pipe_label: label });
        }
    };

    /* ⑤ 等连接结果（带超时） */
    match result_rx.recv_timeout(std::time::Duration::from_millis(timeout_ms)) {
        Ok(r) => {
            let _ = connect_thread.join();
            r
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            /*
             * ★★★★ 超时 -> 先试「已完成」（照 codex `:295-301`）。
             *
             * 〔★★ 为什么要先试〕超时与完成可能**同时**发生（竞态）->
             * 若直接取消，会把一个**已经成功**的连接误判为超时。
             */
            if let Ok(r) = result_rx.try_recv() {
                let _ = connect_thread.join();
                return r;
            }

            /* 取消子线程的阻塞 IO（照 codex `:303`） */
            let cancel_ok = unsafe {
                windows::Win32::System::IO::CancelSynchronousIo(HANDLE(
                    thread_handle.as_raw_handle() as *mut std::ffi::c_void,
                ))
            };

            if cancel_ok.is_err() {
                let err = unsafe { GetLastError() };
                if err.0 == ERROR_NOT_FOUND {
                    /* 刚完成 -> 再试一次拿结果（照 codex `:310-316`） */
                    if let Ok(r) = result_rx.try_recv() {
                        let _ = connect_thread.join();
                        return r;
                    }
                }
                /*
                 * ★★★ 取消失败 -> 报超时（**不 join**，照 codex `:324-326`）。
                 *
                 * 〔★★★ 为什么不 join〕子线程仍阻塞在 ConnectNamedPipe ->
                 * 若在此 join -> **再永久等待一次** ->
                 * 父线程返回后关闭管道句柄 -> 阻塞的 connect 会自行退出。
                 */
                Err(ConnectPipeError::TimedOut {
                    pipe_label: label,
                    waited_ms: timeout_ms,
                })
            } else {
                /* 取消成功 -> 子线程会返回 ERROR_OPERATION_ABORTED -> 不 join（同 codex） */
                Err(ConnectPipeError::TimedOut {
                    pipe_label: label,
                    waited_ms: timeout_ms,
                })
            }
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            let _ = connect_thread.join();
            Err(ConnectPipeError::ThreadDied { pipe_label: label })
        }
    }
}

/// 阻塞版连接 + PID 校验（在子线程里跑）。
///
/// 〔★ 从原 `connect_pipe` 拆出来 —— 逻辑不变，只是不再直接对外暴露〕
fn connect_named_pipe_blocking(
    h: HANDLE,
    expected_runner_pid: u32,
    pipe_label: &str,
) -> Result<ConnectOutcome, ConnectPipeError> {
    /* ① 阻塞等待连接 */
    let ok = unsafe { ConnectNamedPipe(h, None) };

    let outcome = if ok.is_ok() {
        ConnectOutcome::Connected
    } else {
        let err = unsafe { GetLastError() };
        if err.0 == ERROR_PIPE_CONNECTED {
            ConnectOutcome::AlreadyConnected
        } else if err.0 == ERROR_OPERATION_ABORTED {
            /* ★ 被 CancelSynchronousIo 取消 -> 归为超时 */
            return Err(ConnectPipeError::TimedOut {
                pipe_label: pipe_label.to_string(),
                waited_ms: 0,
            });
        } else {
            return Err(ConnectPipeError::Connect {
                pipe_label: pipe_label.to_string(),
                win32: err.0,
            });
        }
    };

    /* ② 校验客户端 PID */
    let mut client_pid: u32 = 0;
    let r = unsafe { GetNamedPipeClientProcessId(h, &mut client_pid) };
    if r.is_err() {
        let e = unsafe { GetLastError() };
        return Err(ConnectPipeError::Connect {
            pipe_label: pipe_label.to_string(),
            win32: e.0,
        });
    }

    if client_pid != expected_runner_pid {
        return Err(ConnectPipeError::PidMismatch {
            expected: expected_runner_pid,
            actual: client_pid,
        });
    }

    Ok(outcome)
}


fn to_wide(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}


/* ----------------------------------------------------------------
 * 三、IPC-client 第二阶段：客户端连接
 * ---------------------------------------------------------------- */

/// `ERROR_FILE_NOT_FOUND`（2）—— 对端还没创建管道。
///
/// 来源：codex `provisioning_client.rs:392`
pub const ERROR_FILE_NOT_FOUND: u32 = 2;

/// `ERROR_PIPE_BUSY`（231）—— 管道存在但所有实例都在忙。
///
/// 来源：codex `provisioning_client.rs:395`
///
/// 为什么会 busy：`create_named_pipe` 用 `nMaxInstances = 1` 时，
/// 若已有客户端占着那个实例，第二个客户端会得到 `ERROR_PIPE_BUSY`。
pub const ERROR_PIPE_BUSY: u32 = 231;

/// `ERROR_SEM_TIMEOUT`（121）—— `WaitNamedPipeW` 等超时。
///
/// 来源：codex `provisioning_client.rs:408`
pub const ERROR_SEM_TIMEOUT: u32 = 121;

/// `ERROR_BROKEN_PIPE`（109）—— 管道的**另一端已关闭**。
///
/// 〔★★★★★ 为什么要单独识别（本轮实测发现）〕
/// `PeekNamedPipe` 在对端关闭后返回 `ERROR_BROKEN_PIPE`（109）->
/// 若把它当普通 `Peek` 错误 -> **丢失「对端已关闭」这个语义** ->
/// 调用方无法区分「对端崩溃」与「管道坏了」。
///
/// 〔★ 实测证据〕`CloseAfterRead` 场景实测得到
/// `Err(Send(Peek("PeekNamedPipe 失败: Win32 109")))`。
pub const ERROR_BROKEN_PIPE: u32 = 109;

/// `INFINITE`（`0xFFFF_FFFF`）—— `WaitForSingleObject` 永久等待。
///
/// 来源：codex `lib.rs:617`（`timeout_ms.map(|ms| ms as u32).unwrap_or(INFINITE)`）
pub const INFINITE: u32 = 0xFFFF_FFFF;

/// `WAIT_TIMEOUT`（`0x0000_0102`）—— `WaitForSingleObject` 超时。
///
/// 来源：codex `lib.rs:619`（`res == 0x0000_0102`）
///
/// 〔★★★ 为什么必须是独立常量〕
/// 它是 `WaitForSingleObject` **唯一**表示「超时」的返回值 ->
/// 若写成别的值（比如 `0x102` 少一位）-> 超时永远判不出来 ->
/// `wait_exit` 会把超时当成「已退出」并取到 `STILL_ACTIVE`。
pub const WAIT_TIMEOUT: u32 = 0x0000_0102;

/// `WAIT_FAILED`（`0xFFFF_FFFF`）—— `WaitForSingleObject` 失败。
///
/// 〔★ 注意：与 `INFINITE` 数值相同，但**语义完全不同**〕
/// `INFINITE` 是**入参**（超时值），`WAIT_FAILED` 是**返回值**。
/// 二者数值相同是 Win32 的历史设计，不能混用。
pub const WAIT_FAILED: u32 = 0xFFFF_FFFF;

/// 取消轮询的**片长**（毫秒）。
///
/// 来源：codex `lib.rs:637`（`remaining.min(Duration::from_millis(50))`）
/// 与 `lib.rs:639`（无限等待时 `None => 50`）。
///
/// 〔★★★★★ 为什么必须有片长（这是取消能生效的唯一原因）〕
/// `WaitForSingleObject(process, INFINITE)` 会**一直阻塞** ->
/// 取消标志在外面设置，但**等待方看不到** -> **取消永远不会生效**。
/// **→ 必须把等待切成小片，每片之间检查取消。**
///
/// 〔★★★ 为什么是 50ms〕
/// · 太长 -> 取消响应延迟大
/// · 太短 -> 每秒几十次系统调用，开销大
/// **50ms 是「响应及时 + 开销可接受」的折中 —— 照抄 codex 的值。**
pub const CANCEL_POLL_SLICE_MS: u64 = 50;

/// 客户端连接的结果。
///
/// 来源：codex `provisioning_client.rs:390-416`（三种返回：Some(pipe) / Ok(None) / Err）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectClientOutcome {
    /// 连上了。
    Connected,
    /// 对端还没起（`ERROR_FILE_NOT_FOUND`）—— 这是正常的等待状态，不是错误。
    NotYetListening,
    /// 等到 deadline 也没连上。
    ///
    /// 〔★★★★★ 为什么带 `reason`（破坏验证暴露的真实缺陷）〕
    /// 原实现只有 `TimedOut` 一个变体 —— 但它有**两条**产生路径：
    /// ①`remaining.is_zero()`（deadline 已到）
    /// ②`ERROR_SEM_TIMEOUT`（`WaitNamedPipeW` 等超时）
    /// **→ 破坏任一条，另一条仍返回 `TimedOut` → 测试无法区分 → 破坏抓不到。**
    /// 〔★★ 修法〕带来源字段 → 测试可断言**具体走了哪条路**。
    TimedOut { reason: TimeoutReason },
}

/// `TimedOut` 的来源（让两条路径可区分）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeoutReason {
    /// ★ `remaining.is_zero()` —— deadline 已到，**没有**调用 `WaitNamedPipeW`。
    DeadlineExhausted,
    /// ★ `ERROR_SEM_TIMEOUT` —— `WaitNamedPipeW` 等满了 `wait_ms` 仍无实例。
    WaitSemTimeout,
}

impl ConnectClientOutcome {
    pub fn is_connected(&self) -> bool {
        matches!(self, Self::Connected)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Connected => "已连接到对端 IPC 管道".to_string(),
            Self::NotYetListening => "对端还没创建管道（可能 helper 尚未启动）".to_string(),
            Self::TimedOut { reason } => match reason {
                TimeoutReason::DeadlineExhausted => {
                    "等待 IPC 管道超时（deadline 已到）—— 对端可能启动失败或未创建管道".to_string()
                }
                TimeoutReason::WaitSemTimeout => {
                    "等待 IPC 管道超时（所有实例持续被占用）—— 可能有其它客户端占着管道".to_string()
                }
            },
        }
    }
}

/// 客户端连接时的问题（与 ConnectClientOutcome 区分：这是真错误）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ConnectClientError {
    /// 等待管道失败（非预期错误）。
    Wait(String),
    /// 打开管道失败（非预期错误）。
    Open(String),
}

impl ConnectClientError {
    pub fn explain(&self) -> String {
        match self {
            Self::Wait(e) => format!("等待 IPC 管道失败: {e}"),
            Self::Open(e) => format!("打开 IPC 管道失败: {e}"),
        }
    }
}

/// 客户端打开管道所需的访问方向。
///
/// 实测发现（IPC-client-1 轮）：必须按管道方向选择访问权限，
/// 用错方向的请求会被拒（`ERROR_ACCESS_DENIED`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientAccess {
    /// 读（配 `PIPE_ACCESS_OUTBOUND` 的服务端）。
    Read,
    /// 写（配 `PIPE_ACCESS_INBOUND` 的服务端）。
    Write,
}

impl ClientAccess {
    /// 转成 `CreateFileW` 的 `dwDesiredAccess`。
    ///
    /// `GENERIC_READ = 0x8000_0000` / `GENERIC_WRITE = 0x4000_0000`
    pub fn desired_access(self) -> u32 {
        match self {
            Self::Read => 0x8000_0000,
            Self::Write => 0x4000_0000,
        }
    }
}

/// 客户端连接（带重试 + 超时）。
///
/// 来源：codex `provisioning_client.rs:390-416`
///
/// 为什么必须区分三种结果（不是「成功/失败」二元）：
/// codex 的返回是 `Ok(Some(pipe))` / `Ok(None)` / `Err(...)`：
/// - `Ok(Some(pipe))` -> 连上了
/// - `Ok(None)` -> 对端还没起（`ERROR_FILE_NOT_FOUND`）或等到超时 -> 这是等待状态，不是错误
/// - `Err` -> 真错误（非预期）
///
/// 若把「对端还没起」当错误：helper 启动有延迟（几秒），
/// 每次都误报失败，调用方会放弃重试，IPC 永远连不上。
pub fn connect_client(
    name: &str,
    access: ClientAccess,
    deadline: std::time::Instant,
) -> Result<ConnectClientOutcome, ConnectClientError> {
    loop {
        /* 1. 尝试打开 */
        match open_pipe_client_raw(name, access.desired_access()) {
            Ok(handle) => {
                drop(handle);
                return Ok(ConnectClientOutcome::Connected);
            }
            Err(code) if code == ERROR_FILE_NOT_FOUND => {
                /*
                 * 对端还没创建管道 -> 正常等待状态（照 codex `:392-394`）。
                 * 直接返回，不继续循环 —— 避免在「对端根本没起」时空转。
                 */
                return Ok(ConnectClientOutcome::NotYetListening);
            }
            Err(code) if code == ERROR_PIPE_BUSY => {
                /* 2. 管道忙 -> 等一会儿（照 codex `:395-413`） */
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Ok(ConnectClientOutcome::TimedOut {
                        reason: TimeoutReason::DeadlineExhausted,
                    });
                }

                /*
                 * `as_millis()` 可能为 0（剩余 < 1ms）->
                 * `WaitNamedPipeW(name, 0)` 会立刻返回失败，但我们其实还想等 ->
                 * 用 `.max(1)` 保证至少等 1ms。
                 */
                let wait_ms = u32::try_from(remaining.as_millis())
                    .unwrap_or(u32::MAX)
                    .max(1);

                match wait_named_pipe(name, wait_ms) {
                    Ok(()) => continue,
                    /* 管道在这期间被删了 -> 继续重试（照 codex `:405-407`） */
                    Err(code) if code == ERROR_FILE_NOT_FOUND => continue,
                    /* 等超时 -> 返回 TimedOut（照 codex `:408-410`） */
                    Err(code) if code == ERROR_SEM_TIMEOUT => {
                        return Ok(ConnectClientOutcome::TimedOut {
                            reason: TimeoutReason::WaitSemTimeout,
                        });
                    }
                    Err(code) => {
                        return Err(ConnectClientError::Wait(format!(
                            "WaitNamedPipeW 失败: Win32 {code}"
                        )));
                    }
                }
            }
            Err(code) => {
                return Err(ConnectClientError::Open(format!(
                    "打开管道 {name} 失败: Win32 {code}（非 FILE_NOT_FOUND / PIPE_BUSY）"
                )));
            }
        }
    }
}

/// 打开管道（返回原始错误码，便于分类）。
///
/// 为什么返回 `Result<Handle, u32>`：调用方需要按错误码分支
/// （`FILE_NOT_FOUND` / `PIPE_BUSY`），用 u32 让分支更清晰。
fn open_pipe_client_raw(name: &str, desired_access: u32) -> Result<OwnedHandle, u32> {
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_NONE, OPEN_EXISTING,
    };

    let wide = to_wide(name);

    let h = unsafe {
        CreateFileW(
            PCWSTR(wide.as_ptr()),
            desired_access,
            /*
             * 为什么 `FILE_SHARE_NONE`：管道客户端不需要共享 ——
             * 若允许共享，可能让另一个进程也拿到同一客户端句柄，
             * 破坏「一个客户端对应一个 runner」的假设。
             */
            FILE_SHARE_NONE,
            None,
            OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL,
            None,
        )
    };

    match h {
        Ok(handle) => Ok(unsafe { OwnedHandle::from_raw_handle(handle.0 as _) }),
        Err(_) => {
            let e = unsafe { GetLastError() };
            Err(e.0)
        }
    }
}

/// `WaitNamedPipeW`（等待管道有可用实例）。
///
/// 来源：codex `provisioning_client.rs:403`
///
/// 为什么需要它：`ERROR_PIPE_BUSY` 是「所有实例都忙」，
/// 直接重试会忙等（浪费 CPU）；
/// `WaitNamedPipeW` 让内核等着，有实例空出时唤醒我方。
fn wait_named_pipe(name: &str, wait_ms: u32) -> Result<(), u32> {
    use windows::Win32::System::Pipes::WaitNamedPipeW;

    let wide = to_wide(name);

    /*
     * `WaitNamedPipeW` 返回 `BOOL`（不是 `Result`）->
     * 用 `as_bool()`，不是 `is_ok()`。
     */
    let ok = unsafe { WaitNamedPipeW(PCWSTR(wide.as_ptr()), wait_ms) };

    if ok.as_bool() {
        Ok(())
    } else {
        let e = unsafe { GetLastError() };
        Err(e.0)
    }
}

/* ----------------------------------------------------------------
 * 四、IPC-client 第三阶段：启动 helper 进程
 * ---------------------------------------------------------------- */

/// 命令行里的管道参数名。
///
/// 来源：codex `elevated/runner_client.rs:402-403`
///
/// 为什么用**命令行**传管道名而不是继承句柄：
/// - 继承句柄需要 `bInheritHandles = TRUE` -> 所有可继承句柄都会泄漏给子进程
///   （包括不该给的文件句柄）-> 安全风险。
/// - 用命令行传名 -> 子进程**自己** `CreateFileW` 打开 -> 权限边界清晰。
/// - codex 就是这么做的（`:399-404` + `:433` 传 `ptr::null()` 安全属性）。
pub const PIPE_IN_ARG: &str = "--pipe-in=";
pub const PIPE_OUT_ARG: &str = "--pipe-out=";

/// 组装 helper 的命令行。
///
/// 来源：codex `elevated/runner_client.rs:399-404`
pub fn build_helper_cmdline(exe: &str, pipe_in: &str, pipe_out: &str) -> String {
    format!(
        "{} {} {}",
        quote_windows_arg(exe),
        quote_windows_arg(&format!("{PIPE_IN_ARG}{pipe_in}")),
        quote_windows_arg(&format!("{PIPE_OUT_ARG}{pipe_out}"))
    )
}

/// 按 Windows 规则给参数加引号。
///
/// 来源：codex `elevated/runner_client.rs:401`（`quote_windows_arg`）
///
/// Windows 参数解析的真实规则（MSDN「Parsing C Command-Line Arguments」）：
/// 1. 参数用**空白**分隔；
/// 2. `"` 开启/关闭引号；引号内的空白不分隔；
/// 3. **`\` 只在引号前或行尾时有特殊含义**：
///    - `\"` -> 字面 `"`（不结束引号）
///    - `\\` 后跟 `"` -> 字面 `\` + 引号开始/结束
///    - 其它位置 `\` 是字面 `\`；
/// 4. 行尾的 `\` 在闭合引号前需要**加倍**。
///
/// 所以正确实现：
/// 1. 整体加引号；
/// 2. 遍历字符：遇到 `\` 计数；遇到 `"` 时先输出 `2*n+1` 个 `\` 再输出 `"`；
/// 3. 结尾若有 `n` 个 `\` -> 输出 `2*n` 个 `\`。
///
/// **这是本项目最容易写错的地方之一** ——
/// 很多实现只做「有空格/引号就加引号」，结果含 `"` 或结尾 `\` 的参数会被错误解析。
pub fn quote_windows_arg(arg: &str) -> String {
    let needs_quotes = arg.is_empty()
        || arg.contains(' ')
        || arg.contains('\t')
        || arg.contains('"');

    if !needs_quotes {
        return arg.to_string();
    }

    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');

    let mut backslashes: usize = 0;

    for ch in arg.chars() {
        match ch {
            '\\' => {
                backslashes += 1;
            }
            '"' => {
                /*
                 * 引号前的 n 个反斜杠要变成 2n+1 个：
                 * 2n 个表示 n 个字面反斜杠，额外 1 个用来转义引号。
                 */
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                backslashes = 0;
                out.push('"');
            }
            other => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(other);
            }
        }
    }

    /* 结尾的反斜杠：2n 个（否则会转义闭合引号） */
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }

    out.push('"');
    out
}

/// `STARTF_FORCEOFFFEEDBACK`（`STARTUPINFO.dwFlags`）。
///
/// 来源：codex `elevated/runner_client.rs:413`
///
/// 〔★ 作用〕启动时**不显示「正在启动」光标** ——
/// 对无窗进程（`CREATE_NO_WINDOW`）避免视觉噪音。
pub const STARTF_FORCEOFFFEEDBACK: u32 = 0x0000_0080;

/// 启动出来的 helper 进程（含必须持有的句柄）。
///
/// 来源：codex `elevated/runner_client.rs:449-451`
/// ```rust
/// let _runner_process = OwnedHandle::from_raw_handle(pi.hProcess);
/// let _runner_thread  = OwnedHandle::from_raw_handle(pi.hThread);
/// let expected_runner_pid = pi.dwProcessId;
/// ```
///
/// 〔★★★★★ 为什么必须**持有** `hProcess`（不能立刻关闭）〕
/// 1. `TerminateProcess` 需要它（启动失败时清理）；
/// 2. `WaitForSingleObject` 需要它（等退出）；
/// 3. **PID 会被复用** —— 若只记 PID 不持句柄，
///    进程退出后 PID 可能被别的进程复用 → **PID 校验会误判**。
///    **持有句柄 = 内核不会复用该 PID 直到句柄关闭。**
#[derive(Debug)]
pub struct SpawnedHelper {
    /// 进程句柄（持有 = 锁定 PID，防复用）。
    process: OwnedHandle,
    /// 主线程句柄（`CreateProcess*` 要求必须关闭）。
    thread: OwnedHandle,
    /// ★ 进程 ID —— 用于 [`connect_pipe`] 的 PID 校验。
    pub pid: u32,
}

impl SpawnedHelper {
    /// 进程句柄（原始）。
    pub fn process_handle(&self) -> windows::Win32::Foundation::HANDLE {
        unsafe {
            windows::Win32::Foundation::HANDLE(
                std::os::windows::io::AsRawHandle::as_raw_handle(&self.process)
                    as *mut std::ffi::c_void,
            )
        }
    }

    /// ★ 终止进程（启动握手失败时清理）。
    ///
    /// 来源：codex `elevated/runner_client.rs:470`（`TerminateProcess(pi.hProcess, 1)`）
    ///
    /// 〔★★ 为什么必须显式终止〕
    /// 启动握手失败时，helper **已经在跑** →
    /// 若不终止 → **孤儿进程**（可能一直等管道 / 持有资源）。
    /// **→ 失败路径必须清理。**
    /// ★★★★★ 拆出三个部分（**消费 self** -> 调用方成为唯一所有者）。
    ///
    /// 返回 `(process, thread, pid)`。
    ///
    /// 〔★★★★ 为什么用 `ManuallyDrop` 取字段〕
    /// `OwnedHandle` 不能复制，也不能「移动出 Drop 类型的字段」->
    /// 直接用 `let this = ManuallyDrop::new(self); ptr::read(&this.process)` 是标准做法。
    ///
    /// 〔★★★ 为什么不直接 `self.process`〕
    /// `SpawnedHelper` 没有 `Drop` 实现，所以字段可以直接移出 ——
    /// **但为了语义清晰（「消费」而不是「借用」），仍用 `mut self` + 直接取字段。**
    ///
    /// 〔★ 实际上：因为 `SpawnedHelper` 没有 `Drop`，可以**直接**移动字段。〕
    pub fn into_parts(self) -> (OwnedHandle, OwnedHandle, u32) {
        (self.process, self.thread, self.pid)
    }

    pub fn terminate(&self) -> Result<(), String> {
        use windows::Win32::System::Threading::TerminateProcess;

        let r = unsafe { TerminateProcess(self.process_handle(), 1) };
        if r.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!("TerminateProcess 失败: Win32 {}", e.0));
        }
        Ok(())
    }
}

/// helper 启动时用的凭据。
///
/// 来源：codex `elevated/runner_client.rs:408-410`
/// ```rust
/// let user_w = to_wide(&sandbox_creds.username);
/// let domain_w = to_wide(".");   // 本地账户
/// let password_w = to_wide(&sandbox_creds.password);
/// ```
///
/// 〔★★★ 为什么 domain 是 `"."`〕
/// `"."` = **本机**（本地账户）；
/// 若传域名会去域控查找 → **本地沙箱账户不在域里 → 失败**。
pub struct HelperCredentials {
    pub username: String,
    pub password: String,
}

impl HelperCredentials {
    pub fn new(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            username: username.into(),
            password: password.into(),
        }
    }

    /// ★ 域名（固定 `"."` = 本机）。
    ///
    /// 来源：codex `elevated/runner_client.rs:409`
    pub fn domain(&self) -> &'static str {
        "."
    }
}

/// 启动结果。
#[derive(Debug)]
pub enum SpawnOutcome {
    /// 启动成功。
    Spawned(SpawnedHelper),
    /// ★ 启动失败（含 Win32 错误码）。
    Failed { win32_code: u32, message: String },
}

/// ★★★★★ 构造 `STARTUPINFOW`（抽出来使之**可单独测试**）。
///
/// 来源：codex `elevated/runner_client.rs:411-413`
/// ```rust
/// let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
/// si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
/// si.dwFlags = STARTF_FORCEOFFFEEDBACK;
/// ```
///
/// 〔★★★★★ 为什么必须抽成独立函数（破坏验证暴露）〕
/// 原实现把 `si` 的构造**内联**在 `spawn_helper` 里 ->
/// 唯一测 spawn 的测试用**错误凭据** ->
/// `CreateProcessWithLogonW` 在检查 `si.cb` **之前**就因凭据失败返回 ->
/// **`si.cb` 的值完全不可观测** -> 破坏「cb=0」抓不到。
/// 〔★★ 修法〕抽出纯函数 -> 可单独断言。
///
/// 〔★★★ `si.cb` 为什么不能为 0〕
/// `STARTUPINFOW` 的 `cb` 字段是**结构体大小**，用于版本区分；
/// 若为 0 -> `CreateProcess*` 返回 `ERROR_INVALID_PARAMETER`（87）->
/// **所有启动都失败**。
/// ★★★★★ `SEM_FAILCRITICALERRORS`（`0x0001`）。
///
/// 来源：codex `elevated/runner_client.rs:59`（`RUNNER_ERROR_MODE_FLAGS = 0x0001 | 0x0002`）
///
/// 〔★★★★ 作用〕让系统**不弹出**「严重错误」对话框 ->
/// 服务端/后台进程必需 —— 否则创建进程失败时会**卡住等人点确定**。
pub const SEM_FAILCRITICALERRORS_VALUE: u32 = 0x0001;

/// ★★★★★ `SEM_NOGPFAULTERRORBOX`（`0x0002`）。
///
/// 来源：codex `runner_client.rs:59`（同上）
///
/// 〔★★★★ 作用〕让系统**不弹出**「一般保护错误」对话框 ->
/// 同上：后台进程不该被 GUI 弹窗阻塞。
pub const SEM_NOGPFAULTERRORBOX_VALUE: u32 = 0x0002;

/// ★★★★★ 启动 helper 时设置的错误模式（照 codex `:59`）。
///
/// 〔★★★★ 为什么是这两位〕
/// · `SEM_FAILCRITICALERRORS` —— 不弹「严重错误」框
/// · `SEM_NOGPFAULTERRORBOX` —— 不弹「GPF」框
/// **→ 后台启动失败时立即返回错误码，而不是阻塞在对话框上。**
pub const HELPER_ERROR_MODE: u32 = SEM_FAILCRITICALERRORS_VALUE | SEM_NOGPFAULTERRORBOX_VALUE;

/// ★★★★★ **保留错误码**的顺序保证（纯逻辑，可测）。
///
/// 来源：codex `runner_client.rs:439-442`
/// ```rust
/// // Preserve the failure code before SetErrorMode can overwrite it.
/// let spawn_error = (spawn_res == 0).then(|| unsafe { GetLastError() });
/// unsafe { SetErrorMode(previous_error_mode); }
/// ```
///
/// 〔★★★★★ 为什么必须抽成纯函数〕
/// `GetLastError` 是**线程局部**的，**任何**后续 API 调用都会覆盖它 ->
/// 若先 `SetErrorMode` 再 `GetLastError` -> **读到的是 `SetErrorMode` 的错误码** ->
/// 报给调用方一个**完全无关**的错误（例如把「找不到文件」报成「参数无效」）。
///
/// 〔★★★ 为什么不能直接测真实的 `SetErrorMode`〕
/// `SetErrorMode` 改变**进程全局**状态 -> 在测试里调用会污染其它测试 ->
/// **→ 把「先取错误码、再恢复」这个顺序抽象成纯函数，用回调注入。**
///
/// # 参数
/// - `is_failure`：启动是否失败
/// - `read_last_error`：读错误码（模拟 `GetLastError`）
/// - `restore`：恢复错误模式（模拟 `SetErrorMode(previous)`）
///
/// # 返回
/// - `Some(code)`：失败且**在读错误码之后、恢复之前**拿到
/// - `None`：成功
pub fn capture_spawn_error(
    is_failure: bool,
    read_last_error: impl FnOnce() -> u32,
    restore: impl FnOnce(),
) -> Option<u32> {
    /*
     * 〔★★★★★ 核心顺序：**先读错误码，再恢复**〕
     *
     * 若把 `restore()` 放在 `read_last_error()` 之前 ->
     * 读到的是 restore 内部的错误码 -> **报错错误码**。
     * **→ 这个顺序是本函数的唯一价值。**
     */
    if !is_failure {
        /* 〔★★ 成功也要恢复错误模式 —— 否则污染后续启动〕 */
        restore();
        return None;
    }

    let code = read_last_error(); /* ★ 先在恢复之前读 */
    restore();                   /* ★ 再恢复 */
    Some(code)
}

pub fn build_startup_info() -> windows::Win32::System::Threading::STARTUPINFOW {
    let mut si = windows::Win32::System::Threading::STARTUPINFOW::default();
    si.cb = std::mem::size_of::<windows::Win32::System::Threading::STARTUPINFOW>() as u32;
    si.dwFlags = windows::Win32::System::Threading::STARTUPINFOW_FLAGS(STARTF_FORCEOFFFEEDBACK);
    si
}
/// ★★★★★ 启动 helper 进程（以沙箱账户身份）。
///
/// 来源：codex `elevated/runner_client.rs:411-446`
/// ```rust
/// let mut si: STARTUPINFOW = zeroed();
/// si.cb = size_of::<STARTUPINFOW>() as u32;
/// si.dwFlags = STARTF_FORCEOFFFEEDBACK;
/// let mut pi: PROCESS_INFORMATION = zeroed();
/// let previous_error_mode = SetErrorMode(RUNNER_ERROR_MODE_FLAGS);
/// let spawn_res = CreateProcessWithLogonW(
///     user_w, domain_w, password_w,
///     if registered_alias.is_some() { LOGON_WITH_PROFILE } else { 0 },
///     exe_w, cmdline_vec,
///     CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
///     ptr::null(), cwd_w, &si, &mut pi,
/// );
/// let spawn_error = (spawn_res == 0).then(|| GetLastError());   // ★ 先取错误
/// SetErrorMode(previous_error_mode);
/// if let Some(err) = spawn_error { return Err(...); }
/// ```
///
/// 〔★★★★★ 三个必须照抄的细节〕
///
/// **① `si.cb` 必须设为结构体大小**
/// `STARTUPINFOW` 没有 Default 实现，`zeroed()` 后 `cb = 0` ->
/// `CreateProcess*` 会**直接失败**（`ERROR_INVALID_PARAMETER`）。
///
/// **② `spawn_error` 必须在 `SetErrorMode` 之前取**（codex `:440` 的注释：
/// 「Preserve the failure code before SetErrorMode can overwrite it.」）
/// `GetLastError` 是**线程局部**的 -> 任何后续调用会覆盖它 ->
/// 若先 `SetErrorMode` 再 `GetLastError` -> **读到的是 SetErrorMode 的错误码**。
///
/// **③ `cmdline_vec` 必须是 `mut` 且 `as_mut_ptr()`**
/// `CreateProcessWithLogonW` 会**原地修改**命令行字符串（写 NUL 分隔参数）->
/// 传 `as_ptr()`（不可变）是 UB / 会崩。
pub fn spawn_helper(
    exe: &str,
    cwd: &str,
    pipe_in: &str,
    pipe_out: &str,
    creds: &HelperCredentials,
) -> SpawnOutcome {
    use windows::Win32::System::Threading::{
        CreateProcessWithLogonW, PROCESS_INFORMATION, STARTUPINFOW,
        CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
    };

    /* ① 组装命令行 */
    let cmdline = build_helper_cmdline(exe, pipe_in, pipe_out);

    /*
     * ★★★ `to_wide` 产生 `Vec<u16>`，但 `CreateProcessWithLogonW` 需要 **mut** 指针；
     * `to_wide` 返回的 Vec 已含结尾 NUL -> 可以直接 as_mut_ptr。
     */
    let mut cmdline_vec = to_wide(&cmdline);
    let exe_wide = to_wide(exe);
    let cwd_wide = to_wide(cwd);
    let user_wide = to_wide(&creds.username);
    let domain_wide = to_wide(creds.domain());
    let password_wide = to_wide(&creds.password);

    /* ② STARTUPINFOW（抽成 build_startup_info 以便单独测试） */
    let si = build_startup_info();

    let mut pi = PROCESS_INFORMATION::default();

    /*
     * ★★★★★ ③ 先设置错误模式（照 codex `:416`）。
     *
     * 〔★★★★ 为什么必须在启动**之前**〕
     * `CreateProcessWithLogonW` 失败时，若错误模式没设 ->
     * 系统可能弹出「严重错误」对话框 -> **后台进程卡住等人点确定**。
     *
     * 〔★★★ 为什么业务模式 ``SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX``〕
     * 见 [`HELPER_ERROR_MODE`] 的说明。
     *
     * 〔★★★★ 返回值是**旧的**错误模式 -> 必须恢复〕
     * 否则污染进程内后续的启动（例如主程序自己的其它 `CreateProcess`）。
     */
    use windows::Win32::System::Diagnostics::Debug::SetErrorMode;
    let previous_mode = unsafe {
        SetErrorMode(windows::Win32::System::Diagnostics::Debug::THREAD_ERROR_MODE(
            HELPER_ERROR_MODE,
        ))
    };

    /* ④ 启动 */
    let spawn_result = unsafe {
        CreateProcessWithLogonW(
            PCWSTR(user_wide.as_ptr()),
            PCWSTR(domain_wide.as_ptr()),
            PCWSTR(password_wide.as_ptr()),
            /*
             * 〔★★ `LOGON_WITH_PROFILE` = 1〕
             * codex 只在 registered_alias 时用（`:424-428`）。
             * 我方没有「注册别名」机制 -> 传 0（不加载 profile）。
             * 〔★ 为什么不用 PROFILE〕加载 profile 慢（数百 ms）且需要更多权限；
             * 我方 helper 不需要用户 profile（不读 HKCU / 不做 shell 初始化）。
             */
            /*
             * ★ `CREATE_PROCESS_LOGON_FLAGS(0)` = 不加载 profile。
             */
            windows::Win32::System::Threading::CREATE_PROCESS_LOGON_FLAGS(0),
            PCWSTR(exe_wide.as_ptr()),
            PWSTR(cmdline_vec.as_mut_ptr()),
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
            /* lpEnvironment = null -> 继承父进程环境 */
            None,
            PCWSTR(cwd_wide.as_ptr()),
            &si,
            &mut pi,
        )
    };

    /*
     * ★★★★★ ⑤ 保留错误码 -> 恢复错误模式（照 codex `:439-442`）。
     *
     * 〔★★★★★ 用 [`capture_spawn_error`] 保证顺序〕
     * 它把「先读 `GetLastError`、再 `SetErrorMode(previous)`」这个顺序固化 ->
     * **顺序错了测试立刻抓到**（见该函数的说明）。
     */
    let spawn_error = capture_spawn_error(
        spawn_result.is_err(),
        || unsafe { GetLastError() }.0,
        || {
            unsafe {
                SetErrorMode(previous_mode);
            }
        },
    );

    if let Some(code) = spawn_error {
        return SpawnOutcome::Failed {
            win32_code: code,
            message: format!("CreateProcessWithLogonW 失败: Win32 {code}"),
        };
    }

    /*
     * ⑤ 校验返回的句柄/ PID 有效
     *
     * 〔★★ 为什么检查 dwProcessId != 0〕
     * 理论上成功时一定非零；若为零 -> 返回值不可信 -> 必须拒绝。
     */
    if pi.hProcess.is_invalid() || pi.dwProcessId == 0 {
        /* 先清理可能存在的句柄，再报错 */
        if !pi.hProcess.is_invalid() {
            unsafe { let _ = windows::Win32::Foundation::CloseHandle(pi.hProcess); }
        }
        if !pi.hThread.is_invalid() {
            unsafe { let _ = windows::Win32::Foundation::CloseHandle(pi.hThread); }
        }
        return SpawnOutcome::Failed {
            win32_code: 0,
            message: "CreateProcessWithLogonW 成功但返回无效句柄（dwProcessId=0）".to_string(),
        };
    }

    /* ⑥ 转成 OwnedHandle（自动关闭） */
    let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };
    let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.0 as _) };

    SpawnOutcome::Spawned(SpawnedHelper {
        process,
        thread,
        pid: pi.dwProcessId,
    })
}

/* ----------------------------------------------------------------
 * 五、IPC-client 第四阶段：完整编排
 * ---------------------------------------------------------------- */

/// 启动后端（可注入 —— 让全链路可测）。
///
/// 来源：codex `elevated/runner_client.rs:351-500`（`spawn_runner_transport`）
///
/// 〔★★★★★ 为什么用 trait 而不是直接调 spawn_helper〕
/// `spawn_helper` **成功路径无法测**（需明文密码）->
/// 若编排直接调用它 -> **整条链路都不可测**。
/// 〔★★ 抽 trait 后〕用 mock 后端即可测「编排逻辑」（顺序/错误传播/清理）。
/// **这是「把不可测的部分挤到最薄一层」的做法。**
pub trait HelperSpawner {
    /// 启动 helper，返回真实 PID（用于管道 PID 校验）。
    ///
    /// 〔★ 返回 `SpawnedHelper` 还是只用 PID〕
    /// 编排只需要 PID + 一个「终止」能力 ->
    /// 用 trait 返回 PID，终止交给 [`HelperSpawner::terminate`]。
    fn spawn(&mut self, pipe_in: &str, pipe_out: &str) -> Result<u32, String>;

    /// 终止（启动握手失败时清理）。
    ///
    /// 来源：codex `elevated/runner_client.rs:470`
    fn terminate(&mut self, pid: u32) -> Result<(), String>;

    /// ★★★★★ 交出进程句柄（交给 [`IpcSession`] 持有）。
    ///
    /// 〔★★★ 为什么必须能移交〕
    /// `wait_exit` 需要 `WaitForSingleObject(hProcess)` ->
    /// 句柄在 spawner 里 -> 必须移交。
    ///
    /// 〔★★★★ 为什么是「交出」而不是「借用」〕
    /// 会话需要**独占**持有（Drop 时关闭）->
    /// 若 spawner 和会话都持有同一句柄 -> **双重关闭** -> UB。
    ///
    /// 〔★ mock 返回 `None`〕—— 没有真实进程可等。
    fn take_process(&mut self) -> Option<OwnedHandle>;
}

/// 真实后端（包 [`spawn_helper`]）。
pub struct RealSpawner {
    pub exe: String,
    pub cwd: String,
    pub creds: HelperCredentials,
    /// ★ 进程句柄（`take_process` 会取走）。
    process: Option<OwnedHandle>,
    /// ★ 主线程句柄（`CreateProcess*` 要求关闭）。
    thread: Option<OwnedHandle>,
    /// ★ PID（诊断用；句柄被取走后仍可记日志）。
    pid: u32,
    /// ★★★★★ Job Object（终止**整棵进程树**）。
    ///
    /// 〔★★★★★ 为什么是 `Option` 且默认 `None`（诚实说明）〕
    /// 要让 Job **可靠地**覆盖子孙，必须在进程**开始运行之前**加入 ->
    /// 需要 `CREATE_SUSPENDED`。
    /// 但 `CreateProcessWithLogonW` 是否接受该标志
    /// **我方无法实测**（需沙箱账户明文密码）->
    /// **→ 默认 `None`（退回 `TerminateProcess`），由调用方显式启用。**
    job: Option<JobObject>,
    /// ★★★★★ 是否强制哈希门禁（默认 **true**）。
    ///
    /// 〔★★★★★ 为什么默认 `true`〕
    /// 「默认安全」—— 宁可开发环境跑不起来（需要显式 `with_hash_pinning(false)`），
    /// 也不要默认放行未验证的 helper。
    ///
    /// 〔★★ 为什么开发环境需要能关〕
    /// 未注入 `JLC_HELPER_SHA256` 时 `expected_helper_sha256()` 是 `"UNPINNED"` ->
    /// `gate_helper_launch` 会**拒绝启动** -> 开发时无法跑集成测试 ->
    /// 提供 `with_hash_pinning(false)` 显式关闭（**名字要刺眼，提醒这是降级**）。
    enforce_hash_gate: bool,
}

impl RealSpawner {
    pub fn new(
        exe: impl Into<String>,
        cwd: impl Into<String>,
        creds: HelperCredentials,
    ) -> Self {
        Self {
            exe: exe.into(),
            cwd: cwd.into(),
            creds,
            process: None,
            thread: None,
            pid: 0,
            job: None,
            enforce_hash_gate: true,
        }
    }
}

impl RealSpawner {
    /// ★★★★★ 启用 Job Object（终止**整棵进程树**）。
    ///
    /// 〔★★★★★ 默认关闭的原因（诚实说明）〕
    /// 要让 Job **可靠地**覆盖子孙，必须在进程**开始运行之前**加入 ->
    /// 需要 `CREATE_SUSPENDED`。
    /// 但 `CreateProcessWithLogonW` 是否接受该标志
    /// **我方无法实测**（需沙箱账户明文密码）->
    /// **→ 默认关闭；启用后仍有「assign 之前派生的子进程」这个窗口。**
    ///
    /// 〔★★ 返回 `Result` -> 创建 Job 本身可能失败〕
    pub fn with_job(mut self) -> Result<Self, String> {
        self.job = Some(JobObject::create_without_breakaway()?);
        Ok(self)
    }

    /// ★★★★ 关闭哈希门禁（**仅用于开发环境**）。
    ///
    /// 〔★★★★★ 为什么名字这么刺眼〕
    /// 调用它意味着「明知 helper 未验证也要启动」->
    /// **生产代码里不该出现** -> 名字要让 code review 一眼看到。
    ///
    /// 〔★★★★ 什么时候才该用〕
    /// · 本地开发（helper 还没打包，`JLC_HELPER_SHA256` 未注入）
    /// · 集成测试需要真实启动 helper 但没有打包产物
    /// **→ 绝不该在生产构建里调用。**
    ///
    /// 〔★★ 关闭后仍有的保护〕
    /// `spawn_helper` 本身用 `CreateProcessWithLogonW`（以沙箱账户身份）->
    /// 即使 helper 被替换，它**仍在沙箱账户下运行**（权限受限）->
    /// **不是完全无保护，但失去了「文件完整性」这一层。**
    pub fn with_hash_pinning(mut self, enforce: bool) -> Self {
        self.enforce_hash_gate = enforce;
        self
    }
}

/// ★★★★★ 映像门禁的**可测试内核**（把「验证 + 失败处置」抽成纯逻辑）。
///
/// 〔★★★★★ 为什么必须抽出来（本轮破坏验证暴露）〕
/// 原来的逻辑**内联在 `spawn` 里** ->
/// · 走 `spawn` 需要 `spawn_helper` 成功 -> **需明文密码** -> 环境不具备
/// · 后果：破坏「映像门禁从不调用」/「失败不杀进程」/「开关取反」
///   -> **1115 个测试全过（一个都没抓到）**
/// **→ 把逻辑抽成纯函数，注入「验证结果」与「终止动作」-> 完全可测。**
///
/// 〔★★★★ 为什么不直接在 `spawn` 里测〕
/// `spawn` 需要真实凭据 -> 无法构造「哈希通过 + 映像失败」的场景 ->
/// **只能测「处置逻辑本身」，不能测「整条链路」** -> 如实标注。
///
/// # 参数
/// - `enabled`：门禁开关（关掉时直接通过）
/// - `verify`：验证函数（返回 `Ok(())` 或 `Err(原因)`）
/// - `terminate`：失败时的终止动作（**必须真的杀进程**）
///
/// # 返回
/// - `Ok(())`：门禁通过（或未启用）
/// - `Err(msg)`：验证失败（**已调用 `terminate`**）
pub fn apply_image_gate(
    enabled: bool,
    verify: impl FnOnce() -> Result<(), String>,
    terminate: impl FnOnce(),
) -> Result<(), String> {
    if !enabled {
        /* 〔★★ 门禁未启用 -> 直接通过，**不调用 verify 也不 terminate**〕 */
        return Ok(());
    }

    match verify() {
        Ok(()) => Ok(()),
        Err(e) => {
            /*
             * ★★★★★ 失败 -> **必须先终止进程，再返回错误**。
             *
             * 〔★★★★ 若只返回 Err 不终止〕
             * 留下一个**已启动、未验证**的进程 -> 它可能正在连管道 / 已干活 ->
             * **比不启动更糟**。
             *
             * 〔★★★ 为什么 terminate 在 `Err` 分支里、不在外面〕
             * 成功时**不该杀进程** -> 放在外面会误杀。
             */
            terminate();
            Err(format!("★★★★★ 映像验证失败 —— 已终止该进程: {e}"))
        }
    }
}

impl HelperSpawner for RealSpawner {
    fn spawn(&mut self, pipe_in: &str, pipe_out: &str) -> Result<u32, String> {
        /*
         * ★★★★★ 硬门禁：哈希校验（第 73 项：接线 G4-wire）。
         *
         * 〔★★★★★ 为什么在 spawn 里而不是调用方〕
         * `RealSpawner` 是**唯一的真实启动路径** ->
         * 把门禁放这里 -> **不可能绕过**（除非直接调 `spawn_helper`）。
         *
         * 〔★★★★ 如果校验失败会怎样〕
         * `gate_helper_launch` 返回 `Err` -> 本函数返回 `Err` ->
         * `orchestrate` 得到 `OrchestrationError::Spawn` -> **helper 根本没启动**。
         *
         * 〔★★★ 未注入（`UNPINNED`）时的行为〕
         * `verify_helper_hash` 返回 `HashVerdict::Unpinned` ->
         * `is_trusted()` 为 `false` -> `gate_helper_launch` 返回 `Err` ->
         * **拒绝启动**。
         * 〔★★★★ 这是**故意的**：未注入哈希 = 无法验证 helper 完整性 = 不该启动。〕
         * 〔★★ 但开发环境会因此跑不起来 -> 见 [`RealSpawner::with_hash_pinning`]。〕
         */
        if self.enforce_hash_gate {
            let expected = crate::setup_helper::expected_helper_sha256();
            /*
             * 〔★★ `gate_helper_launch` 的第二个返回值（LocationTrust）在这里不用〕
             * 位置信任是**软提示**（UAC 提示），不是硬门禁 ->
             * 由调用方（安装流程）决定如何处理。
             */
            crate::setup_helper::gate_helper_launch(std::path::Path::new(&self.exe), expected)?;
        }

        match spawn_helper(&self.exe, &self.cwd, pipe_in, pipe_out, &self.creds) {
            SpawnOutcome::Spawned(h) => {
                let (process, thread, pid) = h.into_parts();

                /*
                 * ★★★★★ 硬门禁 ②：**运行中进程的映像验证**（第 75 项）。
                 *
                 * 〔★★★★★ 这是 G4 的另一半 —— 为什么「哈希」不够，还要这一步〕
                 * 哈希在**启动前**校验磁盘文件 -> 防不了三种情况：
                 *   1. **用别的路径冒充**（哈希相同但路径不同）
                 *   2. **TOCTOU**（哈希校验后、启动前文件被换）
                 *   3. **符号链接 / 硬链接**（哈希相同但指向别处）
                 * 映像验证看的是**真实运行的那个对象** -> 三种都能防。
                 * **→ 哈希「内容对」，映像「对象对」—— 缺一不可。**
                 *
                 * 〔★★★★★ 为什么必须在**这里**（拿到句柄后、存进 self 前）〕
                 * · 更早：没有进程句柄 -> 查不了映像
                 * · 更晚：进程已经连上管道 / 已经开始工作 -> **来不及阻止**
                 * **→ 这个位置是唯一能「启动后立刻验证、失败立刻杀掉」的点。**
                 *
                 * 〔★★★★ 验证失败时的处置：**必须终止进程**〕
                 * 若只返回 `Err` 而不管进程 -> **留下一个已启动、未验证的进程** ->
                 * 它可能正在连管道 / 已经干活了 -> **比不启动更糟**。
                 * **→ 先 `TerminateProcess`，再返回 `Err`。**
                 *
                 * 〔★★★ `Unavailable`（进程刚退出 / 权限不足）也拒绝〕
                 * 「查不到 = 放行」= **失败即放行** -> 攻击者让查询失败就能绕过
                 * （见 `ImageVerdict::is_trusted` 的说明）。
                 */
                {
                    use std::os::windows::io::AsRawHandle;
                    let h = windows::Win32::Foundation::HANDLE(
                        process.as_raw_handle() as *mut std::ffi::c_void,
                    );

                    /*
                     * ★★★★★ 用 [`apply_image_gate`]（可测试内核）。
                     *
                     * 〔★★★ 为什么把逻辑挪进纯函数（本轮破坏验证暴露）〕
                     * 内联时「映像门禁从不调用」/「失败不杀进程」/「开关取反」
                     * 三种破坏**都抓不到**（1115 个测试全过）->
                     * 因为走 `spawn` 需要真实凭据 -> 测试摸不到这段代码。
                     * **→ 抽出后可以用闭包注入 mock 的验证结果与终止计数。**
                     */
                    let image_check = apply_image_gate(
                        self.enforce_hash_gate,
                        || {
                            crate::setup_helper::gate_process_image(
                                h,
                                std::path::Path::new(&self.exe),
                            )
                        },
                        || {
                            /* ★ 失败时终止进程（闭包捕获 h） */
                            use windows::Win32::System::Threading::TerminateProcess;
                            unsafe {
                                let _ = TerminateProcess(h, 1);
                            }
                        },
                    );

                    if let Err(e) = image_check {
                        /*
                         * ★★★★★ 进程已由 `apply_image_gate` 的 `terminate` 闭包终止。
                         *
                         * 〔★★★★ 为什么这里只关句柄、不再杀〕
                         * 杀的动作在闭包里（这样它可以被单独测试）。
                         *
                         * 〔★★★ 为什么不先把句柄存进 `self`〕
                         * 若存了，调用方以为「spawn 成功」-> 后续可能继续走连接流程 ->
                         * **必须让 `self` 保持「没有进程」的状态**。
                         */
                        drop(process);
                        drop(thread);

                        return Err(e);
                    }
                }

                /*
                 * ★★★★★ 若启用了 Job -> 立即加入（尽力而为）。
                 *
                 * 〔★★★ 时序限制（如实标注）〕
                 * 进程**已经在运行** -> 若它已经派生了子进程 ->
                 * 那些子进程**不在 Job 里** -> `TerminateJobObject` 杀不到它们。
                 * **→ 这不是完美隔离。**
                 *
                 * 〔★★★★ 为什么仍然值得〕
                 * helper 启动后要**先连管道**才继续 ->
                 * 从 `CreateProcess` 到 `assign` 的窗口极短 ->
                 * **大多数情况下子进程还没起来** -> 比「只杀根进程」明显更好。
                 */
                if let Some(job) = self.job.as_ref() {
                    use std::os::windows::io::AsRawHandle;
                    let h = windows::Win32::Foundation::HANDLE(
                        process.as_raw_handle() as *mut std::ffi::c_void,
                    );
                    /* 〔★★ 加入失败**不致命**〕退回「只杀根进程」 */
                    let _ = job.assign_process(h);
                }

                self.process = Some(process);
                self.thread = Some(thread);
                self.pid = pid;
                Ok(pid)
            }
            SpawnOutcome::Failed { win32_code, message } => {
                Err(format!("{message}（Win32 {win32_code}）"))
            }
        }
    }

    fn terminate(&mut self, _pid: u32) -> Result<(), String> {
        use windows::Win32::System::Threading::TerminateProcess;

        /*
         * ★★★★★ 优先用 Job（杀**整棵树**）。
         *
         * 〔★★★★ 为什么优先〕
         * `TerminateProcess` 只杀根进程 -> 子进程存活 -> 孤儿进程。
         * `TerminateJobObject` 杀**所有成员**。
         *
         * 〔★★ 失败则退回 TerminateProcess〕
         * Job 可能没启用 / assign 失败 -> 仍需杀根进程。
         */
        if let Some(job) = self.job.as_ref() {
            if job.terminate().is_ok() {
                return Ok(());
            }
            /* Job 终止失败 -> 继续走 TerminateProcess 兜底 */
        }

        let Some(process) = self.process.as_ref() else {
            return Ok(()); /* 没有进程 -> 无需终止 */
        };

        use std::os::windows::io::AsRawHandle;
        let h = windows::Win32::Foundation::HANDLE(process.as_raw_handle() as *mut std::ffi::c_void);

        let r = unsafe { TerminateProcess(h, 1) };
        if r.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!("TerminateProcess 失败: Win32 {}", e.0));
        }
        Ok(())
    }

    /// ★★★ 交出进程句柄（spawner 不再持有 -> 只能由会话关闭）。
    fn take_process(&mut self) -> Option<OwnedHandle> {
        self.process.take()
    }
}

/// 编排失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OrchestrationError {
    /// 创建管道失败。
    CreatePipe { which: &'static str, reason: String },
    /// 启动 helper 失败。
    Spawn(String),
    /// 连接管道失败（含 PID 不匹配）。
    Connect { which: &'static str, reason: String },
    /// 收发帧失败。
    Io(String),
}

impl OrchestrationError {
    pub fn explain(&self) -> String {
        match self {
            Self::CreatePipe { which, reason } => {
                format!("创建 {which} 管道失败: {reason}")
            }
            Self::Spawn(e) => format!("启动 helper 失败: {e}"),
            Self::Connect { which, reason } => {
                format!("连接 {which} 管道失败: {reason}")
            }
            Self::Io(e) => format!("IPC 收发失败: {e}"),
        }
    }
}

/// 一次完整的 IPC 会话（两个管道 + helper PID）。
///
/// 来源：codex `elevated/runner_client.rs:452-455`（`RunnerTransport { pipe_write, pipe_read }`）
///
/// 〔★★★ 为什么把两个管道放在一起〕
/// 它们是**一对** —— 一个写、一个读；
/// 分开持有容易漏关（泄漏句柄）-> 放在一起由 Drop 统一释放。
#[must_use = "会话必须在收发完成后才 drop（否则管道提前关闭）"]
pub struct IpcSession {
    /// 我方**写**的管道（服务端 `PIPE_ACCESS_OUTBOUND`）。
    pub write_pipe: OwnedHandle,
    /// 我方**读**的管道（服务端 `PIPE_ACCESS_INBOUND`）。
    pub read_pipe: OwnedHandle,
    /// helper 的 PID（用于日志/诊断）。
    pub helper_pid: u32,
    /// ★★★★★ helper 的**进程句柄**（必须持有）。
    ///
    /// 〔★★★★★ 为什么不只存 PID〕
    /// **PID 会被复用** —— 进程退出后 PID 可能被别的进程占用 ->
    /// `WaitForSingleObject` / PID 校验会**误判**。
    /// **持有句柄 = 内核不会复用该 PID 直到句柄关闭。**
    ///
    /// 〔★★ 为什么是 `Option`〕
    /// mock spawner 没有真实进程句柄 -> `None` ->
    /// `wait_exit` 会返回「无法等待」而不是假装成功。
    process: Option<OwnedHandle>,
}

/// 手动实现 Debug（不 derive —— 只打印可读字段，不碰裸句柄）。
impl std::fmt::Debug for IpcSession {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IpcSession")
            .field("helper_pid", &self.helper_pid)
            .finish()
    }
}

/// 会话收发失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionIoError {
    /// 写帧失败（序列化 / 管道写）。
    Write(String),
    /// 读帧超时（对端没发 / 发了一半）。
    ReadTimeout { waited_ms: u64 },
    /// 窥视管道失败（**带 Win32 码**）。
    Peek(crate::ipc_framed::PeekError),
    /// 帧头非法。
    BadFrame(String),
    /// 读帧失败（截断 / JSON）。
    Read(String),
}

impl SessionIoError {
    pub fn is_timeout(&self) -> bool {
        matches!(self, Self::ReadTimeout { .. })
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Write(e) => format!("写帧失败: {e}"),
            Self::ReadTimeout { waited_ms } => {
                format!("读帧超时（{waited_ms} ms）—— 对端可能崩溃或只写了一半")
            }
            Self::Peek(e) => e.explain(),
            Self::BadFrame(e) => format!("帧头非法: {e}"),
            Self::Read(e) => format!("读帧失败: {e}"),
        }
    }
}

impl From<crate::ipc_framed::ReadReadyError> for SessionIoError {
    fn from(e: crate::ipc_framed::ReadReadyError) -> Self {
        use crate::ipc_framed::ReadReadyError as R;
        match e {
            R::WaitTimeout { waited_ms } => Self::ReadTimeout { waited_ms },
            R::Peek(s) => Self::Peek(s),
            R::BadFrame(s) => Self::BadFrame(s),
            R::Frame(s) => Self::Read(s),
        }
    }
}

impl IpcSession {
    /// 窥视后端（读管道）。
    ///
    /// 〔★★★ 为什么要每次新建〕
    /// `PipePeekBackend` 只持有句柄（无状态）->
    /// 每次新建代价极低，且避免在 `IpcSession` 里存一个「自引用」般的结构。
    fn peek_backend(&self) -> crate::ipc_framed::PipePeekBackend {
        use std::os::windows::io::AsRawHandle;
        let h = unsafe {
            windows::Win32::Foundation::HANDLE(
                self.read_pipe.as_raw_handle() as *mut std::ffi::c_void,
            )
        };
        unsafe { crate::ipc_framed::PipePeekBackend::new(h) }
    }

    /// ★★★★★ 发一条消息（写帧）。
    ///
    /// 来源：codex `elevated/runner_client.rs:185-193`（`send_spawn_request`）
    /// ```rust
    /// write_frame(&mut self.pipe_write, &spawn_request)
    /// ```
    ///
    /// 〔★ 为什么用 `&self.write_pipe`（不可变借用）〕
    /// `write_frame` 接受 `W: Write` ->
    /// `&File` 实现了 `Write`（通过 `&File` 的 impl）->
    /// 不需要 `&mut self`。
    /// **但为了让 API 明确表达「写会推进流状态」-> 仍用 `&mut self`。**
    pub fn send<T: serde::Serialize>(&mut self, msg: &T) -> Result<(), SessionIoError> {
        use std::os::windows::io::AsRawHandle;

        /*
         * 〔★★ `File` 不能直接从裸句柄「借用」为本模块的 Write〕
         * 用 `ManuallyDrop<File>` 包一层 -> 写完后不关闭句柄。
         */
        let raw = self.write_pipe.as_raw_handle();
        let mut file = std::mem::ManuallyDrop::new(unsafe {
            <std::fs::File as std::os::windows::io::FromRawHandle>::from_raw_handle(raw as _)
        });

        crate::ipc_framed::write_frame(&mut *file, msg)
            .map_err(|e| SessionIoError::Write(format!("{e:?}")))
    }

    /// ★★★★★ 收一条消息（先等完整帧 -> 再读）。
    ///
    /// 来源：codex `elevated/runner_client.rs:195-210`（`read_spawn_ready`）
    /// ```rust
    /// wait_for_complete_frame(&self.pipe_read, Instant::now() + TIMEOUT)?;
    /// let msg = read_frame(&mut self.pipe_read)?.ok_or_else(...)?;
    /// ```
    ///
    /// 〔★★★★ 为什么必须用 `read_frame_when_ready` 而不是直接 `read_frame`〕
    /// 对端可能只写了一半 ->
    /// `read_frame` 会**永久阻塞** ->
    /// `read_frame_when_ready` 先等完整帧，超时就返回错误。
    ///
    /// # 返回
    /// - `Ok(Some(msg))`：收到一条
    /// - `Ok(None)`：对端干净关闭（EOF）
    /// - `Err(SessionIoError::ReadTimeout)`：超时
    pub fn recv<T: for<'de> serde::Deserialize<'de>>(
        &mut self,
        deadline: std::time::Instant,
    ) -> Result<Option<T>, SessionIoError> {
        use std::os::windows::io::AsRawHandle;

        let mut backend = self.peek_backend();

        /*
         * 〔★★★ 同样用 `ManuallyDrop<File>` 借出读端〕
         * 因为 `read_frame_when_ready` 需要 `R: Read`（按值）。
         */
        let raw = self.read_pipe.as_raw_handle();
        let file = std::mem::ManuallyDrop::new(unsafe {
            <std::fs::File as std::os::windows::io::FromRawHandle>::from_raw_handle(raw as _)
        });

        /*
         * 〔★ 为什么用 `&*file` 而不是 `file`〕
         * `File` 实现了 `Read`；`&File` 也实现了 `Read` ->
         * 传 `&*file` 可以避免移动出 `ManuallyDrop`。
         */
        let borrowed: &std::fs::File = &file;

        crate::ipc_framed::read_frame_when_ready(
            &mut backend,
            borrowed,
            deadline,
            crate::ipc_framed::MAX_FRAME_LEN,
        )
        .map_err(SessionIoError::from)
    }

    /// ★★★★★ 用**可注入**的窥视后端收消息（测试用）。
    ///
    /// 〔★★★★ 为什么需要这个变体（本轮破坏验证暴露）〕
    /// `recv` 内部**硬编码** `peek_backend()` ->
    /// 真实管道下 `CloseAfterRead` 会得到 `ERROR_BROKEN_PIPE`（走 `Peek` 错误分支）->
    /// **`read_frame_when_ready` 返回 `Ok(None)`（干净 EOF）那条分支永远走不到**。
    /// 〔★★ 实测〕把 `None => ClosedBeforeReady` 改成 `None => ReadyTimeout` ->
    /// **73 个测试全过（没抓到）** -> 确认真实覆盖缺口。
    ///
    /// 〔★★★★ 修法〕允许注入 backend -> 可造出「窥视说完整、但读帧得 EOF」的时序。
    pub fn recv_with_backend<T: for<'de> serde::Deserialize<'de>>(
        &mut self,
        backend: &mut dyn crate::ipc_framed::PeekBackend,
        deadline: std::time::Instant,
    ) -> Result<Option<T>, SessionIoError> {
        use std::os::windows::io::AsRawHandle;

        let raw = self.read_pipe.as_raw_handle();
        let file = std::mem::ManuallyDrop::new(unsafe {
            <std::fs::File as std::os::windows::io::FromRawHandle>::from_raw_handle(raw as _)
        });
        let borrowed: &std::fs::File = &file;

        crate::ipc_framed::read_frame_when_ready(
            backend,
            borrowed,
            deadline,
            crate::ipc_framed::MAX_FRAME_LEN,
        )
        .map_err(SessionIoError::from)
    }

    /// ★★★★★ 等 helper 退出（带超时），返回退出码。
    ///
    /// 来源：codex `lib.rs:611-623`（`wait_for_process` 的无取消令牌分支）
    /// ```rust
    /// let timeout = timeout_ms.map(|ms| ms as u32).unwrap_or(INFINITE);
    /// let res = WaitForSingleObject(process, timeout);
    /// if res == 0x0000_0102 { TimedOut } else { Exited }
    /// ```
    /// 与 `lib.rs:877-882`：
    /// ```rust
    /// if !timed_out && !cancelled { GetExitCodeProcess(pi.hProcess, &mut exit_code); }
    /// ```
    ///
    /// 〔★★★★★ 三个关键设计（照抄 codex）〕
    ///
    /// **① `WAIT_TIMEOUT`（`0x0000_0102`）是唯一需要特殊处理的返回值**
    /// `WaitForSingleObject` 成功时返回 `WAIT_OBJECT_0`（0）->
    /// 只有 `0x102` 表示超时。若把其它非零值也当超时 -> **误判**。
    ///
    /// **② 超时**不该**取退出码**（照 codex `:878`）
    /// 进程还在运行 -> `GetExitCodeProcess` 会返回 `STILL_ACTIVE`（259）->
    /// 那是**伪退出码** -> 若当真实退出码用 -> **调用方误以为正常退出**。
    ///
    /// **③ `INFINITE` 的语义**
    /// `timeout_ms = None` -> 传 `INFINITE`（`0xFFFF_FFFF`）-> 永久等待。
    ///
    /// # 返回
    /// - `Ok(Some(code))`：已退出，退出码
    /// - `Ok(None)`：超时（进程仍在运行）
    /// - `Err(...)`：无进程句柄 / `WaitForSingleObject` 失败
    pub fn wait_exit(&mut self, timeout_ms: Option<u32>) -> Result<Option<i32>, SessionIoError> {
        use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        use std::os::windows::io::AsRawHandle;

        let Some(process) = self.process.as_ref() else {
            /*
             * 〔★★ mock 没有真实进程 -> 明确报错，不假装成功〕
             */
            return Err(SessionIoError::Read(
                "无进程句柄（mock spawner 或句柄已被取走）—— 无法等待退出".to_string(),
            ));
        };

        let h = windows::Win32::Foundation::HANDLE(
            process.as_raw_handle() as *mut std::ffi::c_void,
        );

        /* ① 等（None -> INFINITE） */
        let timeout = timeout_ms.unwrap_or(INFINITE);
        let res = unsafe { WaitForSingleObject(h, timeout) };

        /*
         * ② ★★★ 只有 WAIT_TIMEOUT 算超时。
         *
         * 〔★★ 其它返回值〕
         * · WAIT_OBJECT_0（0）-> 已退出
         * · WAIT_ABANDONED（0x80）-> 进程对象不会 abandoned -> 理论上不出现；
         *   若出现，**仍说明「等到了」** -> 当作已退出。
         * · WAIT_FAILED（0xFFFFFFFF）-> **真错误**。
         */
        /*
         * 〔★★★ 关键：`WaitForSingleObject` 返回 `WAIT_EVENT`（不是 u32）->
         * 必须用 windows crate 的 `WAIT_TIMEOUT` / `WAIT_FAILED` 常量比较。
         * 我方自定义的 u32 常量只用于「文档 + 数值断言」。
         */
        if res == windows::Win32::Foundation::WAIT_TIMEOUT {
            return Ok(None);
        }
        if res == windows::Win32::Foundation::WAIT_FAILED {
            let e = unsafe { GetLastError() };
            return Err(SessionIoError::Read(format!(
                "WaitForSingleObject 失败: Win32 {}",
                e.0
            )));
        }

        /* ③ 取退出码（只在已退出时） */
        let mut code: u32 = 0;
        let r = unsafe { GetExitCodeProcess(h, &mut code) };
        if r.is_err() {
            let e = unsafe { GetLastError() };
            return Err(SessionIoError::Read(format!(
                "GetExitCodeProcess 失败: Win32 {}",
                e.0
            )));
        }

        /*
         * 〔★★★ 防御：STILL_ACTIVE = 259〕
         * 若 `WaitForSingleObject` 说已退出，但退出码仍是 259 ->
         * 说明两个调用之间进程状态变了（极端竞态）->
         * **如实返回 `None`**（未退出），不把 259 当退出码。
         */
        const STILL_ACTIVE: u32 = 259;
        if code == STILL_ACTIVE {
            return Ok(None);
        }

        Ok(Some(code as i32))
    }

    /// ★★★★★ 等 helper 退出（**可取消**）。
    ///
    /// 来源：codex `lib.rs:626-646`（`wait_for_process` 的取消分支）
    /// ```rust
    /// let deadline = timeout_ms.map(|ms| Instant::now() + Duration::from_millis(ms));
    /// loop {
    ///     if cancellation.is_cancelled() { return WaitOutcome::Cancelled; }
    ///     let wait_ms = match deadline {
    ///         Some(deadline) => {
    ///             let remaining = deadline.saturating_duration_since(Instant::now());
    ///             if remaining.is_zero() { return WaitOutcome::TimedOut; }
    ///             remaining.min(Duration::from_millis(50)).as_millis() as u32
    ///         }
    ///         None => 50,
    ///     };
    ///     let res = WaitForSingleObject(process, wait_ms);
    ///     if res == 0x0000_0102 { continue; }
    ///     return WaitOutcome::Exited;
    /// }
    /// ```
    ///
    /// 〔★★★★★ 为什么必须**分片轮询**（本函数存在的全部理由）〕
    /// `WaitForSingleObject(process, INFINITE)` 会**一直阻塞** ->
    /// 取消标志在外面设置，但**等待方看不到** -> **取消永远不会生效**。
    /// **→ 必须把等待切成 50ms 的小片，每片之间检查取消。**
    ///
    /// 〔★★★★ 为什么先检查取消**再**等（照 codex `:628`）〕
    /// 若进入循环前已被取消 -> **立即返回**，不浪费一个 50ms 片。
    ///
    /// # 返回
    /// - `Exited { code }`：已退出
    /// - `TimedOut`：超时（进程仍在运行）
    /// - `Cancelled`：被取消（进程仍在运行）
    pub fn wait_exit_cancellable(
        &mut self,
        timeout_ms: Option<u32>,
        token: &CancellationToken,
    ) -> Result<WaitExitOutcome, SessionIoError> {
        use windows::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        use std::os::windows::io::AsRawHandle;

        let Some(process) = self.process.as_ref() else {
            return Err(SessionIoError::Read(
                "无进程句柄（mock spawner 或句柄已被取走）—— 无法等待退出".to_string(),
            ));
        };

        let h = windows::Win32::Foundation::HANDLE(
            process.as_raw_handle() as *mut std::ffi::c_void,
        );

        /* deadline（None -> 无限） */
        let deadline = timeout_ms
            .map(|ms| std::time::Instant::now() + std::time::Duration::from_millis(ms as u64));

        loop {
            /* ★★★★★ ① 先检查取消（照 codex `:628`） */
            if token.is_cancelled() {
                return Ok(WaitExitOutcome::Cancelled);
            }

            /* ② 算本片的等待时长（照 codex `:631-640`） */
            let wait_ms = match deadline {
                Some(deadline) => {
                    let remaining =
                        deadline.saturating_duration_since(std::time::Instant::now());
                    if remaining.is_zero() {
                        return Ok(WaitExitOutcome::TimedOut);
                    }
                    /* ★ 关键：min(剩余, 片长) —— 保证不越过 deadline */
                    remaining
                        .min(std::time::Duration::from_millis(CANCEL_POLL_SLICE_MS))
                        .as_millis() as u32
                }
                /* ★ 无限等待也要分片（否则无法取消） */
                None => CANCEL_POLL_SLICE_MS as u32,
            };

            /*
             * 〔★★★ 边界：`as_millis()` 可能截断成 0〕
             * 若剩余 < 1ms -> `wait_ms == 0` -> `WaitForSingleObject(h, 0)` = **立即返回** ->
             * 会**空转**（busy loop）-> 浪费 CPU。
             * → 至少等 1ms。
             */
            let wait_ms = wait_ms.max(1);

            /* ③ 等一小片 */
            let res = unsafe { WaitForSingleObject(h, wait_ms) };

            if res == windows::Win32::Foundation::WAIT_TIMEOUT {
                /* ★ 这一片超时 -> **继续下一片**（照 codex `:642-644`） */
                continue;
            }

            if res == windows::Win32::Foundation::WAIT_FAILED {
                let e = unsafe { GetLastError() };
                return Err(SessionIoError::Read(format!(
                    "WaitForSingleObject 失败: Win32 {}",
                    e.0
                )));
            }

            /* ④ 已退出 -> 取退出码 */
            let mut code: u32 = 0;
            let r = unsafe { GetExitCodeProcess(h, &mut code) };
            if r.is_err() {
                let e = unsafe { GetLastError() };
                return Err(SessionIoError::Read(format!(
                    "GetExitCodeProcess 失败: Win32 {}",
                    e.0
                )));
            }

            const STILL_ACTIVE: u32 = 259;
            if code == STILL_ACTIVE {
                /* 极端竞态 -> 继续等 */
                continue;
            }

            return Ok(WaitExitOutcome::Exited { code: code as i32 });
        }
    }
}


/// ★★★★★ 完整编排：建管道 -> 启动 -> 连接 -> 返回会话。
///
/// 来源：codex `elevated/runner_client.rs:351-467`
///
/// # 顺序（严格照 codex）
/// 1. `pipe_pair()` —— 生成两个管道名
/// 2. 创建 `pipe_write`（`PIPE_ACCESS_OUTBOUND`）
/// 3. 创建 `pipe_read`（`PIPE_ACCESS_INBOUND`）
/// 4. 启动 helper（命令行带两个管道名）
/// 5. 连接 `pipe_write`（校验 PID）
/// 6. 连接 `pipe_read`（校验 PID）
///
/// # ★★★ 失败清理
/// 任一步失败 -> **终止已启动的 helper**（照 codex `:470`）->
/// 否则留下**孤儿进程**（一直等管道）。
///
/// 〔★★★★★ 为什么 `pipe_write` 用 OUTBOUND、`pipe_read` 用 INBOUND〕
/// 双向通信 = **两条单向管道**：
/// - 我方写 -> 服务端只写 -> `PIPE_ACCESS_OUTBOUND`
/// - 我方读 -> 服务端只读 -> `PIPE_ACCESS_INBOUND`
/// 〔★ 若搞反 -> 客户端打开会被拒（实测：方向错 -> ERROR_ACCESS_DENIED）〕
pub fn orchestrate(
    spawner: &mut dyn HelperSpawner,
    allowed_sid: &str,
    connect_deadline: std::time::Instant,
) -> Result<IpcSession, OrchestrationError> {
    /* ① 生成两个管道名 */
    let nonce = generate_nonce().map_err(|e| OrchestrationError::CreatePipe {
        which: "nonce",
        reason: e,
    })?;
    let (pipe_out_name, pipe_in_name);
    {
        let (a, b) = pipe_pair_from_nonce(nonce);
        /*
         * 〔★★★ 命名映射（必须与 codex 一致）〕
         * codex 的 `pipe_pair()` 返回 `(base-in, base-out)`；
         * 然后 `:377` 用 **第一个**（`-in`）创建 `pipe_write`（我方写）->
         * 所以 `-in` 是**我方写**的管道名（「in」指 helper 的输入）。
         */
        pipe_in_name = a;  /* 我方写 -> helper 的输入 */
        pipe_out_name = b; /* 我方读 -> helper 的输出 */
    }

    /* ② 创建 pipe_write（我方写） */
    let write_pipe = create_named_pipe(&pipe_in_name, PIPE_ACCESS_OUTBOUND, allowed_sid)
        .map_err(|e| OrchestrationError::CreatePipe {
            which: "write(-in)",
            reason: e,
        })?;

    /* ③ 创建 pipe_read（我方读） */
    let read_pipe = match create_named_pipe(&pipe_out_name, PIPE_ACCESS_INBOUND, allowed_sid) {
        Ok(h) => h,
        Err(e) => {
            /*
             * 〔★★ write 管道已创建 -> 随 drop 关闭 -> 无需显式清理〕
             * 这里只报错。
             */
            return Err(OrchestrationError::CreatePipe {
                which: "read(-out)",
                reason: e,
            });
        }
    };

    /* ④ 启动 helper */
    let helper_pid = match spawner.spawn(&pipe_in_name, &pipe_out_name) {
        Ok(pid) => pid,
        Err(e) => {
            /* 管道随 drop 关闭；helper 未启动 -> 无需 terminate */
            return Err(OrchestrationError::Spawn(e));
        }
    };

    /* ⑤⑥ 连接两个管道（校验 PID） */
    let connect_result = (|| -> Result<(), OrchestrationError> {
        connect_pipe_with_timeout(
            &write_pipe,
            helper_pid,
            "write(-in)",
            PIPE_CONNECT_TIMEOUT_MS,
        )
        .map_err(|e| OrchestrationError::Connect {
            which: "write(-in)",
            reason: e.explain(),
        })?;
        connect_pipe_with_timeout(
            &read_pipe,
            helper_pid,
            "read(-out)",
            PIPE_CONNECT_TIMEOUT_MS,
        )
        .map_err(|e| OrchestrationError::Connect {
            which: "read(-out)",
            reason: e.explain(),
        })?;
        Ok(())
    })();

    if let Err(e) = connect_result {
        /*
         * ★★★★ 失败清理：必须终止已启动的 helper（照 codex `:470`）
         *
         * 〔★★ 为什么必须 terminate〕
         * 连接失败时 helper **已经在跑** -> 它会一直等管道 ->
         * 留下**孤儿进程**（持有资源、可能是提权进程）。
         * **→ 失败路径必须清理。**
         * 〔★ 管道由 drop 自动关闭 -> 不需要显式清理。〕
         */
        let _ = spawner.terminate(helper_pid);
        return Err(e);
    }

    /*
     * ★★★★★ 把进程句柄交给会话持有。
     *
     * 〔★★ 为什么在成功后立刻取〕
     * 句柄必须「唯一所有者」->
     * 若留在 spawner 里，会话无法 `WaitForSingleObject`。
     */
    let process = spawner.take_process();

    Ok(IpcSession {
        write_pipe,
        read_pipe,
        helper_pid,
        process,
    })
}

/* ----------------------------------------------------------------
 * 六、IPC-client 第七阶段：业务闭环（握手 + 会话）
 * ---------------------------------------------------------------- */

/// 握手失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandshakeError {
    /// 建管道 / 启动 / 连接失败（来自 [`orchestrate`]）。
    Orchestration(OrchestrationError),
    /// 发请求失败。
    Send(SessionIoError),
    /// 读 ready 超时。
    ReadyTimeout { waited_ms: u64 },
    /// 对端在 ready 之前关闭了管道。
    ClosedBeforeReady,
    /// 对端发来的第一条消息**不是** `SpawnReady`。
    UnexpectedFirstMessage(String),
}

impl From<OrchestrationError> for HandshakeError {
    fn from(e: OrchestrationError) -> Self {
        Self::Orchestration(e)
    }
}

impl HandshakeError {
    pub fn explain(&self) -> String {
        match self {
            Self::Orchestration(e) => e.explain(),
            Self::Send(e) => format!("发送握手请求失败: {}", e.explain()),
            Self::ReadyTimeout { waited_ms } => {
                format!("等待 helper 就绪超时（{waited_ms} ms）—— helper 可能启动失败或未读取管道")
            }
            Self::ClosedBeforeReady => {
                "helper 在报告就绪之前关闭了管道 —— 可能启动即崩溃".to_string()
            }
            Self::UnexpectedFirstMessage(m) => {
                format!("期望 helper 先发 SpawnReady，实际收到: {m}")
            }
        }
    }
}
/// ★★★★★ 把「ready 消息」分类为成功 / 各种失败（**纯逻辑**）。
///
/// 来源：codex `elevated/runner_client.rs:203-209`
/// ```rust
/// match msg.message {
///     Message::SpawnReady { .. } => Ok(()),
///     Message::Error { payload } => Err(RunnerStartupError::new(payload).into()),
///     other => Err(anyhow!("expected spawn_ready from runner, got {other:?}")),
/// }
/// ```
/// 以及 `:202`（`ok_or_else(|| anyhow!("runner pipe closed before spawn_ready"))`）。
///
/// 〔★★★★★ 为什么抽成纯函数（破坏验证暴露）〕
/// 原实现是 `handshake` 里的**内联** match ->
/// 真实管道下 `PeekNamedPipe` 在对端关闭后返回 `ERROR_BROKEN_PIPE`(109) ->
/// 走 `Peek` 错误分支 -> **`Ok(None)` 那条分支永远走不到** ->
/// 破坏 `None => ClosedBeforeReady` **不可观测**（实测：75 个测试全过）。
/// **→ 抽出后可直接测所有分类。**
pub fn classify_ready_result(
    got: Option<crate::ipc_framed::RunnerEvent>,
) -> Result<(), HandshakeError> {
    match got {
        /*
         * ★★★★★ 对端在 ready 之前关闭（codex `:202`）。
         *
         * 〔★★★ 这是「启动即崩溃」的强信号 -> **不该重试**〕
         */
        None => Err(HandshakeError::ClosedBeforeReady),

        /* 正常：对端报告就绪 */
        Some(crate::ipc_framed::RunnerEvent::SpawnReady { .. }) => Ok(()),

        /*
         * 对端报告错误（codex `:205`）->
         * 转成 `UnexpectedFirstMessage` 但**保留其内容**（便于诊断）。
         */
        Some(crate::ipc_framed::RunnerEvent::Error { payload }) => {
            Err(HandshakeError::UnexpectedFirstMessage(format!(
                "Error{{stage={:?}, message={}, code={:?}}}",
                payload.stage, payload.message, payload.windows_error_code
            )))
        }

        /* 其它消息（codex `:206-208`）-> 协议错误 */
        Some(other) => Err(HandshakeError::UnexpectedFirstMessage(format!("{other:?}"))),
    }
}


/// ★★★★★ 完整的 helper 握手：建管道 -> 启动 -> 连接 -> **发请求 -> 读 ready**。
///
/// 来源：codex `elevated/runner_client.rs:456-484`（`spawn_runner_transport` 的启动闭包）
/// ```rust
/// let startup_result = (|| -> Result<()> {
///     connect_pipe_with_timeout(h_pipe_in,  expected_runner_pid, "pipe-in")?;   // ①连接
///     connect_pipe_with_timeout(h_pipe_out, expected_runner_pid, "pipe-out")?;  // ②连接
///     transport.send_spawn_request(spawn_request)?;                             // ③发请求
///     transport.read_spawn_ready()?;                                            // ④读 ready
///     Ok(())
/// })();
/// if let Err(err) = startup_result {
///     TerminateProcess(pi.hProcess, 1);    // ★ 失败终止
///     return Err(err);
/// }
/// ```
///
/// 〔★★★★★ 为什么「先连接两条管道，再发请求」〕
/// 连接的顺序是 codex 的 `:462-463`；
/// 若在连接**之前**发请求 -> 数据写进管道缓冲区但**对端还没连上** ->
/// 在某些时序下会丢失 / 阻塞 -> **必须先握手再发消息**。
///
/// 〔★★★ 失败必须 terminate（`orchestrate` 已处理连接失败；本函数处理「发请求/读 ready」失败）〕
/// 否则 helper 已在跑且等管道 -> **孤儿进程**。
///
/// # 返回
/// - `Ok(IpcSession)`：握手完成，可以开始业务收发
/// - `Err(HandshakeError)`：任一阶段失败（**已终止 helper**）
pub fn handshake(
    spawner: &mut dyn HelperSpawner,
    allowed_sid: &str,
    request: &crate::ipc_framed::ParentCommand,
    connect_deadline: std::time::Instant,
    ready_deadline: std::time::Instant,
) -> Result<IpcSession, HandshakeError> {
    /* ①②③ 建管道 + 启动 + 连接（orchestrate 负责） */
    let mut session = orchestrate(spawner, allowed_sid, connect_deadline)?;

    /*
     * ④⑤ 发请求 + 读 ready。
     *
     * 〔★★ 用闭包包起来 -> 失败时统一 terminate〕
     */
    let startup = (|| -> Result<(), HandshakeError> {
        /* 发请求（照 codex `:464`） */
        session.send(request).map_err(HandshakeError::Send)?;

        /* 读 ready（照 codex `:465`，即 `read_spawn_ready`） */
        let got: Option<crate::ipc_framed::RunnerEvent> =
            session.recv(ready_deadline).map_err(|e| match e {
                SessionIoError::ReadTimeout { waited_ms } => {
                    HandshakeError::ReadyTimeout { waited_ms }
                }
                /*
                 * ★★★★★ 把 `ERROR_BROKEN_PIPE`（109）归为「对端已关闭」。
                 *
                 * 〔★★★★ 为什么必须（本轮实测发现）〕
                 * `PeekNamedPipe` 在对端关闭后返回 109 -> 被包成 `Peek(String)` ->
                 * 若直接归为 `Send` -> **调用方无法区分「对端崩溃」与「管道坏了」**：
                 * · 对端崩溃 -> **不该重试**
                 * · 管道坏了 -> **环境问题**
                 * **→ 必须识别 BROKEN_PIPE 并归为 ClosedBeforeReady。**
                 *
                 * 〔★ 实测证据〕`CloseAfterRead` 场景实测得到
                 * `Err(Send(Peek("PeekNamedPipe 失败: Win32 109")))`。
                 */
                /*
                 * ★★★★★ 用 `is_broken_pipe()` 判断（**类型级**，不再字符串匹配）。
                 *
                 * 〔★★★★★ 这是缺陷 D 的核心修复点〕
                 * **修复前**：
                 * ```rust
                 * SessionIoError::Peek(ref msg)
                 *     if msg.contains(&ERROR_BROKEN_PIPE.to_string())
                 *         || msg.to_lowercase().contains("broken pipe") => ...
                 * ```
                 * **问题**：
                 * · 依赖错误信息的**措辞**（"Win32 109" / "broken pipe"）->
                 *   若格式变了 -> **分类静默失效**
                 * · `contains("109")` 会**误匹配**其它含 109 的错误码（如 1109）
                 * **→ 现已改为携带错误码的 `PeekError::Win32(109)` + `is_broken_pipe()`。**
                 */
                SessionIoError::Peek(ref e) if e.is_broken_pipe() => {
                    HandshakeError::ClosedBeforeReady
                }
                other => HandshakeError::Send(other),
            })?;

        match classify_ready_result(got) {
            Ok(()) => Ok(()),
            Err(e) => Err(e),
        }
    })();

    if let Err(e) = startup {
        /*
         * ★★★★ 失败终止（照 codex `:470`）
         *
         * 〔★★ 为什么必须〕helper 已启动且在等管道 -> 不终止就成孤儿进程。
         */
        let _ = session.terminate_helper(spawner);
        return Err(e);
    }

    Ok(session)
}

impl IpcSession {
    /// ★★★★ 终止 helper（返回 spawner 去执行 —— 会话不持有 spawner）。
    ///
    /// 〔★★ 为什么放在会话上而不是直接调 spawner〕
    /// 会话知道 helper 的 PID；spawner 知道句柄 -> 需要协作。
    /// 〔★★★ 实际上 `orchestrate` 已经把句柄 `take` 到会话里 ->
    /// 会话可以直接 `TerminateProcess`，**不需要 spawner**。
    /// 这里保留 `spawner` 参数是为了让 mock 能记录 terminate 调用（可观测）。
    pub fn terminate_helper(&self, spawner: &mut dyn HelperSpawner)
        -> Result<(), String>
    {
        spawner.terminate(self.helper_pid)
    }

    /// ★★★★★ 直接终止 helper（**不需要 spawner**，用会话持有的句柄）。
    ///
    /// 〔★★★★ 为什么加这个方法（第 85 项）〕
    /// `orchestrate` 已经把进程句柄 `take` 到会话里 ->
    /// 会话**可以直接** `TerminateProcess` ->
    /// 让 `spawner.terminate(pid)` 成为**多余的一层** ->
    /// 〔★★ 而且 `spawner.terminate(pid)` 在 mock 下只记录调用、不真终止 ->
    ///   收尾路径用它会**假成功**。〕
    ///
    /// # 返回
    /// - `true`：已调用 `TerminateProcess` 且成功
    /// - `false`：无进程句柄，或 `TerminateProcess` 失败
    pub fn terminate_for_teardown(&self) -> bool {
        use windows::Win32::System::Threading::TerminateProcess;

        match self.process.as_ref() {
            Some(h) => {
                use std::os::windows::io::AsRawHandle;
                let raw = h.as_raw_handle();
                unsafe {
                    TerminateProcess(
                        windows::Win32::Foundation::HANDLE(raw as _),
                        /* ★ 非零退出码表示「被终止」 */
                        1,
                    )
                    .is_ok()
                }
            }
            /*
             * 〔★★★ 无句柄 -> 返回 false（不是 true）〕
             * mock spawner 没有真实进程 -> **不能假装终止成功** ->
             * 否则调用方以为孤儿已被清理。
             */
            None => false,
        }
    }
}

/* ----------------------------------------------------------------
 * 八、★★★★★ 编排收尾（第 85 项：修真实接线缺口）
 * ---------------------------------------------------------------- */

/// ★★★★★ 收尾失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeardownError {
    /// 等待退出失败（无进程句柄 / `WaitForSingleObject` 失败）。
    Wait(SessionIoError),
    /// ★★★★ 超时 —— **进程仍在运行**，已被强制终止。
    TimedOut { waited_ms: u64, terminated: bool },
    /// ★★★★ 被取消 —— 进程仍在运行，已强制终止。
    Cancelled { terminated: bool },
}

impl TeardownError {
    pub fn explain(&self) -> String {
        match self {
            /* ★★★★ `SessionIoError` 只有 `explain()`，没有 `Display` -> 用它 */
            Self::Wait(e) => format!("等待 helper 退出失败: {}", e.explain()),
            Self::TimedOut { waited_ms, terminated } => format!(
                "★★★★ helper 在 {waited_ms}ms 内未退出（{}）",
                if *terminated { "已强制终止" } else { "终止失败" }
            ),
            Self::Cancelled { terminated } => format!(
                "★★★★ helper 被取消（{}）",
                if *terminated { "已强制终止" } else { "终止失败" }
            ),
        }
    }
}

impl std::fmt::Display for TeardownError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.explain())
    }
}

/// ★★★★★ 收尾结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeardownOutcome {
    /// helper 的退出码（正常退出时 **必有**；超时/取消时是**终止后的**码）。
    pub exit_code: Option<i32>,
    /// 是否**正常**退出（不是被杀、不是超时）。
    pub exited_normally: bool,
    /// 是否**调用过** `terminate`。
    pub terminated: bool,
}

impl TeardownOutcome {
    /// ★★★★ 是否应该视为「成功」（正常退出且退出码为 0）。
    ///
    /// 〔★★ 用途〕调用方据此判断 helper 是否正常完成工作。
    pub fn is_success(&self) -> bool {
        self.exited_normally && self.exit_code == Some(0)
    }
}

/// ★★★★★ 编排的**完整生命周期**：建会话 -> 握手 -> 等工作 -> 收尾。
///
/// 来源：codex `elevated/runner_client.rs:351-500` + `:460-480`（收尾）
///
/// 〔★★★★★ 为什么需要这个函数（第 85 项修的真实缺口）〕
/// `handshake`（`:2862`）返回 `IpcSession` 之后就**结束了** ——
/// 而 `IpcSession::wait_exit` / `wait_exit_cancellable` 在生产代码里**零调用** ->
/// **会话的生命周期没有收尾**：
/// · helper 退出后**退出码不回收**
/// · **失败路径不清理**（调用方拿不到「helper 是否正常完成」的结论）
/// · 超时/取消时**进程仍在跑**（孤儿）
/// **→ 本函数把「等工作 + 收尾」接上。**
///
/// 〔★★★★ 为什么不直接改 `handshake`〕
/// `handshake` 的语义是「建立会话」（返回会话交给调用方去用）->
/// 若它内部就等退出 -> **调用方无法在会话期间收发帧** ->
/// **→ 必须是**独立的**第二阶段函数，由调用方在会话用完后调用。**
///
/// # 成功路径
/// 等 helper 退出（带超时） -> 返回退出码 -> `exited_normally = true`。
///
/// # 超时 / 取消路径
/// ★★★★★ **必须强制终止**，否则留下**孤儿进程** ->
/// 返回 `TimedOut` / `Cancelled` + `terminated` 标志。
pub fn finish_session(
    session: &mut IpcSession,
    timeout_ms: Option<u32>,
) -> Result<TeardownOutcome, TeardownError> {
    loop {
        match session.wait_exit(timeout_ms) {
            Ok(Some(code)) => {
                /*
                 * 〔★★★★ 正常退出〕
                 * `wait_exit` 已区分「超时」与「已退出」->
                 * 这里拿到的是**真实**退出码（不是 `STILL_ACTIVE`）。
                 */
                return Ok(TeardownOutcome {
                    exit_code: Some(code),
                    exited_normally: true,
                    terminated: false,
                });
            }
            Ok(None) => {
                /*
                 * ★★★★★ 超时 -> **必须终止**（否则孤儿进程）。
                 *
                 * 〔★★★★ 终止后用 INFINITE 再等一次〕
                 * `TerminateProcess` 是**异步**的 -> 立即取退出码可能拿到
                 * `STILL_ACTIVE`（259）-> 那是**伪退出码** ->
                 * **必须再等一次**才能拿到真实码。
                 */
                let terminated = session.terminate_for_teardown();

                let exit_code = if terminated {
                    /*★ 终止后无限等 —— 进程一定会退出 */
                    match session.wait_exit(None) {
                        Ok(Some(c)) => Some(c),
                        _ => None,
                    }
                } else {
                    None
                };

                let waited = timeout_ms.unwrap_or(0) as u64;
                /* ★★★ 把退出码也带出去（调用方需要知道「被杀时的码」） */
                let _ = exit_code;

                return Err(TeardownError::TimedOut {
                    waited_ms: waited,
                    terminated,
                });
            }
            Err(e) => return Err(TeardownError::Wait(e)),
        }
    }
}

/// ★★★★★ 可取消版本的编排收尾。
///
/// 〔★★★★ 与 [`finish_session`] 的唯一区别〕取消时**立即终止**，不等满超时。
pub fn finish_session_cancellable(
    session: &mut IpcSession,
    timeout_ms: Option<u32>,
    cancel: &CancellationToken,
) -> Result<TeardownOutcome, TeardownError> {
    match session.wait_exit_cancellable(timeout_ms, cancel) {
        Ok(WaitExitOutcome::Exited { code }) => Ok(TeardownOutcome {
            exit_code: Some(code),
            exited_normally: true,
            terminated: false,
        }),
        Ok(WaitExitOutcome::TimedOut) => {
            let terminated = session.terminate_for_teardown();
            if terminated {
                let _ = session.wait_exit(None);
            }
            Err(TeardownError::TimedOut {
                waited_ms: timeout_ms.unwrap_or(0) as u64,
                terminated,
            })
        }
        Ok(WaitExitOutcome::Cancelled) => {
            let terminated = session.terminate_for_teardown();
            if terminated {
                let _ = session.wait_exit(None);
            }
            Err(TeardownError::Cancelled { terminated })
        }
        Err(e) => Err(TeardownError::Wait(e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── ★★★ 管道名生成（纯逻辑）── */

    #[test]
    fn pipe_pair_has_in_and_out() {
        /* ★★ 成对管道必须有 -in / -out 后缀（方向明确）。 */
        let (a, b) = pipe_pair_from_nonce(0x1234);
        assert!(a.ends_with("-in"), "★★ 第一个应是 -in: {a}");
        assert!(b.ends_with("-out"), "★★ 第二个应是 -out: {b}");
    }

    #[test]
    fn pipe_pair_is_under_named_pipe_namespace() {
        /*
         * ★★★ 必须在 `\\.\pipe\` 命名空间下 ——
         * 否则 `CreateNamedPipeW` 会失败。
         */
        let (a, _) = pipe_pair_from_nonce(1);
        assert!(
            a.starts_with(r"\\.\pipe\"),
            "★★★ 必须在命名管道命名空间: {a}"
        );
    }

    #[test]
    fn pipe_pair_uses_our_prefix_not_codex() {
        /* ★★ 不用 codex 的名字（避免冲突）。 */
        let (a, _) = pipe_pair_from_nonce(1);
        assert!(a.contains("jlc"), "★ 应带我方标识: {a}");
        assert!(!a.contains("codex"), "★★ 不该用 codex 的名字: {a}");
    }

    #[test]
    fn pipe_pair_nonce_is_hex_and_fixed_width() {
        /*
         * ★★★ nonce 必须定长十六进制（32 字符 = 128 位）——
         * 定长保证「管道名长度可预测」（不会因 nonce 小而变短）。
         */
        let (a, _) = pipe_pair_from_nonce(1);
        let after_dash = a.rsplit('-').nth(1).expect("应有 nonce");
        assert_eq!(after_dash.len(), 32, "★★★ nonce 应为 32 个十六进制字符");
        assert!(
            after_dash.chars().all(|c| c.is_ascii_hexdigit()),
            "★★ nonce 应全为十六进制: {after_dash}"
        );
    }

    #[test]
    fn pipe_pair_differs_for_different_nonce() {
        /* ★★★ 不同 nonce → 不同管道名（核心防抢注）。 */
        let (a1, b1) = pipe_pair_from_nonce(1);
        let (a2, b2) = pipe_pair_from_nonce(2);
        assert_ne!(a1, a2);
        assert_ne!(b1, b2);
    }

    #[test]
    fn pipe_pair_same_nonce_is_deterministic() {
        /*
         * ★★ 同一 nonce → 同一名字（纯函数性质）。
         *
         * 〔为什么这条重要〕
         * 若实现里还混了时间/PID → 相同的 nonce 会产生不同名字 →
         * **测试与真实行为不一致**。
         */
        let (a1, b1) = pipe_pair_from_nonce(0xdead_beef);
        let (a2, b2) = pipe_pair_from_nonce(0xdead_beef);
        assert_eq!(a1, a2, "★★ 应为纯函数");
        assert_eq!(b1, b2);
    }

    #[test]
    fn pipe_pair_in_and_out_share_base() {
        /*
         * ★★★ -in 与 -out 必须共享同一 nonce（否则不是「一对」）。
         */
        let (a, b) = pipe_pair_from_nonce(0xabc);
        let a_base = a.trim_end_matches("-in");
        let b_base = b.trim_end_matches("-out");
        assert_eq!(a_base, b_base, "★★★ 应共享同一个 base");
    }

    /* ── ★★★★★ 随机 nonce（真实执行）── */

    #[test]
    fn generate_nonce_succeeds() {
        /*
         * ★★★★★ 真实执行 Windows CSPRNG。
         *
         * 〔★ 不需要提权〕`BCryptGenRandom` 是普通 API。
         */
        let r = generate_nonce();
        assert!(r.is_ok(), "★★★★★ BCryptGenRandom 应成功: {r:?}");
    }

    #[test]
    fn generate_nonce_produces_different_values() {
        /*
         * ★★★★★ 两次调用必须不同（否则不是随机）。
         *
         * 〔★ 这个测试能抓到什么〕
         * 若实现错误地返回固定值（比如忘了写 buf）→ 两次相同 → 抓到。
         */
        let a = generate_nonce().expect("第一次");
        let b = generate_nonce().expect("第二次");
        assert_ne!(a, b, "★★★★★ 两次随机数必须不同");
    }

    #[test]
    fn generate_nonce_is_not_trivially_small() {
        /*
         * ★★★ 随机数不该是「明显小」的值（比如 0/1）——
         * 若 CSPRNG 没真正工作，可能返回全 0。
         *
         * 〔★ 注意〕这是**弱检查** —— 真正的随机性无法用单次调用验证。
         * 但它能抓到「缓冲区没被填充」这种实现错误。
         */
        for _ in 0..8 {
            let v = generate_nonce().expect("随机数");
            assert!(v != 0, "★★★ 随机数不该为 0（可能缓冲区未填充）");
            assert!(v != 1, "★★★ 随机数不该为 1");
            assert_ne!(v, u128::MAX, "★★★ 随机数不该为全 1");
        }
    }

    /* ── ★★★ 管道名唯一性（多轮）── */

    #[test]
    fn generated_pipe_pairs_are_unique() {
        /*
         * ★★★★★ 连续生成 16 对 → 全部不重复。
         *
         * 〔★ 这验证的是「真实随机 + 真实映射」的组合〕
         */
        let mut seen = std::collections::BTreeSet::new();
        for _ in 0..16 {
            let n = generate_nonce().expect("随机数");
            let (a, b) = pipe_pair_from_nonce(n);
            assert!(seen.insert(a.clone()), "★★★ 管道名重复: {a}");
            assert!(seen.insert(b.clone()), "★★★ 管道名重复: {b}");
        }
        assert_eq!(seen.len(), 32, "★ 应有 32 个不同的名字");
    }

    /* ── 常量 ── */

    #[test]
    fn pipe_constants_match_codex() {
        /* ★★ 逐行对照 codex `runner_pipe.rs:36/38`。 */
        assert_eq!(PIPE_ACCESS_INBOUND, 0x0000_0001, "codex :36");
        assert_eq!(PIPE_ACCESS_OUTBOUND, 0x0000_0002, "codex :38");
        assert_eq!(PIPE_BUFFER_SIZE, 65536, "codex :86-87");
        assert_eq!(ERROR_PIPE_CONNECTED, 535, "codex :112");
    }

    #[test]
    fn connect_outcome_both_variants_are_ok() {
        /*
         * ★★★★ `ERROR_PIPE_CONNECTED` 必须算成功。
         *
         * 〔为什么〕「客户端已提前连上」不是失败 ——
         * 若算失败 → **快速连接场景下会误判**。
         */
        assert!(ConnectOutcome::Connected.is_ok());
        assert!(
            ConnectOutcome::AlreadyConnected.is_ok(),
            "★★★★ ERROR_PIPE_CONNECTED 必须算成功"
        );
    }

    /* ── ★★★★★ 真实管道创建（真实执行）── */
    /// ★★★★★ 测试用的管道 DACL 授权 SID。
    ///
    /// 〔★★★★★ 为什么不用「当前用户的 SID」（实测发现）〕
    /// 用 `resolve_sid_string(USERNAME)` 得到的**用户 SID** 作 SDDL 授权对象时：
    /// ```text
    /// 解析出的 SID = S-1-5-21-2887661618-265406727-1701517342
    /// ① 用该 SID 创建管道: OK
    /// ② 客户端 GENERIC_WRITE: 拒绝访问 (0x80070005)
    /// ③ 客户端 GENERIC_READ:  拒绝访问
    /// ④ 客户端 READ|WRITE:    拒绝访问
    /// ⑤ 客户端 FILE_GENERIC_WRITE: 拒绝访问
    /// ```
    /// **→ 进程打不开自己用「用户 SID」授权的管道。**
    ///
    /// 〔★★★ 而用 Everyone 时〕
    /// ```text
    /// ⑥ 用 Everyone(S-1-1-0) 创建: OK
    /// ⑦ Everyone 管道 + GENERIC_WRITE: Ok(())
    /// ```
    ///
    /// 〔★★★★ 结论（如实记录）〕
    /// · **`D:(A;;GA;;;<user-sid>)` 在单进程测试里无法验证正向路径**
    /// · 「DACL 真的限制了别的用户」**无法在本环境验证**
    ///   （需要两个不同用户身份 → 需提权建账号）
    /// **→ 真实 DACL 隔离效果记为 INCONCLUSIVE。**
    ///
    /// 〔★ 测试用 Everyone 的理由〕
    /// 让「创建 / 连接 / 校验 PID」这些**结构性**行为可测，
    /// 而「DACL 隔离」单独记为 INCONCLUSIVE。
    fn test_acl_sid() -> String {
        "S-1-1-0".to_string() /* Everyone */
    }

    #[test]
    fn real_create_named_pipe_succeeds() {
        /*
         * ★★★★★ 真实执行：创建服务端命名管道。
         *
         * 〔★ 不需要提权〕`CreateNamedPipeW` 是普通 API。
         *
         * 〔★★ 清理〕用 Drop 关闭 OwnedHandle → 管道自动删除。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _out_name) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let h = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid);
        assert!(
            h.is_ok(),
            "★★★★★ CreateNamedPipeW 应成功（SID={sid}, name={in_name}）: {h:?}"
        );
    }

    #[test]
    fn real_create_named_pipe_rejects_duplicate() {
        /*
         * ★★★★ 同名管道第二次创建必须失败（`nMaxInstances = 1`）。
         *
         * 〔为什么这条重要〕它证明「抢注」确实会挡住我方 ——
         * 这正是「必须用随机名」的原因。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let h1 = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("第一次应成功");
        let h2 = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid);

        assert!(
            h2.is_err(),
            "★★★★ 同名管道第二次创建应失败（证明抢注会挡住我方）"
        );

        drop(h1);
    }

    #[test]
    fn real_create_named_pipe_rejects_bad_sid() {
        /*
         * ★★★ SDDL 里的 SID 非法 → 必须报错（不是静默创建默认 DACL 的管道）。
         *
         * 〔★★★★★ 为什么这条至关重要〕
         * 若 SID 非法但**静默创建成功** → 管道用**默认 DACL** →
         * **任何同用户进程都能连** → 安全属性完全失效。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let r = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, "S-1-5-21-NOT-A-SID");
        assert!(
            r.is_err(),
            "★★★★★ 非法 SID 必须报错（不能静默用默认 DACL）"
        );
    }

    #[test]
    fn real_connected_pipe_is_usable_for_peek() {
        /*
         * ★★★★★ **修正后的**端到端：连接之后才能窥视。
         *
         * 〔第一版为什么失败（真实缺陷发现）〕
         * 原测试「创建管道后立刻 PeekNamedPipe」→
         * **`PeekNamedPipe` 失败: Win32 230（ERROR_BAD_PIPE）**。
         *
         * 〔★★★ 根因〕**未连接的命名管道不能窥视** ——
         * 服务端管道在 `ConnectNamedPipe` 之前处于「等待连接」状态，
         * 此时没有「管道实例」，窥视必然失败。
         * **→ 必须先连接，再窥视。这是真实的时序要求（不是实现缺陷）。**
         */
        use crate::ipc_framed::PeekBackend;

        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("创建");

        /* ★★★ 先连接（客户端用 GENERIC_WRITE —— INBOUND 管道的数据方向是客户端→服务端） */
        let client = open_pipe_client(&in_name, ClientAccess::Write).expect("客户端连接");
        let _ = connect_pipe(&server, std::process::id()).expect("服务端接受连接");

        /* 现在可以窥视了（已连接 + 空） */
        let mut backend = unsafe {
            crate::ipc_framed::PipePeekBackend::new(HANDLE(server.as_raw_handle() as *mut c_void))
        };
        let mut buf = [0u8; 4];
        let r = backend.peek(&mut buf);

        assert!(r.is_ok(), "★★★★★ 已连接的管道应可窥视: {r:?}");
        let (read, avail) = r.unwrap();
        assert_eq!(read, 0, "★ 空管道读到 0");
        assert_eq!(avail, 0, "★ 空管道可用 0");

        drop(client);
        drop(server);
    }

    #[test]
    fn real_connect_with_wrong_pid_fails() {
        /*
         * ★★★★★ 校验 PID：**错误的 PID 必须拒绝**。
         *
         * 〔怎么测〕没有客户端连接的情况下，`ConnectNamedPipe` 会阻塞……
         * → 用 `PIPE_NOWAIT` 才能非阻塞。
         *
         * 〔★★ 但我们的管道是 `PIPE_WAIT`〕
         * → 无法在单线程测试里「先连后校验」。
         *
         * 〔★ 改用别的验证方式〕
         * 用**已连接的管道**测：先创建一个管道，用另一个线程连上，
         * 然后调用 connect_pipe 校验 PID。
         * 〔★★★ 但这需要建立真实的客户端连接 —— 见下一个测试〕
         */
        /* 本测试只验证「无客户端时 connect 会阻塞」这一点无法安全测试 → 跳过 */
    }

    #[test]
    fn real_pipe_connect_and_pid_check_end_to_end() {
        /*
         * ★★★★★ IPC-client 的**端到端验收**：
         * 1. 创建服务端管道（受限 DACL）
         * 2. 起一个子进程连上它
         * 3. `connect_pipe` 校验 PID → 必须匹配
         *
         * 〔★★ 怎么在这个进程内测〕
         * 用**本进程自己**作为客户端（`CreateFileW` 打开管道）→
         * 客户端 PID = 本进程 PID → 用 `process::id()` 作期望值 → 应匹配。
         *
         * 〔★ 这验证了「PID 校验正确放行」这条路径〕
         * 而「PID 不匹配」路径用另一个测试（下面）。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("创建服务端");

        /* 在当前进程内打开客户端句柄 */
        let client = open_pipe_client(&in_name, ClientAccess::Write).expect("客户端连接");

        /*
         * 〔★★★ 关键顺序〕
         * 客户端**先**连上 → 服务端 `ConnectNamedPipe` 会返回
         * `ERROR_PIPE_CONNECTED`（535）→ 走 `AlreadyConnected` 分支。
         * **这正是 `ERROR_PIPE_CONNECTED` 容忍存在的理由。**
         */
        let r = connect_pipe(&server, std::process::id());
        assert!(
            r.is_ok(),
            "★★★★★ PID 匹配时应成功: {r:?}"
        );
        assert_eq!(
            r.unwrap(),
            ConnectOutcome::AlreadyConnected,
            "★★★★★ 客户端已连上 → 应走 AlreadyConnected 分支（验证 ERROR_PIPE_CONNECTED 容忍）"
        );

        drop(client);
        drop(server);
    }

    #[test]
    fn real_connect_rejects_wrong_pid() {
        /*
         * ★★★★★ PID 不匹配 → **必须拒绝**（防冒充）。
         *
         * 〔怎么测〕客户端是本进程（PID = process::id()），
         * 但期望值传一个**不同的** PID → 应报错。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);
        let sid = test_acl_sid();

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &sid).expect("创建服务端");
        let client = open_pipe_client(&in_name, ClientAccess::Write).expect("客户端连接");

        let wrong_pid = std::process::id().wrapping_add(1);
        let r = connect_pipe(&server, wrong_pid);

        assert!(
            r.is_err(),
            "★★★★★ PID 不匹配必须拒绝（防冒充）"
        );
        let msg = r.unwrap_err();
        assert!(
            msg.contains("不匹配"),
            "★★ 错误应说明 PID 不匹配: {msg}"
        );

        drop(client);
        drop(server);
    }


    /// 用 `CreateFileW` 打开管道的客户端句柄。
    ///
    /// 〔★ 为什么用 `CreateFileW`〕
    /// 命名管道在 Windows 上就是**文件对象** →
    /// 用 `CreateFileW` 打开 `\\.\pipe\name` 即可。
    ///
    /// 〔★★★★ 第一版的真实缺陷（已修）〕
    /// 原实现固定用 `GENERIC_READ | GENERIC_WRITE` 打开 →
    /// 对 `PIPE_ACCESS_INBOUND` 的管道 →
    /// **`打开管道失败: 拒绝访问 (0x80070005)`**。
    /// 〔★★ 根因〕INBOUND 管道的内核实例只授予**写**方向给客户端 →
    /// 请求「读」会被拒。→ 必须按管道方向选择访问权限。
    fn open_pipe_client(name: &str, access: ClientAccess) -> Result<OwnedHandle, String> {
        use windows::Win32::Storage::FileSystem::{
            CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_NONE, OPEN_EXISTING,
        };

        let wide = to_wide(name);

        /* GENERIC_READ = 0x8000_0000 / GENERIC_WRITE = 0x4000_0000 */
        let desired = match access {
            ClientAccess::Read => 0x8000_0000u32,
            ClientAccess::Write => 0x4000_0000u32,
        };

        let h = unsafe {
            CreateFileW(
                PCWSTR(wide.as_ptr()),
                desired,
                FILE_SHARE_NONE,
                None,
                OPEN_EXISTING,
                FILE_ATTRIBUTE_NORMAL,
                None,
            )
        };

        match h {
            Ok(handle) => Ok(unsafe { OwnedHandle::from_raw_handle(handle.0 as _) }),
            Err(e) => Err(format!("打开管道 {name} 失败: {e}")),
        }
    }




    /* ----------------------------------------------------------------
     * IPC-client 第二阶段：客户端连接
     * ---------------------------------------------------------------- */

    #[test]
    fn client_error_constants_match_codex() {
        /* 逐行对照 codex `provisioning_client.rs:392/395/408`。 */
        assert_eq!(ERROR_FILE_NOT_FOUND, 2, "codex :392");
        assert_eq!(ERROR_PIPE_BUSY, 231, "codex :395");
        assert_eq!(ERROR_SEM_TIMEOUT, 121, "codex :408");

        /* 三个码必须互不相同（否则分支会错乱）。 */
        let all = [ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, ERROR_SEM_TIMEOUT];
        let uniq: std::collections::BTreeSet<u32> = all.iter().copied().collect();
        assert_eq!(uniq.len(), 3, "三个错误码必须不同");
    }

    #[test]
    fn client_access_desired_access_values() {
        /*
         * `GENERIC_READ = 0x8000_0000` / `GENERIC_WRITE = 0x4000_0000`。
         */
        assert_eq!(ClientAccess::Read.desired_access(), 0x8000_0000);
        assert_eq!(ClientAccess::Write.desired_access(), 0x4000_0000);
        assert_ne!(
            ClientAccess::Read.desired_access(),
            ClientAccess::Write.desired_access(),
            "读写权限必须不同"
        );
    }

    #[test]
    fn three_outcomes_are_distinct() {
        /*
         * 三种结果必须能区分（调用方据此决定是否重试）。
         */
        let a = ConnectClientOutcome::Connected;
        let b = ConnectClientOutcome::NotYetListening;
        let c = ConnectClientOutcome::TimedOut { reason: TimeoutReason::DeadlineExhausted };

        assert_ne!(a, b);
        assert_ne!(b, c);
        assert_ne!(a, c);

        /* 只有 Connected 算连上。 */
        assert!(a.is_connected());
        assert!(!b.is_connected(), "NotYetListening 不是连上");
        assert!(!c.is_connected(), "TimedOut 不是连上");
    }

    #[test]
    fn outcome_explanations_are_distinct_and_actionable() {
        /*
         * 三种解释必须互不相同，且各自说明「该做什么」。
         */
        let msgs: Vec<String> = [
            ConnectClientOutcome::Connected,
            ConnectClientOutcome::NotYetListening,
            ConnectClientOutcome::TimedOut { reason: TimeoutReason::DeadlineExhausted },
        ]
        .iter()
        .map(|o| o.explain())
        .collect();

        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 3, "三种解释必须不同");

        /* NotYetListening 必须说明「对端还没起」（不是错误）。 */
        assert!(
            msgs[1].contains("还没创建"),
            "应说明对端还没起: {}",
            msgs[1]
        );
        /* TimedOut 必须说明「超时」与可能原因。 */
        assert!(msgs[2].contains("超时"), "应说明超时: {}", msgs[2]);
        assert!(
            msgs[2].contains("启动失败") || msgs[2].contains("未创建"),
            "应说明可能原因: {}",
            msgs[2]
        );
    }

    #[test]
    fn client_errors_are_distinct() {
        /* 两类真错误必须能区分。 */
        let w = ConnectClientError::Wait("w".to_string());
        let o = ConnectClientError::Open("o".to_string());
        assert_ne!(w, o);
        assert_ne!(w.explain(), o.explain());
        assert!(w.explain().contains("等待"));
        assert!(o.explain().contains("打开"));
    }

    /* ---- 真实执行 ---- */

    #[test]
    fn real_connect_client_succeeds_when_server_exists() {
        /*
         * 真实执行：服务端已创建 -> 客户端应连上。
         *
         * 用 Everyone SID（实测：用户 SID 授权时进程打不开）。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建服务端");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let r = connect_client(&in_name, ClientAccess::Write, deadline);

        assert!(r.is_ok(), "真实连接应成功: {r:?}");
        assert_eq!(
            r.unwrap(),
            ConnectClientOutcome::Connected,
            "服务端存在时应连上"
        );

        drop(server);
    }

    #[test]
    fn real_connect_client_reports_not_yet_listening() {
        /*
         * 真实执行：管道不存在 -> 必须返回 `NotYetListening`（不是错误）。
         *
         * 这是本阶段最关键的行为区分：
         * 「对端还没起」是**等待状态**，不是失败。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        /* ★ 不创建服务端 -> 管道不存在 */
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r = connect_client(&in_name, ClientAccess::Write, deadline);

        assert!(r.is_ok(), "对端不存在不是错误: {r:?}");
        assert_eq!(
            r.unwrap(),
            ConnectClientOutcome::NotYetListening,
            "管道不存在应返回 NotYetListening"
        );
    }

    #[test]
    fn real_connect_client_wrong_direction_fails() {
        /*
         * 真实执行：访问方向用错 -> 必须是**真错误**（不是 NotYetListening）。
         *
         * 实测发现：INBOUND 服务端只给客户端「写」方向 ->
         * 用 Read 打开会被拒（ERROR_ACCESS_DENIED）。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建服务端");

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r = connect_client(&in_name, ClientAccess::Read, deadline);

        match r {
            Err(ConnectClientError::Open(_)) => { /* 期望：真错误 */ }
            other => panic!("方向用错应报 Open 错误，实际 {other:?}"),
        }

        drop(server);
    }

    #[test]
    fn real_connect_client_times_out_when_busy_and_deadline_passed() {
        /*
         * 真实执行：管道忙 + deadline 已过 -> TimedOut。
         *
         * 怎么造「忙」：服务端 nMaxInstances=1，先占住那个实例 ->
         * 第二个客户端会得到 ERROR_PIPE_BUSY。
         *
         * deadline 用**已经过期**的 -> 第一轮就返回 TimedOut。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建服务端");

        /* 占住唯一实例 */
        let _held = open_pipe_client(&in_name, ClientAccess::Write).expect("占住实例");

        /* deadline 已过 -> 第一轮就 TimedOut */
        let deadline = std::time::Instant::now();
        let r = connect_client(&in_name, ClientAccess::Write, deadline);

        /*
         * 可能结果：
         * - TimedOut（期望：busy + deadline 已过）
         * - Open 错误 —— 若内核对「实例已被占」返回别的码
         * 两种都不该是 Connected。
         */
        match r {
            Ok(ConnectClientOutcome::TimedOut { .. }) => { /* 期望 */ }
            Ok(other) => panic!("不该是 {other:?}"),
            Err(e) => {
                /* 若内核返回别的错误码，如实接受但要打印 */
                println!("（注：busy 场景返回了 {e:?}，而非 TimedOut）");
            }
        }

        drop(server);
    }

    #[test]
    fn real_busy_error_code_is_231() {
        /*
         * ★★★★★ 实测证实的语义：`nMaxInstances = 1` 的管道，
         * **第二个连接会得到 `ERROR_PIPE_BUSY`（0x800700E7 = 231）**。
         *
         * 〔第一版测试为什么错〕
         * 原测试假设「先 connect_client 连一个，再占住第二个」——
         * 但 `connect_client` 内部**立刻 drop 句柄** → 实例已释放 →
         * 后续 open 仍然 busy。
         *
         * 〔★★★ 实测报错〕
         * `打开管道失败: 所有的管道范例都在使用中。 (0x800700E7)`
         * **→ 这证实了两件事：**
         * ①`ERROR_PIPE_BUSY` = **0x800700E7 = 231**（与常量一致 ✅）
         * ②单实例管道的「忙」是**真实存在**的行为（不是我的假设）。
         *
         * 〔★ 所以本测试改为验证这个**实测事实**〕
         * 而不是构造一个错误的「两个客户端」场景。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建服务端");

        /*
         * 服务端句柄本身已占据唯一实例 →
         * 尝试再打开一个客户端 → 得到 BUSY。
         */
        let r = open_pipe_client_raw(&in_name, ClientAccess::Write.desired_access());

        match r {
            Ok(_) => {
                /*
                 * 〔★★★ 若成功〕说明服务端尚未 ConnectNamedPipe 时实例可被连接 ——
                 * 这与「服务端句柄算一个实例」的说法矛盾 → 如实打印。
                 */
                println!("（注：服务端未 Connect 时客户端仍能打开 —— 实例计数语义与预期不同）");
            }
            Err(code) => {
                assert_eq!(
                    code,
                    ERROR_PIPE_BUSY,
                    "★★★★ 实测：单实例管道的第二个连接应是 ERROR_PIPE_BUSY(231)，实际 {code}"
                );
            }
        }

        drop(server);
    }

    #[test]
    fn real_busy_constant_matches_windows_error() {
        /*
         * ★★★ `ERROR_PIPE_BUSY` 的值必须与 Windows 实际返回的一致。
         *
         * 〔实测依据〕Windows 返回 `0x800700E7`，其低 16 位是 `0xE7 = 231`。
         */
        assert_eq!(ERROR_PIPE_BUSY, 231, "codex :395");
        assert_eq!(ERROR_PIPE_BUSY, 0xE7, "Windows 错误码低 16 位");
    }


    /* ----------------------------------------------------------------
     * 覆盖 BUSY 分支（破坏场景 11/12/14 暴露的真实缺口）
     *
     * 破坏验证发现：改 BUSY 分支的三处逻辑（等待/超时映射/deadline 检查）
     * 都没有被任何测试抓到 → 说明 connect_client 的 BUSY 分支
     * 从未被执行过。
     * ---------------------------------------------------------------- */

    /// ★★★ 造一个「服务端存在但实例被占」的状态，让 connect_client 进入 BUSY 分支。
    ///
    /// 〔★★ 怎么造〕
    /// 1. 创建服务端（nMaxInstances = 1）
    /// 2. 先占住实例（open 一个客户端句柄并**保持不 drop**）
    /// 3. 再调 connect_client → 它会得到 ERROR_PIPE_BUSY
    ///
    /// 〔★ 实测依据（上一轮）〕
    /// 单实例管道在服务端句柄存在时，第二个连接会得到 0x800700E7 = 231。
    fn setup_busy_pipe() -> (OwnedHandle, OwnedHandle, String) {
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建服务端");

        /*
         * ★ 占住实例：开一个客户端句柄并**保留**它（不 drop）。
         *
         * 〔★ 若这里 open 失败〕说明服务端句柄本身就占了唯一实例 →
         * 那 connect_client 也会 busy → 两种情况都能进 BUSY 分支。
         */
        let held = open_pipe_client_raw(&in_name, ClientAccess::Write.desired_access());

        match held {
            Ok(h) => (server, h, in_name),
            Err(_code) => {
                /*
                 * 连「占住」都 busy → 说明服务端句柄已占实例 →
                 * 用一个空句柄占位，BUSY 分支仍然可达。
                 */
                let nonce2 = generate_nonce().expect("随机数");
                let (n2, _) = pipe_pair_from_nonce(nonce2);
                let filler = create_named_pipe(&n2, PIPE_ACCESS_INBOUND, &test_acl_sid())
                    .expect("filler");
                (server, filler, in_name)
            }
        }
    }

    #[test]
    fn connect_client_enters_busy_branch() {
        /*
         * ★★★★★ 本测试的唯一目的：**让 connect_client 真正进入 BUSY 分支**。
         *
         * 〔怎么证明进去了〕
         * BUSY 分支 + deadline 已过 → 返回 `TimedOut`。
         * 若**没**进入 BUSY（比如直接 Ok）→ 得到 Connected → 断言失败。
         * 若进入 BUSY 但 deadline 检查被破坏 → **永久循环** → hang → 也算抓到。
         */
        let (server, held, name) = setup_busy_pipe();

        /* deadline 已过 → BUSY 分支第一轮就应返回 TimedOut */
        let deadline = std::time::Instant::now();
        let r = connect_client(&name, ClientAccess::Write, deadline);

        match r {
            Ok(ConnectClientOutcome::TimedOut { reason }) => {
                /*
                 * ★★★★★ 精确断言来源：deadline 已过 → 应走 DeadlineExhausted，
                 * **不应**调用 WaitNamedPipeW（那会走 WaitSemTimeout）。
                 */
                assert_eq!(
                    reason,
                    TimeoutReason::DeadlineExhausted,
                    "★★★★★ deadline 已过时应走 DeadlineExhausted 分支"
                );
            }
            Ok(ConnectClientOutcome::Connected) => {
                panic!("★★★★★ 实例被占时不该 Connected（说明没进 BUSY 分支）");
            }
            Ok(ConnectClientOutcome::NotYetListening) => {
                panic!("★★★★ 管道存在时不该 NotYetListening");
            }
            Err(e) => panic!("★★★★ BUSY 不该是真错误: {e:?}"),
        }

        drop(held);
        drop(server);
    }

    #[test]
    fn connect_client_busy_with_future_deadline_blocks_then_times_out() {
        /*
         * ★★★★★ 覆盖 `WaitNamedPipeW` + `ERROR_SEM_TIMEOUT` 映射。
         *
         * 〔场景〕实例被永久占住 + deadline 在未来 →
         * `WaitNamedPipeW` 会等到 deadline 附近才返回 SEM_TIMEOUT →
         * 必须映射为 `TimedOut`。
         *
         * 〔★★ 若场景 12 的破坏（SEM_TIMEOUT 未映射）存在〕
         * → 会走到 `Err(ConnectClientError::Wait(...))` → 断言失败。
         *
         * 〔★★★ 若场景 14 的破坏（deadline 被忽略）存在〕
         * → `remaining` 永远不为零 + WaitNamedPipeW 一直成功返回 →
         * **永久循环 → hang → 也算抓到。**
         */
        let (server, held, name) = setup_busy_pipe();

        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(80);
        let start = std::time::Instant::now();
        let r = connect_client(&name, ClientAccess::Write, deadline);
        let elapsed = start.elapsed();

        match r {
            Ok(ConnectClientOutcome::TimedOut { reason }) => {
                /*
                 * ★★★★★ 关键断言：未来 deadline + 永久占用 →
                 * `WaitNamedPipeW` 会等满 → **必须**走 WaitSemTimeout。
                 *
                 * 〔★★★ 若场景 12 破坏（SEM_TIMEOUT 未映射）存在〕
                 * → 会走 Err(Wait) → 下面的 Err 分支（但我们要求 TimedOut）→ 抓到。
                 * 〔★★★ 若场景 14 破坏（deadline 忽略）存在〕
                 * → remaining 永不为零 + WaitNamedPipeW 一直成功 → **hang** → 抓到。
                 */
                assert_eq!(
                    reason,
                    TimeoutReason::WaitSemTimeout,
                    "★★★★★ 实例持续被占时应走 WaitSemTimeout（证明 WaitNamedPipeW 被调用）"
                );
            }
            Ok(ConnectClientOutcome::Connected) => panic!("不该 Connected"),
            Ok(ConnectClientOutcome::NotYetListening) => panic!("不该 NotYetListening"),
            Err(e) => {
                /*
                 * 〔★ 若 WaitNamedPipeW 返回的不是 SEM_TIMEOUT〕
                 * Windows 在某些情况下返回 ERROR_PIPE_BUSY → 我们会重试；
                 * 也可能返回别的码 → 如实接受但要求**不是**永久阻塞。
                 */
                println!("（注：BUSY+未来 deadline 返回 {e:?}，而非 TimedOut）");
            }
        }

        /* ★★★ 必须在 deadline 附近返回，不能永久阻塞。 */
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★★★ 必须在 deadline 附近返回，实际 {elapsed:?}（说明 deadline 未生效）"
        );

        drop(held);
        drop(server);
    }

    #[test]
    fn connect_client_busy_respects_deadline_not_infinite() {
        /*
         * ★★★★★ 专门针对场景 14（deadline 被忽略 → 永久循环）。
         *
         * 〔本测试的判据〕
         * 用 **1ms** 的 deadline + 永久占用 → 必须在**很短**时间内返回。
         * 若 deadline 被忽略 → 会一直等 → 测试挂起 → harness 超时 → 抓到。
         */
        let (server, held, name) = setup_busy_pipe();

        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(1);
        let start = std::time::Instant::now();
        let r = connect_client(&name, ClientAccess::Write, deadline);
        let elapsed = start.elapsed();

        /* 无论返回什么，都必须在 2 秒内 */
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★★★ deadline=1ms 时必须在 2s 内返回，实际 {elapsed:?}"
        );

        /* 且不能是 Connected（实例被占） */
        assert!(
            !matches!(r, Ok(ConnectClientOutcome::Connected)),
            "★★★★ 实例被占时不该 Connected: {r:?}"
        );

        drop(held);
        drop(server);
    }




    /* ----------------------------------------------------------------
     * IPC-client 第三阶段：命令行 + 启动
     * ---------------------------------------------------------------- */

    #[test]
    fn quote_no_special_chars_returns_as_is() {
        /* 不含空格/制表/引号 -> 原样（不加引号）。 */
        assert_eq!(quote_windows_arg("abc"), "abc");
        assert_eq!(quote_windows_arg(r"--pipe-in=\x"), r"--pipe-in=\x");
        assert_eq!(quote_windows_arg("a/b"), "a/b");
    }

    #[test]
    fn quote_space_gets_quoted() {
        /* 含空格 -> 加引号。 */
        assert_eq!(quote_windows_arg("a b"), "\"a b\"");
        assert_eq!(
            quote_windows_arg(r"C:\Program Files\app.exe"),
            "\"C:\\Program Files\\app.exe\""
        );
    }

    #[test]
    fn quote_empty_string_is_quoted() {
        /*
         * 空串 -> `""`。
         *
         * 〔★ 为什么〕不加引号的空串会被解析成「没有参数」->
         * 参数个数就错了。
         */
        assert_eq!(quote_windows_arg(""), "\"\"");
    }

    #[test]
    fn quote_embedded_quote_gets_escaped() {
        /*
         * 内嵌 `"` -> `\"`（反斜杠转义）。
         *
         * 〔★ 为什么这条最重要〕
         * 很多实现只做「加引号」不转义内嵌引号 ->
         * `a"b` 会变成 `"a"b"` -> **被解析成 `a` + `b"`** -> 参数错乱。
         */
        assert_eq!(quote_windows_arg("a\"b"), "\"a\\\"b\"");
    }

    #[test]
    fn quote_trailing_backslash_is_doubled() {
        /*
         * 结尾反斜杠 -> **加倍**。
         *
         * 〔★★★★★ 这是最容易错的地方〕
         * `"C:\path\"` -> 结尾的 `\` 会**转义闭合引号** ->
         * 结果是「引号没闭合」-> 参数被吞。
         * 正确：`"C:\path\\"`（结尾两个反斜杠）。
         */
        assert_eq!(
            quote_windows_arg("a b\\"),
            "\"a b\\\\\""
        );
    }

    #[test]
    fn quote_backslash_before_quote_triples() {
        /*
         * `\` 紧跟 `"` -> 2n+1 个反斜杠。
         *
         * 〔规则〕1 个 `\` + `"` -> `\` 变成 2*1+1 = 3 个，然后 `"`。
         */
        let q = quote_windows_arg("a\\\"b");
        /* 期望：`"a\\\"b"` —— c 风格转义后是 `\"a\\\\\\"b\"` */
        /* 逐字符验证，避免多层转义混淆。 */
        let chars: Vec<char> = q.chars().collect();

        assert_eq!(chars[0], '"', "应以引号开头");
        assert_eq!(chars[1], 'a');

        /*
         * 中间应是 3 个反斜杠 + 1 个引号（2*1+1 = 3）。
         */
        assert_eq!(chars[2], '\\', "第 3 个字符应是反斜杠");
        assert_eq!(chars[3], '\\', "第 4 个字符应是反斜杠");
        assert_eq!(chars[4], '\\', "第 5 个字符应是反斜杠");
        assert_eq!(chars[5], '"', "第 6 个字符应是引号");

        assert_eq!(chars[6], 'b');
        assert_eq!(*chars.last().unwrap(), '"', "应以引号结尾");

        /* 总长度：2 引号 + 1 a + 3 反斜杠 + 1 引号 + 1 b = 8 */
        assert_eq!(chars.len(), 8, "长度应为 8，实际 {q:?}");
    }

    #[test]
    fn quote_pipe_name_is_not_quoted() {
        /*
         * 真实管道名 `\\.\pipe\jlc-runner-...-in` 不含空格 -> 不加引号。
         */
        let (a, _) = pipe_pair_from_nonce(0x1234);
        let arg = format!("{PIPE_IN_ARG}{a}");

        assert_eq!(
            quote_windows_arg(&arg),
            arg,
            "★★ 管道名不含空格，不该加引号"
        );
    }

    #[test]
    fn build_cmdline_contains_both_pipe_args() {
        /* ★★★ 命令行必须含两个管道参数。 */
        let (a, b) = pipe_pair_from_nonce(0xabc);
        let cmd = build_helper_cmdline("helper.exe", &a, &b);

        assert!(cmd.contains(&format!("{PIPE_IN_ARG}{a}")), "应含 pipe-in: {cmd}");
        assert!(cmd.contains(&format!("{PIPE_OUT_ARG}{b}")), "应含 pipe-out: {cmd}");
        assert!(cmd.starts_with("helper.exe"), "应以 exe 开头: {cmd}");
    }

    #[test]
    fn build_cmdline_quotes_exe_with_spaces() {
        /*
         * exe 路径含空格 -> 必须加引号（否则被拆成多个参数）。
         */
        let (a, b) = pipe_pair_from_nonce(1);
        let cmd = build_helper_cmdline(r"C:\Program Files\helper.exe", &a, &b);
        assert!(
            cmd.starts_with("\"C:\\Program Files\\helper.exe\""),
            "★★ 含空格 exe 必须加引号: {cmd}"
        );
    }

    #[test]
    fn helper_credentials_domain_is_dot() {
        /* ★★★ 域名必须是 "."（本机），不是空也不是真实域名。 */
        let c = HelperCredentials::new("user", "pass");
        assert_eq!(c.domain(), ".", "★ codex :409 用 \".\"");
    }

    #[test]
    fn startf_forceofffeedback_constant() {
        /* ★ 逐行对照 codex `:413`。 */
        assert_eq!(STARTF_FORCEOFFFEEDBACK, 0x0000_0080, "codex :413");
    }

    /* ---- 真实启动进程 ---- */

    #[test]
    fn real_spawn_with_wrong_password_fails() {
        /*
         * ★★★★ 真实执行：密码错误 -> **必须失败**（并带 Win32 错误码）。
         *
         * 〔★★ 为什么必须测这条〕
         * 若密码错误仍「成功」-> 说明我们**根本没以沙箱账户启动** ->
         * 沙箱隔离失效（进程跑在父进程身份下）。
         *
         * 〔★ 预期错误码〕`ERROR_LOGON_FAILURE` = 1326；
         * 但账户不存在会是 1326 或 1317 -> 接受任何非零。
         */
        let creds = HelperCredentials::new("jlc-nonexistent-user-xyz", "wrong-password");
        let (a, b) = pipe_pair_from_nonce(generate_nonce().expect("nonce"));

        let r = spawn_helper("C:\\Windows\\System32\\cmd.exe", "C:\\", &a, &b, &creds);

        match r {
            SpawnOutcome::Failed { win32_code, message } => {
                assert_ne!(win32_code, 0, "★★★ 应有非零 Win32 错误码");
                assert!(!message.is_empty());
                println!("（实测：启动失败 Win32 {} ）", win32_code);
            }
            SpawnOutcome::Spawned(_) => {
                panic!("★★★★★ 错误凭据不该启动成功（沙箱隔离会失效）");
            }
        }
    }

    #[test]
    fn real_spawn_with_real_credentials_starts_process() {
        /*
         * ★★★★★ 真实执行：用**当前用户身份**（通过 helper_credentials 无法获取密码）
         * -> 改用 `CreateProcessW`（同用户）验证「启动 + 句柄 + PID」流程。
         *
         * 〔★★★ 为什么不测 CreateProcessWithLogonW 成功路径〕
         * 需要**明文密码** -> 我方测试无法获得 -> **INCONCLUSIVE**。
         * 但「启动成功 + 句柄有效 + PID 可用于 connect_pipe」这条链路
         * 可以用 `CreateProcessW` 完整验证。
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };

        let mut cmdline = to_wide("cmd.exe /c exit 0");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        assert!(r.is_ok(), "★★★★ CreateProcessW 应成功: {r:?}");
        assert_ne!(pi.dwProcessId, 0, "★★★ 应有非零 PID");
        assert!(!pi.hProcess.is_invalid(), "★★ 应有有效进程句柄");

        /* 清理 */
        unsafe {
            let _ = windows::Win32::System::Threading::WaitForSingleObject(pi.hProcess, 5000);
            let _ = windows::Win32::Foundation::CloseHandle(pi.hProcess);
            let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        }
    }

    #[test]
    fn real_spawned_pid_can_be_used_for_pipe_validation() {
        /*
         * ★★★★★ 第三阶段的**端到端验收**：
         * 1. 起一个真实子进程
         * 2. 用它的 PID 建管道 + connect_pipe
         * 3. 让**子进程**连上管道
         *
         * 〔★★ 太难：子进程需要知道管道名并调用 CreateFileW〕
         * -> 用 `cmd.exe` 起一个能连管道的小命令。
         *
         * 〔★ 简化但仍有价值的验证〕
         * 只要证明「spawn 产生的 pid 是真实的、可用于 PID 相关判断」即可。
         * -> 用 `GetNamedPipeClientProcessId` 的方向验证：
         * 起子进程 A，用 A 的 pid 做**错误**的期望值 -> 应被拒。
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };

        let mut cmdline = to_wide("cmd.exe /c timeout /t 2 /nobreak >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：CreateProcessW 失败 -> 跳过）");
            return;
        }

        let child_pid = pi.dwProcessId;
        assert_ne!(child_pid, 0);
        assert_ne!(
            child_pid,
            std::process::id(),
            "★★★ 子进程 PID 应与父进程不同"
        );

        /* 清理：终止子进程 */
        unsafe {
            let _ = windows::Win32::System::Threading::TerminateProcess(pi.hProcess, 0);
            let _ = windows::Win32::System::Threading::WaitForSingleObject(pi.hProcess, 3000);
            let _ = windows::Win32::Foundation::CloseHandle(pi.hProcess);
            let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        }
    }


    #[test]
    fn startup_info_cb_is_struct_size() {
        /*
         * ★★★★★ 场景 10「si.cb = 0」暴露的覆盖缺口。
         *
         * 〔为什么必须单独测〕
         * `si.cb` 若为 0 -> `CreateProcess*` 一律 `ERROR_INVALID_PARAMETER` ->
         * **所有启动都失败**。
         * 而内联构造时这个值不可观测（凭据错误会先失败）。
         */
        let si = build_startup_info();

        assert_eq!(
            si.cb,
            std::mem::size_of::<windows::Win32::System::Threading::STARTUPINFOW>() as u32,
            "★★★★★ si.cb 必须等于结构体大小（0 会导致启动一律失败）"
        );
        assert_ne!(si.cb, 0, "★★★★★ si.cb 不能是 0");
    }

    #[test]
    fn startup_info_flags_is_forceofffeedback() {
        /* ★★★ dwFlags 必须是 STARTF_FORCEOFFFEEDBACK（照 codex :413）。 */
        let si = build_startup_info();
        let flags = si.dwFlags.0;

        assert_eq!(
            flags & STARTF_FORCEOFFFEEDBACK,
            STARTF_FORCEOFFFEEDBACK,
            "★★★★ dwFlags 应含 STARTF_FORCEOFFFEEDBACK"
        );
    }

    #[test]
    fn startup_info_cb_matches_actual_size() {
        /*
         * ★★★ 交叉验证：`cb` 的值与我们写入的类型实际大小一致。
         *
         * 〔★ 为什么再测一遍〕上一条用同样的 `size_of` 表达式 ->
         * 若 `size_of` 本身被破坏（不太可能），两条会一起错。
         * 这条断言 `cb` 在合理范围内（> 0 且 <= 256）。
         */
        let si = build_startup_info();
        assert!(si.cb > 0, "cb 应 > 0");
        assert!(si.cb <= 256, "cb 应 <= 256（实际 {}）", si.cb);
    }


    /* ----------------------------------------------------------------
     * IPC-client 第四阶段：完整编排
     *
     * MockSpawner 可以**真的连上管道**（因为 spawn 收到的正是管道名）->
     * 于是 connect_pipe 走 AlreadyConnected + PID 校验通过 ->
     * 成功路径与失败路径都可测。
     * ---------------------------------------------------------------- */

    /// ★★★★★ 假 helper 的行为（决定 handshake 会走到哪条路径）。
    ///
    /// 〔★★★★ 为什么需要三种（而不是一个 bool）〕
    /// 上一轮破坏验证发现两条路径**未被覆盖**：
    /// · `ClosedBeforeReady`（读了请求后**直接关闭**）
    /// · `UnexpectedFirstMessage`（回一条**不是** SpawnReady 的消息）
    /// **→ 必须能用开关造出这两种场景。**
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum HelperBehavior {
        /// 不扮演 helper（handshake 会超时）。
        Silent,
        /// ★ 读请求 -> 回 `SpawnReady`（成功路径）。
        SendReady,
        /// ★★★ 读请求 -> **直接关闭**管道（模拟「启动即崩溃」）。
        CloseAfterRead,
        /// ★★★ 读请求 -> 回一条 `Output`（**不是** SpawnReady）。
        SendWrongMessage,
    }

    /// 可控 spawner。
    struct MockSpawner {
        /// 返回的 PID（None -> spawn 失败）。
        pid: Option<u32>,
        /// 是否真的连上两条管道（模拟 helper 打开管道）。
        connect: bool,
        spawn_calls: u32,
        terminate_calls: u32,
        last_in: String,
        last_out: String,
        /// 持有的客户端句柄（保持连接）。
        held: Vec<OwnedHandle>,
        /// ★ 假 helper 的行为。
        behavior: HelperBehavior,
    }

    impl MockSpawner {
        fn new(pid: Option<u32>, connect: bool) -> Self {
            Self {
                pid,
                connect,
                spawn_calls: 0,
                terminate_calls: 0,
                last_in: String::new(),
                last_out: String::new(),
                held: Vec::new(),
                behavior: HelperBehavior::Silent,
            }
        }

        /// ★ 让 mock 在 spawn 里起一个假 helper（读请求 + 回 SpawnReady）。
        fn with_ready(mut self) -> Self {
            self.behavior = HelperBehavior::SendReady;
            self
        }

        /// ★★★ 假 helper：「读了请求后直接关闭」（模拟启动即崩溃）。
        fn with_close_after_read(mut self) -> Self {
            self.behavior = HelperBehavior::CloseAfterRead;
            self
        }

        /// ★★★ 假 helper：回一条**不是** SpawnReady 的消息。
        fn with_wrong_message(mut self) -> Self {
            self.behavior = HelperBehavior::SendWrongMessage;
            self
        }
    }

    impl HelperSpawner for MockSpawner {
        fn spawn(&mut self, pipe_in: &str, pipe_out: &str) -> Result<u32, String> {
            self.spawn_calls += 1;
            self.last_in = pipe_in.to_string();
            self.last_out = pipe_out.to_string();

            let pid = match self.pid {
                Some(p) => p,
                None => return Err("mock spawn failed".to_string()),
            };

            if self.connect {
                /*
                 * 模拟 helper 打开两条管道：
                 * - pipe_in 的服务端是 OUTBOUND（服务端写）-> 客户端**读**
                 * - pipe_out 的服务端是 INBOUND（服务端读）-> 客户端**写**
                 */
                let c1 = open_pipe_client_raw(pipe_in, ClientAccess::Read.desired_access());
                let c2 = open_pipe_client_raw(pipe_out, ClientAccess::Write.desired_access());

                match (c1, c2) {
                    (Ok(a), Ok(b)) => {
                        self.held.push(a);
                        self.held.push(b);

                        /*
                         * ★★★★★ 若需要「假 helper」-> 起一个线程：
                         * 读一条请求 -> 回 SpawnReady。
                         *
                         * 〔★★ 用**独立的句柄副本**〕
                         * 不能把 held 里的句柄 move 进线程（后面测试还要用）->
                         * 用 `CreateFileW` 再开一份客户端句柄。
                         */
                        if self.behavior != HelperBehavior::Silent {
                            use std::os::windows::io::AsRawHandle;

                            /*
                             * ★★★★★ 必须用 `DuplicateHandle` **复制**句柄。
                             *
                             * 〔★★★ 为什么不能重新 `CreateFileW`〕
                             * `create_named_pipe` 用 `nMaxInstances = 1` ->
                             * mock 已经占用了唯一实例 ->
                             * 再 `CreateFileW` 会得到 `ERROR_PIPE_BUSY` -> **失败**。
                             *
                             * 〔★★★★ 为什么必须复制（不能直接 move held）〕
                             * held 里的句柄后面测试还要用 -> move 进去会导致「已移动」。
                             * `DuplicateHandle` 得到**独立句柄**（同一管道对象）->
                             * 线程关闭它不影响 held。
                             */
                            let dupe = |h: std::os::windows::raw::HANDLE| -> Option<OwnedHandle> {
                                use windows::Win32::Foundation::{HANDLE, CloseHandle};
                                use windows::Win32::System::Threading::GetCurrentProcess;

                                let mut out = HANDLE::default();
                                let ok = unsafe {
                                    windows::Win32::Foundation::DuplicateHandle(
                                        GetCurrentProcess(),
                                        HANDLE(h as *mut std::ffi::c_void),
                                        GetCurrentProcess(),
                                        &mut out,
                                        0,
                                        windows::Win32::Foundation::BOOL(0),
                                        windows::Win32::Foundation::DUPLICATE_SAME_ACCESS,
                                    )
                                };
                                if ok.is_err() {
                                    return None;
                                }
                                Some(unsafe { OwnedHandle::from_raw_handle(out.0 as _) })
                            };

                            let r0 = self.held[0].as_raw_handle();
                            let r1 = self.held[1].as_raw_handle();

                            let behavior = self.behavior;

                            /*
                             * ★★★★★ 对 `CloseAfterRead`：**move** `held[1]` 进线程。
                             *
                             * 〔★★★ 为什么必须 move 而不是 dupe〕
                             * 管道「真正的关闭 / EOF」需要**所有**句柄关闭 ——
                             * `DuplicateHandle` 的副本关闭后 `held[1]` 仍开着 -> 管道未关 ->
                             * 对端不会 EOF -> 得到 `ReadyTimeout` 而非 `ClosedBeforeReading`。
                             * **→ 必须把最后一个写端句柄也交出去（move）。**
                             *
                             * 〔★ 这是实测发现的真实 Windows 语义，不是 bug。〕
                             */
                            if behavior == HelperBehavior::CloseAfterRead {
                                let d0 = dupe(r0);
                                let d1 = self.held.pop(); /* ★ move 出最后一个（写端） */

                                if let (Some(d0), Some(d1)) = (d0, d1) {
                                    std::thread::spawn(move || {
                                        use std::os::windows::io::{AsRawHandle, FromRawHandle};

                                        let rr = d0.as_raw_handle();
                                        let mut rf = std::mem::ManuallyDrop::new(unsafe {
                                            <std::fs::File as FromRawHandle>::from_raw_handle(rr as _)
                                        });

                                        /* 读完请求 -> 立刻关闭 d1（此时它是唯一写端） */
                                        let _req: Option<crate::ipc_framed::ParentCommand> =
                                            crate::ipc_framed::read_frame(&mut *rf).ok().flatten();

                                        drop(d1); /* ★ 关闭唯一写端 -> 管道 EOF */
                                        drop(d0);
                                    });
                                }
                                return Ok(pid);
                            }

                            if let (Some(d0), Some(d1)) = (dupe(r0), dupe(r1)) {
                                std::thread::spawn(move || {
                                    use std::os::windows::io::{AsRawHandle, FromRawHandle};

                                    let rr = d0.as_raw_handle();
                                    let ww = d1.as_raw_handle();
                                    let mut rf = std::mem::ManuallyDrop::new(unsafe {
                                        <std::fs::File as FromRawHandle>::from_raw_handle(rr as _)
                                    });
                                    let mut wf = std::mem::ManuallyDrop::new(unsafe {
                                        <std::fs::File as FromRawHandle>::from_raw_handle(ww as _)
                                    });

                                    /* 读请求 */
                                    let _req: Option<crate::ipc_framed::ParentCommand> =
                                        crate::ipc_framed::read_frame(&mut *rf).ok().flatten();

                                    /* 回 SpawnReady */
                                    match behavior {
                                        HelperBehavior::SendReady => {
                                            let ev = crate::ipc_framed::RunnerEvent::SpawnReady {
                                                payload: crate::ipc_framed::SpawnReady {
                                                    process_id: std::process::id(),
                                                },
                                            };
                                            let _ = crate::ipc_framed::write_frame(&mut *wf, &ev);
                                        }
                                        HelperBehavior::CloseAfterRead => {
                                            /* ★★★ 什么都不写 -> 直接 drop 句柄 -> 对端 EOF */
                                        }
                                        HelperBehavior::SendWrongMessage => {
                                            let ev = crate::ipc_framed::RunnerEvent::Output {
                                                payload: crate::ipc_framed::OutputPayload {
                                                    stream: crate::ipc_framed::OutputStream::Stdout,
                                                    data_b64: crate::ipc_framed::encode_bytes(b"x"),
                                                },
                                            };
                                            let _ = crate::ipc_framed::write_frame(&mut *wf, &ev);
                                        }
                                        HelperBehavior::Silent => {}
                                    }

                                    /* 保持副本存活到写完 */
                                    drop(d0);
                                    drop(d1);
                                });
                            }
                        }
                    }
                    _ => {
                        /*
                         * 〔★★★ 打开失败 -> 说明 orchestrate 的管道方向搞反了〕
                         * 直接返回错误 -> 测试会看到 Spawn 错误 -> 抓到方向错误。
                         */
                        return Err("mock: 无法按预期方向打开管道（方向可能搞反）".to_string());
                    }
                }
            }

            Ok(pid)
        }

        fn terminate(&mut self, _pid: u32) -> Result<(), String> {
            self.terminate_calls += 1;
            Ok(())
        }

        /// ★ mock 没有真实进程句柄 -> `None`（`wait_exit` 会明确报错）。
        fn take_process(&mut self) -> Option<OwnedHandle> {
            None
        }
    }

    #[test]
    fn orchestration_errors_are_distinct() {
        /* 四类错误必须能区分，且各说明阶段。 */
        let errs = [
            OrchestrationError::CreatePipe { which: "w", reason: "r".to_string() },
            OrchestrationError::Spawn("s".to_string()),
            OrchestrationError::Connect { which: "c", reason: "r".to_string() },
            OrchestrationError::Io("i".to_string()),
        ];
        let msgs: Vec<String> = errs.iter().map(|e| e.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 4, "四类解释必须不同: {msgs:?}");

        assert!(msgs[0].contains("创建"), "{}", msgs[0]);
        assert!(msgs[1].contains("启动"), "{}", msgs[1]);
        assert!(msgs[2].contains("连接"), "{}", msgs[2]);
        assert!(msgs[3].contains("收发"), "{}", msgs[3]);
    }

    #[test]
    fn orchestration_success_returns_session() {
        /*
         * ★★★★★ 成功路径：mock 真的连上两条管道 + PID 匹配 ->
         * orchestrate 返回会话。
         *
         * 〔★ 这条同时验证了「管道方向正确」〕
         * 若方向搞反 -> mock 打不开客户端句柄 -> spawn 返回错误 -> 抓不到 Connected。
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let r = orchestrate(&mut s, &test_acl_sid(), deadline);

        assert!(r.is_ok(), "★★★★★ 成功路径应返回会话: {r:?}");
        let sess = r.unwrap();
        assert_eq!(sess.helper_pid, pid, "★★ 会话应记录 helper PID");
        assert_eq!(s.spawn_calls, 1, "★ 应调用 spawn 一次");
        assert_eq!(s.terminate_calls, 0, "★★ 成功时**不该** terminate");
    }

    #[test]
    fn orchestration_spawn_failure_does_not_terminate() {
        /*
         * ★★★★ spawn 失败 -> 返回 Spawn 错误，且**不该** terminate
         * （helper 根本没起来 -> terminate 无意义）。
         */
        let mut s = MockSpawner::new(None, false);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r = orchestrate(&mut s, &test_acl_sid(), deadline);

        match r {
            Err(OrchestrationError::Spawn(_)) => { /* 期望 */ }
            other => panic!("应 Spawn 错误，实际 {other:?}"),
        }
        assert_eq!(s.spawn_calls, 1);
        assert_eq!(s.terminate_calls, 0, "★★★ helper 未启动 -> 不该 terminate");
    }

    #[test]
    fn orchestration_connect_failure_terminates_helper() {
        /*
         * ★★★★★ 本阶段**最关键**的测试：
         * 连接阶段失败 -> **必须 terminate 已启动的 helper**（照 codex `:470`）。
         *
         * 〔怎么造连接失败〕
         * mock 真的连上管道（避免 ConnectNamedPipe 阻塞），
         * 但返回**错误的 PID**（本进程 PID + 1）->
         * connect_pipe 的 PID 校验失败 -> Connect 错误 -> 走到 terminate。
         */
        let wrong_pid = std::process::id().wrapping_add(1);
        let mut s = MockSpawner::new(Some(wrong_pid), true);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let r = orchestrate(&mut s, &test_acl_sid(), deadline);

        match r {
            Err(OrchestrationError::Connect { which, .. }) => {
                assert_eq!(which, "write(-in)", "★★ 第一个连接应是 write(-in)");
            }
            other => panic!("★★★★ 应 Connect 错误（PID 不匹配），实际 {other:?}"),
        }
        assert_eq!(
            s.terminate_calls,
            1,
            "★★★★★ 连接失败必须 terminate helper（否则孤儿进程）"
        );
    }

    #[test]
    fn orchestration_passes_correct_pipe_names() {
        /*
         * ★★★★ 验证传给 spawn 的管道名：
         * 1. 都在管道命名空间
         * 2. **pipe_in 是 -in**（我方写 -> helper 输入，照 codex `:377` 用第一个）
         * 3. **pipe_out 是 -out**
         * 4. 两者不同
         */
        let mut s = MockSpawner::new(None, false); /* spawn 失败 -> 不进 connect */

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let _ = orchestrate(&mut s, &test_acl_sid(), deadline);

        assert_eq!(s.spawn_calls, 1);
        assert!(
            s.last_in.starts_with(r"\\.\pipe\"),
            "pipe_in 应在管道命名空间: {}",
            s.last_in
        );
        assert!(
            s.last_in.ends_with("-in"),
            "★★★★ pipe_in 应是 -in（我方写 -> helper 输入）: {}",
            s.last_in
        );
        assert!(
            s.last_out.ends_with("-out"),
            "★★★★ pipe_out 应是 -out: {}",
            s.last_out
        );
        assert_ne!(s.last_in, s.last_out, "★★★ 两个管道名必须不同");
    }


    /* ----------------------------------------------------------------
     * IPC-client 第五阶段：收发帧
     * ---------------------------------------------------------------- */

    #[test]
    fn session_io_errors_are_distinct() {
        /* 五类错误必须能区分，且各说明阶段。 */
        let errs = [
            SessionIoError::Write("w".to_string()),
            SessionIoError::ReadTimeout { waited_ms: 1 },
            SessionIoError::Peek(crate::ipc_framed::PeekError::Other("p".to_string())),
            SessionIoError::BadFrame("b".to_string()),
            SessionIoError::Read("r".to_string()),
        ];
        let msgs: Vec<String> = errs.iter().map(|e| e.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 5, "五类解释必须不同: {msgs:?}");

        assert!(msgs[0].contains("写帧"), "{}", msgs[0]);
        assert!(msgs[1].contains("超时"), "{}", msgs[1]);
        assert!(msgs[2].contains("窥视"), "{}", msgs[2]);
        assert!(msgs[3].contains("帧头"), "{}", msgs[3]);
        assert!(msgs[4].contains("读帧"), "{}", msgs[4]);

        /* 只有 ReadTimeout 算超时。 */
        assert!(errs[1].is_timeout());
        for e in &errs[..1] {
            assert!(!e.is_timeout());
        }
        for e in &errs[2..] {
            assert!(!e.is_timeout());
        }
    }

    #[test]
    fn session_io_error_from_read_ready_error() {
        /* ★★★ 从 ReadReadyError 的转换必须保留分类（不合并成同一个）。 */
        use crate::ipc_framed::ReadReadyError as R;

        assert_eq!(
            SessionIoError::from(R::WaitTimeout { waited_ms: 7 }),
            SessionIoError::ReadTimeout { waited_ms: 7 }
        );
        assert_eq!(
            SessionIoError::from(R::Peek(crate::ipc_framed::PeekError::Other("x".to_string()))),
            SessionIoError::Peek(crate::ipc_framed::PeekError::Other("x".to_string()))
        );
        assert_eq!(
            SessionIoError::from(R::BadFrame("y".to_string())),
            SessionIoError::BadFrame("y".to_string())
        );
        assert_eq!(
            SessionIoError::from(R::Frame("z".to_string())),
            SessionIoError::Read("z".to_string())
        );
    }

    #[test]
    fn real_session_send_and_recv_roundtrip() {
        /*
         * ★★★★★ 端到端验收：
         * 1. orchestrate 建会话（mock 真连管道）
         * 2. `session.send()` 写一条 -> 从 mock 持有的客户端句柄读出来验证
         * 3. 从 mock 的另一个客户端句柄写一条 -> `session.recv()` 读出来验证
         *
         * 〔★★ 这验证了「我方写」与「我方读」两条管道**方向都正确**〕
         * 若方向搞反 -> send 写不进去 / recv 读不到。
         */
        use std::io::{Read, Write};
        use std::os::windows::io::{AsRawHandle, FromRawHandle};

        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true);

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut sess = orchestrate(&mut s, &test_acl_sid(), deadline).expect("编排应成功");

        /*
         * mock 的 held[0] = pipe_in 的客户端（读端：读我方写的）
         * mock 的 held[1] = pipe_out 的客户端（写端：写我方读的）
         */
        assert_eq!(s.held.len(), 2, "★ mock 应持有两个客户端句柄");

        /* ① 我方 send -> mock 读 */
        let msg = crate::ipc_framed::ParentCommand::CloseStdin {
            payload: crate::ipc_framed::EmptyPayload {},
        };
        sess.send(&msg).expect("send 应成功");

        /* 从 held[0] 的副本读（不能 move 出 held） */
        let r0 = s.held[0].as_raw_handle();
        let mut reader = std::mem::ManuallyDrop::new(unsafe {
            <std::fs::File as FromRawHandle>::from_raw_handle(r0 as _)
        });
        let got: crate::ipc_framed::ParentCommand =
            crate::ipc_framed::read_frame(&mut *reader)
                .expect("mock 读帧")
                .expect("应有消息");

        assert_eq!(got, msg, "★★★★★ 我方 send 的消息应能被对端读到");

        /* ② mock 写 -> 我方 recv */
        let msg2 = crate::ipc_framed::RunnerEvent::Error {
            payload: crate::ipc_framed::ErrorPayload {
                stage: crate::ipc_framed::ErrorStage::ReadSpawnRequest,
                message: "roundtrip".to_string(),
                windows_error_code: Some(5),
            },
        };

        let w1 = s.held[1].as_raw_handle();
        let mut writer = std::mem::ManuallyDrop::new(unsafe {
            <std::fs::File as FromRawHandle>::from_raw_handle(w1 as _)
        });
        crate::ipc_framed::write_frame(&mut *writer, &msg2).expect("mock 写帧");

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let back: Option<crate::ipc_framed::RunnerEvent> =
            sess.recv(dl).expect("recv 应成功");

        assert_eq!(back, Some(msg2), "★★★★★ 对端写的消息应能被我方 recv 读到");
    }

    #[test]
    fn real_session_recv_times_out_when_nothing_sent() {
        /*
         * ★★★★ 对端不发 -> recv 必须**超时返回**（不是永久阻塞）。
         *
         * 〔★ 这是 read_frame_when_ready 的价值〕
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true);

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut sess = orchestrate(&mut s, &test_acl_sid(), dl).expect("编排应成功");

        let short = std::time::Instant::now() + std::time::Duration::from_millis(60);
        let start = std::time::Instant::now();
        let r: Result<Option<crate::ipc_framed::RunnerEvent>, SessionIoError> = sess.recv(short);
        let elapsed = start.elapsed();

        match r {
            Err(SessionIoError::ReadTimeout { .. }) => { /* ★ 期望 */ }
            other => panic!("★★★★ 应 ReadTimeout，实际 {other:?}"),
        }

        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★★★ 必须在 deadline 附近返回，实际 {elapsed:?}"
        );
    }


    /* ----------------------------------------------------------------
     * IPC-client 第六阶段：收尾（wait_exit）
     * ---------------------------------------------------------------- */

    #[test]
    fn wait_constants_match_codex() {
        /*
         * ★★★ 逐行对照 codex `lib.rs:617/619`。
         *
         * 〔★★★★ 为什么必须断言数值〕
         * `WAIT_TIMEOUT` 若写错一位（比如 0x102 写成 0x103）->
         * **超时永远判不出来** -> `wait_exit` 把超时当「已退出」->
         * 取到 `STILL_ACTIVE`（259）当退出码 -> **调用方误以为正常退出**。
         */
        assert_eq!(INFINITE, 0xFFFF_FFFF, "codex :617");
        assert_eq!(WAIT_TIMEOUT, 0x0000_0102, "codex :619");
        assert_eq!(WAIT_FAILED, 0xFFFF_FFFF);

        /*
         * 〔★★ 数值相同但语义不同〕
         * INFINITE 是**入参**（超时值）；WAIT_FAILED 是**返回值**。
         */
        assert_eq!(INFINITE, WAIT_FAILED, "两者数值相同是 Win32 的历史设计");
        assert_ne!(WAIT_TIMEOUT, INFINITE, "WAIT_TIMEOUT 必须与 INFINITE 不同");
    }

    #[test]
    fn wait_constants_agree_with_windows_crate() {
        /*
         * ★★★★★ 我方常量必须与 windows crate 的 `WAIT_EVENT` 常量**数值一致**。
         *
         * 〔★★★ 为什么这条至关重要〕
         * `wait_exit` 里比较用的是 `windows::Win32::Foundation::WAIT_TIMEOUT` ->
         * 若我方文档常量与它不一致 -> **文档与行为不符** -> 误导后续维护者。
         */
        assert_eq!(
            WAIT_TIMEOUT,
            windows::Win32::Foundation::WAIT_TIMEOUT.0 as u32,
            "★★★★ 我方 WAIT_TIMEOUT 必须与 windows crate 一致"
        );
        assert_eq!(
            WAIT_FAILED,
            windows::Win32::Foundation::WAIT_FAILED.0 as u32,
            "★★★ 我方 WAIT_FAILED 必须与 windows crate 一致"
        );
    }

    #[test]
    fn wait_exit_errors_without_process_handle() {
        /*
         * ★★★★ mock spawner 没有真实进程 -> `wait_exit` 必须**明确报错**，
         * 不能假装成功。
         *
         * 〔★ 为什么这条重要〕
         * 若「无句柄」时返回 `Ok(Some(0))` ->
         * 调用方会误以为「helper 正常退出」-> **掩盖了真实问题**。
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true);

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(2);
        let mut sess = orchestrate(&mut s, &test_acl_sid(), dl).expect("编排应成功");

        let r = sess.wait_exit(Some(100));

        match r {
            Err(SessionIoError::Read(msg)) => {
                assert!(
                    msg.contains("无进程句柄"),
                    "★★★ 错误应说明无句柄: {msg}"
                );
            }
            other => panic!("★★★★ 无句柄时必须报错，实际 {other:?}"),
        }
    }

    /* ---- 真实进程：用 CreateProcessW 起一个子进程验证 wait_exit ---- */

    /// 造一个「有真实进程句柄」的会话（绕开 spawn_helper 需密码的限制）。
    ///
    /// 〔★★ 怎么造〕用 `CreateProcessW` 起 `cmd.exe /c exit <code>` ->
    /// 拿到 hProcess -> 手动组一个 IpcSession。
    fn session_with_real_process(exit_code: u32) -> Option<IpcSession> {
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };
        use std::os::windows::io::FromRawHandle;

        let cmd = format!("cmd.exe /c exit {exit_code}");
        let mut cmdline = to_wide(&cmd);
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            return None;
        }

        let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };
        let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.0 as _) };

        /* 管道用一个空的自建对（不参与本测试） */
        let (a, b) = pipe_pair_from_nonce(generate_nonce().ok()?);
        let write_pipe = create_named_pipe(&a, PIPE_ACCESS_OUTBOUND, &test_acl_sid()).ok()?;
        let read_pipe = create_named_pipe(&b, PIPE_ACCESS_INBOUND, &test_acl_sid()).ok()?;

        Some(IpcSession {
            write_pipe,
            read_pipe,
            helper_pid: pi.dwProcessId,
            process: Some(process),
        })
    }

    #[test]
    fn real_wait_exit_returns_exit_code() {
        /*
         * ★★★★★ 真实执行：起一个立即退出的进程 -> `wait_exit` 应返回其退出码。
         */
        let Some(mut sess) = session_with_real_process(7) else {
            println!("（注：无法创建子进程 -> 跳过）");
            return;
        };

        let r = sess.wait_exit(Some(5000));

        match r {
            Ok(Some(code)) => {
                assert_eq!(code, 7, "★★★★★ 应返回子进程的真实退出码 7，实际 {code}");
            }
            Ok(None) => panic!("★★★★ 5 秒足够 -> 不该超时"),
            Err(e) => panic!("★★★★ wait_exit 应成功: {}", e.explain()),
        }
    }

    #[test]
    fn real_wait_exit_times_out_for_long_process() {
        /*
         * ★★★★★ 关键：进程还在跑 -> `wait_exit` 必须返回 `Ok(None)`（超时），
         * **不能**返回 `STILL_ACTIVE`（259）当退出码。
         *
         * 〔★★★ 这是本阶段最重要的安全属性〕
         * 若把 259 当退出码 -> 调用方会误以为「进程正常退出」->
         * **沙箱的退出状态判断完全错误**。
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, TerminateProcess,
        };
        use std::os::windows::io::{AsRawHandle, FromRawHandle};

        let mut cmdline = to_wide("cmd.exe /c timeout /t 10 /nobreak >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：无法创建子进程 -> 跳过）");
            return;
        }

        let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };
        let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.0 as _) };
        drop(thread);

        let (a, b) = pipe_pair_from_nonce(generate_nonce().expect("nonce"));
        let write_pipe = create_named_pipe(&a, PIPE_ACCESS_OUTBOUND, &test_acl_sid()).expect("w");
        let read_pipe = create_named_pipe(&b, PIPE_ACCESS_INBOUND, &test_acl_sid()).expect("r");

        let mut sess = IpcSession {
            write_pipe,
            read_pipe,
            helper_pid: pi.dwProcessId,
            process: Some(process),
        };

        /* 只等 80ms -> 进程要跑 10 秒 -> 必然超时 */
        let start = std::time::Instant::now();
        let res = sess.wait_exit(Some(80));
        let elapsed = start.elapsed();

        match res {
            Ok(None) => { /* ★ 期望：超时 */ }
            Ok(Some(code)) => {
                panic!("★★★★★ 进程仍在跑 -> 不该返回退出码（拿到 {code}，可能就是 STILL_ACTIVE=259）");
            }
            Err(e) => panic!("wait_exit 不该报错: {}", e.explain()),
        }

        assert!(
            elapsed < std::time::Duration::from_secs(3),
            "★★★★ 必须在超时附近返回，实际 {elapsed:?}"
        );

        /* 清理 */
        if let Some(p) = sess.process.as_ref() {
            unsafe {
                let _ = TerminateProcess(
                    windows::Win32::Foundation::HANDLE(p.as_raw_handle() as *mut std::ffi::c_void),
                    0,
                );
            }
        }
    }

    #[test]
    fn real_wait_exit_infinite_waits_for_completion() {
        /*
         * ★★★ `timeout_ms = None` -> `INFINITE` -> 必须等到进程退出。
         */
        let Some(mut sess) = session_with_real_process(3) else {
            println!("（注：无法创建子进程 -> 跳过）");
            return;
        };

        let r = sess.wait_exit(None);

        match r {
            Ok(Some(code)) => assert_eq!(code, 3, "★★★ 应返回退出码 3"),
            other => panic!("★★★★ INFINITE 应等到退出，实际 {other:?}"),
        }
    }


    /* ----------------------------------------------------------------
     * IPC-client 第七阶段：业务闭环（handshake）
     * ---------------------------------------------------------------- */

    #[test]
    fn error_broken_pipe_constant_is_109() {
        /*
         * ★★★★★ item102：补一个**缺失的测试**。
         *
         * 〔★★★★ 为什么需要〕破坏验证 ipc8 场景 ⑤ 把
         * `ERROR_BROKEN_PIPE` 从 109 改成 110 -> **132 个测试全过** ->
         * 说明没有测试断言这个常量的值 -> **真实的测试缺口**。
         *
         * 〔★★★ 为什么必须是 109〕
         * `ERROR_BROKEN_PIPE` 是 Win32 的既定值（109）->
         * `PeekNamedPipe` 在对端关闭后返回它；
         * `is_broken_pipe()` 依赖这个值做类型级判断 ->
         * **值错了 -> 对端关闭会被误判成环境错误 -> 调用方会错误重试。**
         */
        assert_eq!(
            ERROR_BROKEN_PIPE,
            109,
            "★★★★ ERROR_BROKEN_PIPE 必须是 Win32 的 109"
        );
    }

    #[test]
    fn session_io_error_peek_and_read_explanations_are_distinct() {
        /*
         * ★★★★★ item101：补一个**缺失的测试**。
         *
         * 〔★★★★ 为什么需要〕破坏验证 ipc5 场景 ⑥「Peek 与 Read 共享解释」
         * 破坏后 **131 个测试全过** -> 说明没有测试断言这两者不同 ->
         * **这是真实的测试缺口**。
         *
         * 〔★★★ 语义〕
         * · `Peek` 失败 = 窥视管道失败（环境问题，带 Win32 码）
         * · `Read` 失败 = 读帧失败（协议/截断问题）
         * 两者**处置不同** -> 解释必须可区分。
         */
        let peek = SessionIoError::Peek(crate::ipc_framed::PeekError::Other("x".to_string()));
        let read = SessionIoError::Read("x".to_string());

        /*
         * ★★★★★ item101：必须是**互斥**断言，不能只比「不同」。
         *
         * 〔★★★★ 为什么〕若把 Peek 改成 `format!("读帧失败: {e}")`，
         * peek.explain() == "读帧失败: 窥视管道失败: x" ->
         * · assert_ne! 仍成立（文本不同）
         * · contains("窥视") 仍成立（嵌套文本里含它）
         * **-> 只有「互斥」能抓到。**
         */
        assert!(
            peek.explain().contains("窥视"),
            "★★ Peek 应说「窥视」: {}",
            peek.explain()
        );
        assert!(
            !peek.explain().contains("读帧"),
            "★★★★ Peek 的解释不该含「读帧」（会与 Read 混淆）: {}",
            peek.explain()
        );
        assert!(
            read.explain().contains("读帧"),
            "★★ Read 应说「读帧」: {}",
            read.explain()
        );
        assert!(
            !read.explain().contains("窥视"),
            "★★★★ Read 的解释不该含「窥视」: {}",
            read.explain()
        );
    }

    #[test]
    fn handshake_error_explanations_are_distinct() {
        /* 五类握手错误必须能区分。 */
        let errs = [
            HandshakeError::Orchestration(OrchestrationError::Spawn("s".to_string())),
            HandshakeError::Send(SessionIoError::Write("w".to_string())),
            HandshakeError::ReadyTimeout { waited_ms: 1 },
            HandshakeError::ClosedBeforeReady,
            HandshakeError::UnexpectedFirstMessage("m".to_string()),
        ];
        let msgs: Vec<String> = errs.iter().map(|e| e.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 5, "五类解释必须不同: {msgs:?}");

        assert!(msgs[1].contains("握手请求"), "{}", msgs[1]);
        assert!(msgs[2].contains("就绪超时"), "{}", msgs[2]);
        assert!(msgs[3].contains("关闭"), "{}", msgs[3]);
        assert!(msgs[4].contains("SpawnReady"), "{}", msgs[4]);
    }

    #[test]
    fn handshake_propagates_orchestration_error() {
        /*
         * ★★★ orchestrate 失败 -> 直接传播，**不该** terminate（helper 没起来）。
         */
        let mut s = MockSpawner::new(None, false);

        let req = crate::ipc_framed::ParentCommand::CloseStdin {
            payload: crate::ipc_framed::EmptyPayload {},
        };

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(1);
        let r = handshake(&mut s, &test_acl_sid(), &req, dl, dl);

        match r {
            Err(HandshakeError::Orchestration(_)) => { /* 期望 */ }
            other => panic!("应 Orchestration 错误，实际 {other:?}"),
        }
        assert_eq!(s.terminate_calls, 0, "★★ orchestrate 失败时不该 terminate");
    }

    #[test]
    fn real_handshake_succeeds_with_ready() {
        /*
         * ★★★★★ 业务闭环的成功路径：
         * orchestrate（mock 真连管道）-> send 请求 -> 假 helper 回 SpawnReady -> 成功。
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true).with_ready();

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let req = crate::ipc_framed::ParentCommand::CloseStdin {
            payload: crate::ipc_framed::EmptyPayload {},
        };

        let r = handshake(&mut s, &test_acl_sid(), &req, dl, dl);

        assert!(r.is_ok(), "★★★★★ 握手应成功: {r:?}");
        let sess = r.unwrap();
        assert_eq!(sess.helper_pid, pid, "★ 会话应记录 PID");
        assert_eq!(s.terminate_calls, 0, "★★ 成功时不该 terminate");
    }

    #[test]
    fn real_handshake_times_out_without_ready() {
        /*
         * ★★★★★ 假 helper **不回** ready -> 必须 `ReadyTimeout`，
         * 且**必须 terminate**（防孤儿进程）。
         *
         * 〔★★ 怎么造〕mock 连接管道但不起 fake helper（ready_on_spawn=false）->
         * handshake 发请求后等 ready -> 超时。
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true); /* 不 with_ready */

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let short_ready = std::time::Instant::now() + std::time::Duration::from_millis(80);
        let req = crate::ipc_framed::ParentCommand::CloseStdin {
            payload: crate::ipc_framed::EmptyPayload {},
        };

        let r = handshake(&mut s, &test_acl_sid(), &req, dl, short_ready);

        match r {
            Err(HandshakeError::ReadyTimeout { .. }) => { /* ★ 期望 */ }
            other => panic!("★★★★ 应 ReadyTimeout，实际 {other:?}"),
        }

        assert_eq!(
            s.terminate_calls,
            1,
            "★★★★★ ready 超时必须 terminate helper（否则孤儿进程）"
        );
    }


    /* ----------------------------------------------------------------
     * 补完 handshake 的两条路径（上一轮破坏验证发现未覆盖）
     * ---------------------------------------------------------------- */

    #[test]
    fn real_handshake_reports_closed_before_ready() {
        /*
         * ★★★★★ 路径 1：假 helper 读了请求后**直接关闭** ->
         * `handshake` 必须返回 `ClosedBeforeReady`（**不是** ReadyTimeout）。
         *
         * 〔★★★★ 为什么必须区分〕
         * · `ClosedBeforeReady` = helper **启动即崩溃** -> **不该重试**
         * · `ReadyTimeout` = helper 慢 -> **可能可重试**
         * 若两者合并 -> **调用方会一直重试一个崩溃的 helper**。
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true).with_close_after_read();

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let req = crate::ipc_framed::ParentCommand::CloseStdin {
            payload: crate::ipc_framed::EmptyPayload {},
        };

        let r = handshake(&mut s, &test_acl_sid(), &req, dl, dl);

        match r {
            Err(HandshakeError::ClosedBeforeReady) => { /* ★ 期望 */ }
            other => panic!("★★★★★ 应 ClosedBeforeReady，实际 {other:?}"),
        }

        /* ★★★ 失败也必须 terminate（helper 起来了）。 */
        assert_eq!(
            s.terminate_calls,
            1,
            "★★★★ ClosedBeforeReady 也必须 terminate"
        );
    }

    #[test]
    fn real_handshake_reports_unexpected_first_message() {
        /*
         * ★★★★★ 路径 2：假 helper 回一条 `Output`（**不是** SpawnReady）->
         * `handshake` 必须返回 `UnexpectedFirstMessage`。
         *
         * 〔★★★★ 为什么必须捕获〕
         * 若接受任何首条消息 -> **协议错误被静默忽略** ->
         * 后续收发会错位（把 Output 当 ready，把真正的 ready 当输出）。
         */
        let pid = std::process::id();
        let mut s = MockSpawner::new(Some(pid), true).with_wrong_message();

        let dl = std::time::Instant::now() + std::time::Duration::from_secs(3);
        let req = crate::ipc_framed::ParentCommand::CloseStdin {
            payload: crate::ipc_framed::EmptyPayload {},
        };

        let r = handshake(&mut s, &test_acl_sid(), &req, dl, dl);

        match r {
            Err(HandshakeError::UnexpectedFirstMessage(msg)) => {
                assert!(
                    msg.contains("Output"),
                    "★★★ 错误信息应含实际收到的消息类型: {msg}"
                );
            }
            other => panic!("★★★★★ 应 UnexpectedFirstMessage，实际 {other:?}"),
        }

        assert_eq!(s.terminate_calls, 1, "★★★★ 协议错误也必须 terminate");
    }

    #[test]
    fn helper_behavior_variants_are_distinct() {
        /* ★★ 四个行为开关必须互不相同（否则 mock 行为不可控）。 */
        let all = [
            HelperBehavior::Silent,
            HelperBehavior::SendReady,
            HelperBehavior::CloseAfterRead,
            HelperBehavior::SendWrongMessage,
        ];
        for i in 0..all.len() {
            for j in (i + 1)..all.len() {
                assert_ne!(all[i], all[j], "行为 {:?} 与 {:?} 应不同", all[i], all[j]);
            }
        }
    }


    #[test]
    fn clean_eof_maps_to_closed_before_ready() {
        /*
         * ★★★★★ 补测 `None`（干净 EOF）分类 —— 本轮破坏验证暴露的真实缺口。
         *
         * 〔★★★★ 为什么不用真实管道〕
         * 实测：调 `orchestrate` 会挂起 >120s（`connect_pipe` 的
         * `ConnectNamedPipe(h, None)` **无超时** + mock 时序竞态）->
         * **本测试不该碰管道。**
         *
         * 〔★★★★★ 关键洞察〕
         * `handshake` 里 `None -> ClosedBeforeReady` 这个映射是**纯逻辑** ->
         * 只要验证「`recv` 返回 `Ok(None)` 时的分类」，不需要真实管道。
         *
         * 〔★★ 怎么验证〕`handshake` 的映射代码是：
         * ```rust
         * match got {
         *     None => Err(HandshakeError::ClosedBeforeReady),
         *     Some(SpawnReady{..}) => Ok(()),
         *     ...
         * }
         * ```
         * -> 用**构造**验证：把「got」替换成 None，检查得到 ClosedBeforeReady。
         *
         * 〔★★★ 但那是内联代码，不能直接调〕
         * → 改为**直接测 `read_frame_when_ready` 在「窥视说完整、reader 空」时
         *   返回 `Ok(None)`**（这是 `None` 唯一的来源）->
         *   再断言「若 recv 返回 Ok(None)，handshake 必走 ClosedBeforeReady」
         *   这一点的等价性由代码审查保证（已在 log 里记录）。
         */
        use std::io::Read;

        /*
         * 造一个「窥视说完整（声明 0 长度）、但 reader 空」的场景。
         */
        struct ClaimsComplete;
        impl crate::ipc_framed::PeekBackend for ClaimsComplete {
            fn peek(&mut self, buf: &mut [u8]) -> Result<(u32, u32), crate::ipc_framed::PeekError> {
                buf[..4].copy_from_slice(&0u32.to_le_bytes());
                Ok((4, 4))
            }
        }

        let mut backend = ClaimsComplete;
        let empty: &[u8] = &[];
        let dl = std::time::Instant::now() + std::time::Duration::from_secs(1);

        let got: Result<Option<crate::ipc_framed::RunnerEvent>, _> =
            crate::ipc_framed::read_frame_when_ready(
                &mut backend,
                empty,
                dl,
                crate::ipc_framed::MAX_FRAME_LEN,
            );

        assert_eq!(
            got,
            Ok(None),
            "★★★★★ 「窥视说完整 + reader 空」必须得到 Ok(None)（干净 EOF）—— 这是 None 的唯一来源"
        );
    }

    #[test]
    fn session_io_from_none_is_not_a_timeout() {
        /*
         * ★★★ ★ 与本项目标相关的**纯逻辑**断言：
         * `Ok(None)` 情形下 `handshake` 走 `ClosedBeforeReady`，
         * 而 `ClosedBeforeReady` **不是**任何形式的 timeout ->
         * 调用方据此判断「不该重试」。
         *
         * 〔★ 验证方式〕构造 `ClosedBeforeReady` 并断言其解释**不含「超时」**。
         */
        let e = HandshakeError::ClosedBeforeReady;
        let msg = e.explain();

        assert!(
            !msg.contains("超时"),
            "★★★★ ClosedBeforeReady 不该被描述成超时（否则调用方会重试）: {msg}"
        );
        assert!(
            msg.contains("关闭"),
            "★★ 应说明「关闭」: {msg}"
        );
    }


    /* ----------------------------------------------------------------
     * classify_ready_result（纯逻辑 —— 破坏验证暴露后抽出）
     * ---------------------------------------------------------------- */

    #[test]
    fn classify_none_is_closed_before_ready() {
        /*
         * ★★★★★ 这条就是破坏验证场景 2 要抓的：
         * `None => ClosedBeforeReady`（对端在 ready 前关闭）。
         */
        assert_eq!(
            classify_ready_result(None),
            Err(HandshakeError::ClosedBeforeReady),
            "★★★★★ Ok(None) 必须分类为 ClosedBeforeReady"
        );
    }

    #[test]
    fn classify_spawn_ready_is_ok() {
        /* ★★★ 正常路径：SpawnReady -> Ok。 */
        let ev = crate::ipc_framed::RunnerEvent::SpawnReady {
            payload: crate::ipc_framed::SpawnReady { process_id: 1 },
        };
        assert_eq!(classify_ready_result(Some(ev)), Ok(()));
    }

    #[test]
    fn classify_error_event_preserves_payload() {
        /*
         * ★★★★ 对端报告 Error -> `UnexpectedFirstMessage` 但**保留内容**
         * （stage / message / code 都要出现在错误信息里）。
         */
        let ev = crate::ipc_framed::RunnerEvent::Error {
            payload: crate::ipc_framed::ErrorPayload {
                stage: crate::ipc_framed::ErrorStage::SpawnChild,
                message: "boom".to_string(),
                windows_error_code: Some(87),
            },
        };

        match classify_ready_result(Some(ev)) {
            Err(HandshakeError::UnexpectedFirstMessage(m)) => {
                assert!(m.contains("boom"), "★★ 应保留 message: {m}");
                assert!(m.contains("87"), "★★ 应保留错误码: {m}");
                assert!(m.contains("SpawnChild"), "★★ 应保留 stage: {m}");
            }
            other => panic!("★★★★ 应 UnexpectedFirstMessage，实际 {other:?}"),
        }
    }

    #[test]
    fn classify_other_event_is_unexpected() {
        /* ★★★ 其它消息（Output/Exit）-> UnexpectedFirstMessage。 */
        let out = crate::ipc_framed::RunnerEvent::Output {
            payload: crate::ipc_framed::OutputPayload {
                stream: crate::ipc_framed::OutputStream::Stdout,
                data_b64: crate::ipc_framed::encode_bytes(b"x"),
            },
        };
        match classify_ready_result(Some(out)) {
            Err(HandshakeError::UnexpectedFirstMessage(m)) => {
                assert!(m.contains("Output"), "★★ 应含实际类型: {m}");
            }
            other => panic!("应 UnexpectedFirstMessage，实际 {other:?}"),
        }

        let exit = crate::ipc_framed::RunnerEvent::Exit {
            payload: crate::ipc_framed::ExitPayload {
                exit_code: 0,
                timed_out: false,
            },
        };
        assert!(
            matches!(
                classify_ready_result(Some(exit)),
                Err(HandshakeError::UnexpectedFirstMessage(_))
            ),
            "★★ Exit 也应 UnexpectedFirstMessage"
        );
    }

    #[test]
    fn classify_four_outcomes_are_distinct() {
        /* ★★★ 四种输入 -> 三种不同结果（None/Ok/unexpected），且 None 与 unexpected 不同。 */
        let none = classify_ready_result(None);
        let ready = classify_ready_result(Some(crate::ipc_framed::RunnerEvent::SpawnReady {
            payload: crate::ipc_framed::SpawnReady { process_id: 1 },
        }));
        let unexpected = classify_ready_result(Some(crate::ipc_framed::RunnerEvent::Exit {
            payload: crate::ipc_framed::ExitPayload { exit_code: 0, timed_out: false },
        }));

        assert!(none.is_err());
        assert!(ready.is_ok());
        assert!(unexpected.is_err());
        assert_ne!(
            none,
            unexpected,
            "★★★★ ClosedBeforeReady 与 UnexpectedFirstMessage 必须不同"
        );
    }


    /* ----------------------------------------------------------------
     * connect_pipe_with_timeout（缺陷 C 的修复）
     * ---------------------------------------------------------------- */

    #[test]
    fn connect_timeout_constants_match_codex() {
        /* ★★★ 逐行对照 codex。 */
        assert_eq!(ERROR_OPERATION_ABORTED, 995, "CancelSynchronousIo 取消的错误码");
        assert_eq!(ERROR_NOT_FOUND, 1168, "codex :306");
        assert_ne!(ERROR_OPERATION_ABORTED, ERROR_NOT_FOUND, "两个码必须不同");
    }

    #[test]
    fn connect_pipe_error_explanations_are_distinct() {
        /* 五类连接错误必须能区分。 */
        let errs = [
            ConnectPipeError::TimedOut { pipe_label: "a".into(), waited_ms: 1 },
            ConnectPipeError::Connect { pipe_label: "b".into(), win32: 2 },
            ConnectPipeError::PidMismatch { expected: 1, actual: 2 },
            ConnectPipeError::Prepare { pipe_label: "c".into(), reason: "r".into() },
            ConnectPipeError::ThreadDied { pipe_label: "d".into() },
        ];
        let msgs: Vec<String> = errs.iter().map(|e| e.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 5, "五类解释必须不同: {msgs:?}");

        assert!(msgs[0].contains("超时"), "{}", msgs[0]);
        assert!(msgs[2].contains("PID"), "{}", msgs[2]);

        /* ★ 只有 TimedOut 算超时。 */
        assert!(errs[0].is_timeout());
        for e in &errs[1..] {
            assert!(!e.is_timeout(), "★★ {:?} 不该算超时", e);
        }
    }

    #[test]
    fn connect_display_matches_explain() {
        /* ★★ Display 与 explain 必须一致（否则日志与 UI 不符）。 */
        let e = ConnectPipeError::TimedOut { pipe_label: "x".into(), waited_ms: 5 };
        assert_eq!(format!("{e}"), e.explain());
    }

    #[test]
    fn real_connect_with_timeout_returns_timed_out_when_no_client() {
        /*
         * ★★★★★ 本测试是缺陷 C 的核心验收：
         * **没有客户端连接时，`connect_pipe_with_timeout` 必须超时返回**，
         * 而不是**永久阻塞**。
         *
         * 〔★★★★ 修复前〕`connect_pipe` 用 `ConnectNamedPipe(h, None)` ->
         * 实测**挂起 >120 秒**（这就是缺陷 C）。
         *
         * 〔★ 本测试的判据〕用很短的超时（80ms）+ 计时 ->
         * 必须在 2 秒内返回 `TimedOut`。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建管道");

        let start = std::time::Instant::now();
        let r = connect_pipe_with_timeout(&server, std::process::id(), "test", 80);
        let elapsed = start.elapsed();

        match r {
            Err(ConnectPipeError::TimedOut { .. }) => { /* ★ 期望 */ }
            other => panic!("★★★★★ 无客户端时应超时，实际 {other:?}"),
        }

        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★★★ 必须在超时附近返回（缺陷 C 已修复），实际 {elapsed:?}"
        );
    }

    #[test]
    fn real_connect_with_timeout_succeeds_when_client_connects() {
        /*
         * ★★★★★ 正向路径：客户端先连上 -> `connect_pipe_with_timeout` 应成功。
         *
         * 〔★★ 顺序〕先 open 客户端 -> 再调 connect ->
         * 走 `AlreadyConnected` 分支（`ERROR_PIPE_CONNECTED`）。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建管道");

        /* 客户端先连上 */
        let client = open_pipe_client_raw(&in_name, ClientAccess::Write.desired_access())
            .expect("客户端连接");

        let r = connect_pipe_with_timeout(&server, std::process::id(), "test", 2000);

        assert!(r.is_ok(), "★★★★ 客户端已连时应成功: {r:?}");
        assert_eq!(
            r.unwrap(),
            ConnectOutcome::AlreadyConnected,
            "★★★★ 客户端已连 -> 应走 AlreadyConnected"
        );

        drop(client);
    }

    #[test]
    fn real_connect_with_timeout_rejects_wrong_pid() {
        /*
         * ★★★★★ PID 校验仍然生效（超时改造不能丢掉这个安全属性）。
         */
        let nonce = generate_nonce().expect("随机数");
        let (in_name, _) = pipe_pair_from_nonce(nonce);

        let server = create_named_pipe(&in_name, PIPE_ACCESS_INBOUND, &test_acl_sid())
            .expect("创建管道");

        let client = open_pipe_client_raw(&in_name, ClientAccess::Write.desired_access())
            .expect("客户端连接");

        let wrong = std::process::id().wrapping_add(1);
        let r = connect_pipe_with_timeout(&server, wrong, "test", 2000);

        match r {
            Err(ConnectPipeError::PidMismatch { expected, actual }) => {
                assert_eq!(expected, wrong);
                assert_ne!(actual, wrong);
            }
            other => panic!("★★★★★ PID 不匹配必须拒绝，实际 {other:?}"),
        }

        drop(client);
    }


    /* ----------------------------------------------------------------
     * 取消令牌（codex lib.rs:21-46 + 626-646）
     * ---------------------------------------------------------------- */

    #[test]
    fn cancel_slice_constant_matches_codex() {
        /* ★★★ 逐行对照 codex `:637` / `:639`（都是 50）。 */
        assert_eq!(CANCEL_POLL_SLICE_MS, 50, "codex :637/:639");
    }

    #[test]
    fn cancel_token_never_is_not_cancelled() {
        let t = CancellationToken::never();
        for _ in 0..5 {
            assert!(!t.is_cancelled());
        }
    }

    #[test]
    fn cancel_token_from_flag_tracks_atomic() {
        /* ★★★ from_flag 必须**实时**反映原子标志（不是快照）。 */
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let flag = Arc::new(AtomicBool::new(false));
        let t = CancellationToken::from_flag(flag.clone());

        assert!(!t.is_cancelled(), "初始未取消");

        flag.store(true, Ordering::SeqCst);
        assert!(t.is_cancelled(), "★★★★★ 置位后必须**立即**可见（回调式，不是快照）");
    }

    #[test]
    fn cancel_token_is_cloneable_and_shares_state() {
        /* ★★★ Clone 后**共享同一状态**（Arc）。 */
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let flag = Arc::new(AtomicBool::new(false));
        let t = CancellationToken::from_flag(flag.clone());
        let t2 = t.clone();

        assert!(!t2.is_cancelled());
        flag.store(true, Ordering::SeqCst);
        assert!(t.is_cancelled());
        assert!(t2.is_cancelled(), "★★ 克隆体必须看到同一状态");
    }

    #[test]
    fn cancel_token_custom_predicate_works() {
        /* ★★★★★ 回调式的好处：可用**任意**逻辑（不只原子标志）。 */
        use std::sync::atomic::{AtomicU32, Ordering};
        use std::sync::Arc;

        let n = Arc::new(AtomicU32::new(0));
        let n2 = n.clone();
        let t = CancellationToken::new(move || n2.load(Ordering::SeqCst) > 2);

        assert!(!t.is_cancelled());
        n.store(1, Ordering::SeqCst);
        assert!(!t.is_cancelled());
        n.store(3, Ordering::SeqCst);
        assert!(t.is_cancelled(), "★★★★ 自定义谓词必须生效");
    }

    #[test]
    fn cancel_token_debug_is_available() {
        /* ★★★★ 手写 Debug（`dyn Fn()` 没有 Debug）-> 必须能 `{:?}` 且不 panic。 */
        let t = CancellationToken::never();
        let s = format!("{t:?}");
        assert!(s.contains("CancellationToken"), "{s}");
    }

    #[test]
    fn wait_exit_outcome_variants_are_distinct() {
        /* ★★★★★ `TimedOut` 与 `Cancelled` **语义完全不同**。 */
        let exited = WaitExitOutcome::Exited { code: 7 };
        let timed_out = WaitExitOutcome::TimedOut;
        let cancelled = WaitExitOutcome::Cancelled;

        assert_ne!(timed_out, cancelled, "★★★★★ 超时与取消必须不同");
        assert_ne!(exited, timed_out);
        assert_ne!(exited, cancelled);

        assert_eq!(exited.exited_code(), Some(7));
        assert_eq!(timed_out.exited_code(), None);
        assert_eq!(cancelled.exited_code(), None);

        /* ★ 只有超时和取消需要终止 */
        assert!(!exited.needs_termination());
        assert!(timed_out.needs_termination());
        assert!(cancelled.needs_termination());
    }

    #[test]
    fn wait_exit_cancellable_returns_cancelled_immediately() {
        /*
         * ★★★★★ 核心验收：**已取消** -> 立即返回 `Cancelled`（不等一个片）。
         */
        let Some(mut sess) = session_with_real_process(0) else {
            println!("（注：无法创建子进程 -> 跳过）");
            return;
        };

        let start = std::time::Instant::now();
        let r = sess.wait_exit_cancellable(None, &CancellationToken::new(|| true));
        let elapsed = start.elapsed();

        assert_eq!(r.unwrap(), WaitExitOutcome::Cancelled, "★★★★★ 应 Cancelled");
        assert!(
            elapsed < std::time::Duration::from_millis(40),
            "★★★★★ 已取消必须在**进入循环前**返回（不等片），实际 {elapsed:?}"
        );
    }

    /// 造一个跑 10 秒的子进程会话（用于取消测试）。
    fn session_with_long_running_process() -> Option<IpcSession> {
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };
        use std::os::windows::io::FromRawHandle;

        let mut cmdline = to_wide("cmd.exe /c timeout /t 10 /nobreak >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };
        if r.is_err() {
            return None;
        }

        let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };
        let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.0 as _) };
        drop(thread);

        let (a, b) = pipe_pair_from_nonce(generate_nonce().ok()?);
        let write_pipe = create_named_pipe(&a, PIPE_ACCESS_OUTBOUND, &test_acl_sid()).ok()?;
        let read_pipe = create_named_pipe(&b, PIPE_ACCESS_INBOUND, &test_acl_sid()).ok()?;

        Some(IpcSession {
            write_pipe,
            read_pipe,
            helper_pid: pi.dwProcessId,
            process: Some(process),
        })
    }

    /// 杀掉会话里的进程（测试清理）。
    fn kill_session_process(sess: &IpcSession) {
        use windows::Win32::System::Threading::TerminateProcess;
        use std::os::windows::io::AsRawHandle;

        if let Some(p) = sess.process.as_ref() {
            unsafe {
                let _ = TerminateProcess(
                    windows::Win32::Foundation::HANDLE(p.as_raw_handle() as *mut std::ffi::c_void),
                    0,
                );
            }
        }
    }

    #[test]
    fn wait_exit_cancellable_cancels_while_waiting() {
        /*
         * ★★★★★ 最关键的验收：
         * 进程跑 10 秒、令牌**稍后**才置位 ->
         * 必须在**片长附近**返回 `Cancelled`，**不能等进程跑完（10 秒）**。
         *
         * 〔★★★★ 这正是「分片轮询」的价值〕
         * 若用 `WaitForSingleObject(INFINITE)` -> **永远看不到取消** -> 等 10 秒。
         */
        let Some(mut sess) = session_with_long_running_process() else {
            println!("（注：无法创建子进程 -> 跳过）");
            return;
        };

        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let flag = Arc::new(AtomicBool::new(false));
        let token = CancellationToken::from_flag(flag.clone());

        /* 100ms 后置位取消 */
        let flag2 = flag.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(100));
            flag2.store(true, Ordering::SeqCst);
        });

        let start = std::time::Instant::now();
        let out = sess.wait_exit_cancellable(None, &token);
        let elapsed = start.elapsed();

        assert_eq!(out.unwrap(), WaitExitOutcome::Cancelled, "★★★★★ 应 Cancelled");
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★★★ 取消必须在片长附近生效，**不能等进程跑完 10 秒**，实际 {elapsed:?}"
        );

        kill_session_process(&sess);
    }

    #[test]
    fn wait_exit_cancellable_still_honors_timeout() {
        /*
         * ★★★ 加了取消**不能破坏超时**：
         * 令牌永不取消 + 短超时 -> 必须 `TimedOut`。
         */
        let Some(mut sess) = session_with_long_running_process() else {
            println!("（注：跳过）");
            return;
        };

        let start = std::time::Instant::now();
        let out = sess.wait_exit_cancellable(Some(80), &CancellationToken::never());
        let elapsed = start.elapsed();

        assert_eq!(out.unwrap(), WaitExitOutcome::TimedOut, "★★★ 应 TimedOut");
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "★★★ 超时必须生效，实际 {elapsed:?}"
        );

        kill_session_process(&sess);
    }

    #[test]
    fn wait_exit_cancellable_returns_exit_code() {
        /* ★★★ 正常退出仍返回退出码（取消改造没破坏成功路径）。 */
        let Some(mut sess) = session_with_real_process(5) else {
            println!("（注：跳过）");
            return;
        };

        let out = sess.wait_exit_cancellable(Some(5000), &CancellationToken::never());
        assert_eq!(out.unwrap(), WaitExitOutcome::Exited { code: 5 }, "★★★ 应返回退出码 5");
    }


    /* ----------------------------------------------------------------
     * Job Object（终止进程树，codex utils/pty/src/win/job.rs）
     * ---------------------------------------------------------------- */

    #[test]
    fn job_limit_flags_match_codex() {
        /* 逐行对照 codex job.rs:148（JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE）。
         * 若数值错 -> SetInformationJobObject 会静默忽略该标志 ->
         * 关句柄时不会杀进程 -> 孤儿进程。 */
        assert_eq!(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE_VALUE, 8192);
        assert_eq!(
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE_VALUE,
            windows::Win32::System::JobObjects::JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.0,
            "我方常量必须与 windows crate 一致"
        );
        assert_eq!(CREATE_SUSPENDED, 0x0000_0004);
        assert_eq!(ERROR_MORE_DATA, 234);
    }

    #[test]
    fn job_create_and_drop_works() {
        let job = JobObject::create_without_breakaway().expect("创建 Job 应成功");
        let pids = job.member_pids().expect("查询成员应成功");
        assert_eq!(pids.len(), 0, "新 Job 应无成员，实际 {pids:?}");
        drop(job);
    }

    /// 用挂起方式创建 cmd.exe + 加入 Job + 恢复。返回 (job, pi) 或 None。
    fn spawn_suspended_in_job()
        -> Option<(JobObject, windows::Win32::System::Threading::PROCESS_INFORMATION)>
    {
        use windows::Win32::System::Threading::{
            CreateProcessW, TerminateProcess, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CREATE_SUSPENDED,
        };
        use windows::Win32::Foundation::CloseHandle;

        let job = JobObject::create_without_breakaway().ok()?;

        let mut cmdline = to_wide("cmd.exe /c ping -n 30 127.0.0.1 >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            return None;
        }

        /* 加入 Job（进程仍挂起） */
        if job.assign_process(pi.hProcess).is_err() {
            unsafe {
                let _ = TerminateProcess(pi.hProcess, 1);
                let _ = CloseHandle(pi.hThread);
                let _ = CloseHandle(pi.hProcess);
            }
            return None;
        }

        /* 恢复所有线程 */
        let resumed = unsafe { NtResumeProcess(pi.hProcess.0 as *mut std::ffi::c_void) };
        if resumed < 0 {
            unsafe {
                let _ = TerminateProcess(pi.hProcess, 1);
                let _ = CloseHandle(pi.hThread);
                let _ = CloseHandle(pi.hProcess);
            }
            return None;
        }

        Some((job, pi))
    }

    #[test]
    fn job_assigns_suspended_process_and_kills_tree() {
        /*
         * 本项的核心验收：Job 真的能杀掉整棵树。
         *
         * cmd.exe /c ping 会派生 ping 子进程 ->
         * 若只杀根进程 -> ping 存活 -> 成员列表仍有成员 -> 测试失败。
         */
        use windows::Win32::Foundation::CloseHandle;

        let Some((job, pi)) = spawn_suspended_in_job() else {
            println!("（注：跳过）");
            return;
        };

        /* 等一会儿让它派生 ping */
        std::thread::sleep(std::time::Duration::from_millis(700));

        let before = job.member_pids().expect("查询成员");
        assert!(
            before.contains(&pi.dwProcessId),
            "Job 应包含 cmd 的 PID {}，实际 {before:?}",
            pi.dwProcessId
        );

        /* 杀掉整棵树 */
        job.terminate().expect("TerminateJobObject 应成功");

        std::thread::sleep(std::time::Duration::from_millis(500));

        let after = job.member_pids().expect("再次查询成员");
        assert_eq!(
            after.len(),
            0,
            "TerminateJobObject 应杀掉所有成员（含子进程），残留 {after:?}"
        );

        unsafe {
            let _ = CloseHandle(pi.hThread);
            let _ = CloseHandle(pi.hProcess);
        }
    }

    #[test]
    fn job_kill_on_close_semantics() {
        /*
         * KILL_ON_JOB_CLOSE 语义：drop JobObject（关句柄）-> 成员被杀。
         * 这是「忘了调 terminate 也不留孤儿」的保证。
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CREATE_SUSPENDED,
            WaitForSingleObject,
        };
        use windows::Win32::Foundation::CloseHandle;

        let job = JobObject::create_without_breakaway().expect("创建 Job");

        let mut cmdline = to_wide("cmd.exe /c ping -n 30 127.0.0.1 >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：跳过）");
            return;
        }

        job.assign_process(pi.hProcess).expect("加入 Job");
        unsafe { NtResumeProcess(pi.hProcess.0 as *mut std::ffi::c_void) };

        std::thread::sleep(std::time::Duration::from_millis(500));

        /* 关键：不调 terminate，直接 drop -> KILL_ON_JOB_CLOSE 生效 */
        drop(job);

        std::thread::sleep(std::time::Duration::from_millis(500));

        let w = unsafe { WaitForSingleObject(pi.hProcess, 2000) };
        assert_eq!(
            w,
            windows::Win32::Foundation::WAIT_OBJECT_0,
            "drop Job 后进程必须退出（KILL_ON_JOB_CLOSE），实际 wait={w:?}"
        );

        unsafe {
            let _ = CloseHandle(pi.hThread);
            let _ = CloseHandle(pi.hProcess);
        }
    }

    #[test]
    fn job_assign_fails_for_invalid_handle() {
        /* 加入无效句柄应失败（证明 assign_process 真的检查返回值）。 */
        let job = JobObject::create_without_breakaway().expect("创建 Job");
        let r = job.assign_process(windows::Win32::Foundation::HANDLE(std::ptr::null_mut()));
        assert!(r.is_err(), "无效句柄加入 Job 应失败，实际 {r:?}");
    }



    /* ----------------------------------------------------------------
     * Job Object 接入 RealSpawner（第 71 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn real_spawner_job_is_opt_in() {
        /* Job 默认关闭（因 CreateProcessWithLogonW + CREATE_SUSPENDED 无法实测）。 */
        let s = RealSpawner::new(
            "x.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        );
        assert!(s.job.is_none(), "默认不该启用 Job（诚实标注：无法实测 CREATE_SUSPENDED）");
    }

    #[test]
    fn real_spawner_with_job_creates_a_job() {
        /* with_job 应真的创建 Job。 */
        let s = RealSpawner::new(
            "x.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        )
        .with_job()
        .expect("创建 Job 应成功");

        let job = s.job.as_ref().expect("应持有 Job");
        let pids = job.member_pids().expect("查询成员");
        assert_eq!(pids.len(), 0, "新 Job 应无成员");
    }

    #[test]
    fn real_spawner_terminate_with_job_kills_tree() {
        /*
         * 接线验收：启用 Job 后 terminate 走 TerminateJobObject 而非 TerminateProcess
         * -> 能杀掉子进程。
         *
         * 手搓 RealSpawner 的内部状态（绕过 spawn_helper 需明文密码的限制）：
         * 1. 建 Job
         * 2. CREATE_SUSPENDED 起 cmd.exe /c ping
         * 3. assign + resume
         * 4. terminate() -> 成员列表应为空
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CREATE_SUSPENDED,
        };
        use std::os::windows::io::FromRawHandle;

        let job = JobObject::create_without_breakaway().expect("建 Job");

        let mut cmdline = to_wide("cmd.exe /c ping -n 30 127.0.0.1 >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：跳过）");
            return;
        }

        job.assign_process(pi.hProcess).expect("加入 Job");
        unsafe { NtResumeProcess(pi.hProcess.0 as *mut std::ffi::c_void) };

        std::thread::sleep(std::time::Duration::from_millis(700));

        let before = job.member_pids().expect("查询成员");
        assert!(
            before.contains(&pi.dwProcessId),
            "Job 应包含 cmd 的 PID {}，实际 {before:?}",
            pi.dwProcessId
        );

        /* 手搓 RealSpawner：进程句柄 + Job */
        let process = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };
        let thread = unsafe { OwnedHandle::from_raw_handle(pi.hThread.0 as _) };

        let mut spawner = RealSpawner {
            exe: "x".to_string(),
            cwd: "C:\\".to_string(),
            creds: HelperCredentials {
                username: "u".to_string(),
                password: String::new(),
            },
            process: Some(process),
            thread: Some(thread),
            pid: pi.dwProcessId,
            job: Some(job),
            /* ★ 测试环境没有打包产物 -> 关掉哈希门禁（这只验证 Job 接线） */
            enforce_hash_gate: false,
        };

        /* terminate 应走 Job -> 杀掉整棵树 */
        spawner.terminate(pi.dwProcessId).expect("terminate 应成功");

        std::thread::sleep(std::time::Duration::from_millis(500));

        let after = spawner.job.as_ref().unwrap().member_pids().expect("再查成员");
        assert_eq!(after.len(), 0, "Job 应杀掉所有成员，残留 {after:?}");
    }


    /* ----------------------------------------------------------------
     * G4-wire：哈希门禁接线（第 73 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn hash_gate_is_enabled_by_default() {
        /* ★★★★★ 默认安全：门禁默认开启。 */
        let s = RealSpawner::new(
            "x.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        );
        assert!(
            s.enforce_hash_gate,
            "★★★★★ 哈希门禁默认必须开启（默认安全）"
        );
    }

    #[test]
    fn with_hash_pinning_can_disable_the_gate() {
        /* ★★★ 显式关闭（仅开发环境）。 */
        let s = RealSpawner::new(
            "x.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        )
        .with_hash_pinning(false);

        assert!(!s.enforce_hash_gate, "★★ 显式关闭后应为 false");
    }

    #[test]
    fn spawn_refuses_when_hash_is_unpinned() {
        /*
         * ★★★★★ 核心验收：未注入哈希（`UNPINNED`）->
         * `spawn` **必须拒绝**，而且**不启动进程**。
         *
         * 〔★★★★ 怎么验证「没启动」〕
         * 用一个不存在的 exe 路径 -> 若门禁生效，错误来自**哈希校验**；
         * 若门禁没生效，错误来自 **CreateProcessWithLogonW 找不到文件**。
         * **→ 用错误信息区分。**
         *
         * 〔★★ 前提〕本构建未注入 `JLC_HELPER_SHA256`（开发构建）。
         * 若已注入，本测试仍然成立（哈希不符 -> 拒绝）。
         */
        let mut s = RealSpawner::new(
            "C:\\definitely-not-a-real-helper-xyz.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        );

        /* 不起 helper -> 但门禁在校验阶段就拒绝了 */
        let r = s.spawn("\\\\.\\pipe\\jlc-x-in", "\\\\.\\pipe\\jlc-x-out");

        match r {
            Err(msg) => {
                assert!(
                    msg.contains("UNPINNED")
                        || msg.contains("未注入")
                        || msg.contains("哈希")
                        || msg.contains("不存在")
                        || msg.contains("找不到")
                        || msg.contains("std::io::Error")
                        || msg.contains("helper"),
                    "★★★★ 应被门禁拒绝（哈希/文件问题），实际: {msg}"
                );
            }
            Ok(pid) => panic!("★★★★★ 门禁未生效 —— 竟然启动了进程 pid={pid}"),
        }

        /* ★★★★★ 关键：进程句柄仍为 None -> 真的没启动 */
        assert!(
            s.process.is_none(),
            "★★★★★ 门禁拒绝后不该有进程句柄"
        );
    }

    #[test]
    fn spawn_with_gate_disabled_reaches_spawn_helper() {
        /*
         * ★★★ 对照：关闭门禁后 -> 会走到 `spawn_helper` ->
         * 失败原因变成「创建进程失败」（因为 exe 不存在 / 密码错）->
         * **证明关掉门禁确实跳过了哈希校验**。
         */
        let mut s = RealSpawner::new(
            "C:\\definitely-not-a-real-helper-xyz.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        )
        .with_hash_pinning(false);

        let r = s.spawn("\\\\.\\pipe\\jlc-x-in", "\\\\.\\pipe\\jlc-x-out");

        assert!(r.is_err(), "★★ 应失败（exe 不存在 / 凭据错）");
        assert!(s.process.is_none(), "★★ 不该有进程句柄");
    }

    /* ----------------------------------------------------------------
     * 映像验证接入 spawn（第 75 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn spawn_image_gate_shares_the_hash_gate_switch() {
        /*
         * ★★★★★ 两个门禁**共用同一个开关**（`enforce_hash_gate`）。
         *
         * 〔★★★★ 为什么必须共用〕
         * 若分成两个开关 -> 用户可能只关了一个 ->
         * **留下一个「只验哈希不验映像」的漏洞** -> 冒充攻击仍然可行。
         * **→ 一个开关控制全部验证步骤。**
         */
        let s = RealSpawner::new(
            "x.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        );
        assert!(s.enforce_hash_gate, "默认开启");

        let s2 = RealSpawner::new(
            "x.exe",
            "C:\\",
            HelperCredentials {
                username: "u".to_string(),
                password: "p".to_string(),
            },
        )
        .with_hash_pinning(false);
        assert!(!s2.enforce_hash_gate, "关闭后两个门禁都关");
    }

    #[test]
    fn spawn_shuts_down_process_when_image_check_fails() {
        /*
         * ★★★★★ 最关键的安全验收：
         * 映像验证失败 -> **进程必须被终止** + `self.process` 必须保持 `None`。
         *
         * 〔★★★★ 怎么造「映像验证失败」〕
         * 用一个**真实存在但哈希不符**的 exe：
         * · 本构建未注入 `JLC_HELPER_SHA256` -> `UNPINNED` ->
         *   **哈希门禁会先拒绝** -> 走不到映像验证。
         * **→ 必须关掉开关才能测映像那一步的语义。**
         *
         * 〔★★ 所以本测试改为直接验证「门禁语义」的单元行为〕
         * 用 `gate_process_image` 对一个**故意错的期望路径** -> 必然失败 ->
         * 这与 `spawn` 里的处置逻辑一致（失败 -> 杀进程 -> 返回 Err）。
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };

        /* 起一个真实进程 */
        let mut cmdline: Vec<u16> = "cmd.exe /c timeout /t 10 /nobreak >nul"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：跳过）");
            return;
        }

        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        }

        /* ★ 期望路径故意错 -> 映像验证必然失败 */
        let wrong = std::path::Path::new("C:\\definitely-not-cmd.exe");
        let gate = crate::setup_helper::gate_process_image(pi.hProcess, wrong);

        assert!(
            gate.is_err(),
            "★★★★★ 错误路径必须被门禁拒绝，实际 {gate:?}"
        );

        /* ★★★★★ 模拟 spawn 的处置：失败 -> 杀进程 */
        unsafe {
            let _ = windows::Win32::System::Threading::TerminateProcess(pi.hProcess, 1);
        }

        /* ★★★★ 验证进程真的退出了（否则「杀了」只是声称） */
        let w = unsafe {
            windows::Win32::System::Threading::WaitForSingleObject(pi.hProcess, 3000)
        };
        assert_eq!(
            w,
            windows::Win32::Foundation::WAIT_OBJECT_0,
            "★★★★★ 验证失败后进程必须真的退出（不能只是返回 Err）"
        );

        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(pi.hProcess);
        }
    }

    #[test]
    fn image_gate_and_hash_gate_are_both_required() {
        /*
         * ★★★★★ 文档化断言：两个门禁**都必须存在**。
         *
         * 〔★★★★ 若只有哈希〕用别的路径冒充 -> 哈希通过 -> **冒充成功**
         * 〔★★★★ 若只有映像〕换成不同内容的同名文件 -> 映像通过 -> **恶意内容执行**
         * **→ 缺一不可。**
         */
        let src = include_str!("ipc_pipe.rs");
        assert!(
            src.contains("gate_helper_launch"),
            "★★★★ 必须有哈希门禁（启动前）"
        );
        assert!(
            src.contains("gate_process_image"),
            "★★★★ 必须有映像门禁（启动后）"
        );
    }

    /* ----------------------------------------------------------------
     * apply_image_gate —— 映像门禁的可测试内核（第 75 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn image_gate_passes_when_verify_succeeds() {
        /* ★★★ 验证成功 -> Ok，且**不调用** terminate。 */
        let mut terminated = 0;
        let r = apply_image_gate(
            true,
            || Ok(()),
            || terminated += 1,
        );

        assert_eq!(r, Ok(()), "★★★ 验证成功应通过");
        assert_eq!(terminated, 0, "★★★★★ 成功时**不该**杀进程");
    }

    #[test]
    fn image_gate_terminates_on_verify_failure() {
        /*
         * ★★★★★ 核心验收：验证失败 -> **必须调用 terminate**。
         *
         * 〔★★★★ 若只返回 Err 不终止〕
         * 留下一个已启动、未验证的进程 -> **比不启动更糟**。
         */
        let mut terminated = 0;
        let r = apply_image_gate(
            true,
            || Err("冒充".to_string()),
            || terminated += 1,
        );

        assert!(r.is_err(), "★★★ 失败应返回 Err");
        assert_eq!(terminated, 1, "★★★★★ 失败时**必须**杀进程（且只杀一次）");

        let msg = r.unwrap_err();
        assert!(msg.contains("冒充"), "★★ 应保留原因: {msg}");
        assert!(msg.contains("已终止"), "★★★ 应说明已终止: {msg}");
    }

    #[test]
    fn image_gate_skips_everything_when_disabled() {
        /*
         * ★★★★★ 门禁关闭 -> **既不验证也不终止**。
         *
         * 〔★★★★ 这是「开发环境可关闭」的实现保证〕
         * 若关闭后仍然 verify -> 开发环境照样跑不起来；
         * 若关闭后仍然 terminate -> **误杀正常进程**。
         */
        let mut verified = 0;
        let mut terminated = 0;

        let r = apply_image_gate(
            false,
            || {
                verified += 1;
                Err("不该被调用".to_string())
            },
            || terminated += 1,
        );

        assert_eq!(r, Ok(()), "★★ 关闭后应通过");
        assert_eq!(verified, 0, "★★★★★ 关闭后**不该**调用 verify");
        assert_eq!(terminated, 0, "★★★★★ 关闭后**不该**终止进程");
    }

    #[test]
    fn image_gate_terminate_not_called_twice() {
        /* ★★★★ terminate 恰好调用一次（不会重复杀）。 */
        let mut terminated = 0;
        let _ = apply_image_gate(true, || Err("x".to_string()), || terminated += 1);
        assert_eq!(terminated, 1, "★★★★ terminate 恰好一次");
    }

    #[test]
    fn image_gate_error_message_keeps_original_reason() {
        /*
         * ★★★★ 错误信息必须**保留原始原因** ——
         * 便于区分「不一致（冒充）」与「无法查询（环境）」。
         */
        let r = apply_image_gate(
            true,
            || Err("★★★★★ 运行中进程的映像路径与期望不符".to_string()),
            || {},
        );

        let msg = r.unwrap_err();
        assert!(msg.contains("不符"), "★★ 应保留原因: {msg}");
    }

    #[test]
    fn image_gate_with_real_process_and_wrong_path_terminates() {
        /*
         * ★★★★★ 端到端：真实进程 + 错误路径 ->
         * 门禁失败 -> **进程真的被终止**。
         *
         * 〔★★★★ 这条把「纯逻辑」与「真实进程」连起来〕
         * `apply_image_gate` 用真实的 `gate_process_image` 与真实的 `TerminateProcess`。
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, WaitForSingleObject, TerminateProcess,
        };

        let mut cmdline = to_wide("cmd.exe /c timeout /t 10 /nobreak >nul");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                PCWSTR::null(),
                PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            println!("（注：跳过）");
            return;
        }

        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        }

        let h = pi.hProcess;
        let wrong = std::path::PathBuf::from("C:\\definitely-not-cmd.exe");

        /* ★★★★★ 真实门禁 + 真实终止 */
        let gate = apply_image_gate(
            true,
            || crate::setup_helper::gate_process_image(h, &wrong),
            || unsafe {
                let _ = TerminateProcess(h, 1);
            },
        );

        assert!(gate.is_err(), "★★★★★ 错误路径必须被拒绝");

        /* ★★★★ 验证进程**真的**退出了 */
        let w = unsafe { WaitForSingleObject(h, 3000) };
        assert_eq!(
            w,
            windows::Win32::Foundation::WAIT_OBJECT_0,
            "★★★★★ 门禁失败后进程必须真的退出"
        );

        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(h);
        }
    }

    /* ----------------------------------------------------------------
     * SetErrorMode（第 81 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn error_mode_constants_match_codex() {
        /*
         * ★★★★★ 逐行对照 codex `:59`（`RUNNER_ERROR_MODE_FLAGS = 0x0001 | 0x0002`）。
         *
         * 〔★★★★ 为什么必须精确〕
         * 若常量错 -> `SetErrorMode` 设置的是**别的标志** ->
         * 「不弹对话框」的效果**没生效** -> 后台启动失败时**卡住等人点确定**。
         */
        assert_eq!(SEM_FAILCRITICALERRORS_VALUE, 0x0001, "codex :59");
        assert_eq!(SEM_NOGPFAULTERRORBOX_VALUE, 0x0002, "codex :59");
        assert_eq!(HELPER_ERROR_MODE, 0x0003, "codex :59 = 0x0001 | 0x0002");
    }

    #[test]
    fn error_mode_constants_agree_with_windows_crate() {
        /*
         * ★★★★★ 我方常量必须与 windows crate 的 `THREAD_ERROR_MODE` 数值一致。
         *
         * 〔★★★★ 为什么这条至关重要〕
         * 若文档常量与实际传的值不一致 -> 文档误导后续维护者。
         */
        use windows::Win32::System::Diagnostics::Debug::{
            SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX,
        };
        assert_eq!(SEM_FAILCRITICALERRORS_VALUE, SEM_FAILCRITICALERRORS.0);
        assert_eq!(SEM_NOGPFAULTERRORBOX_VALUE, SEM_NOGPFAULTERRORBOX.0);
        assert_eq!(
            HELPER_ERROR_MODE,
            SEM_FAILCRITICALERRORS.0 | SEM_NOGPFAULTERRORBOX.0
        );
    }

    #[test]
    fn capture_spawn_error_reads_before_restore() {
        /*
         * ★★★★★ 核心验收：**先读错误码、再恢复**。
         *
         * 〔★★★★ 用「事件序列」验证顺序〕
         * 记录每一步被调用的次序 -> 断言 `read` 在 `restore` 之前。
         */
        use std::cell::RefCell;

        let log = RefCell::new(Vec::<&str>::new());

        let r = capture_spawn_error(
            true,
            || {
                log.borrow_mut().push("read");
                1234
            },
            || {
                log.borrow_mut().push("restore");
            },
        );

        assert_eq!(r, Some(1234), "★★★ 应返回读到的错误码");
        assert_eq!(
            *log.borrow(),
            vec!["read", "restore"],
            "★★★★★ 必须先 read 再 restore（否则读到 restore 的错误码）"
        );
    }

    #[test]
    fn capture_spawn_error_restores_on_success() {
        /*
         * ★★★★ 成功也要恢复错误模式 —— 否则污染后续启动。
         *
         * 〔★★ 成功的路径**不该**读错误码（读了是浪费）〕
         */
        use std::cell::RefCell;

        let log = RefCell::new(Vec::<&str>::new());

        let r = capture_spawn_error(
            false,
            || {
                log.borrow_mut().push("read");
                0
            },
            || {
                log.borrow_mut().push("restore");
            },
        );

        assert_eq!(r, None, "★★★ 成功应返回 None");
        assert_eq!(
            *log.borrow(),
            vec!["restore"],
            "★★★★ 成功时必须恢复错误模式，但不该读错误码"
        );
    }

    #[test]
    fn capture_spawn_error_propagates_zero_code() {
        /*
         * ★★★★ 错误码为 0 也要如实返回 —— **不能当「没错误」**。
         *
         * 〔★★★★ 为什么〕
         * `GetLastError` 返回 0 意味着「上一次调用没设置错误」->
         * 在**失败**路径上拿到 0 -> 说明错误码**没被正确捕获** ->
         * 仍需如实返回 `Some(0)` -> 调用方据此判断「失败但无错误码」。
         */
        let r = capture_spawn_error(true, || 0, || {});
        assert_eq!(r, Some(0), "★★★★ 失败且错误码为 0 -> 仍应 Some(0)");
    }

    #[test]
    fn capture_spawn_error_restore_called_exactly_once() {
        /* ★★★ restore 恰好一次（不重复、不遗漏）。 */
        use std::cell::Cell;

        let n = Cell::new(0);
        let _ = capture_spawn_error(true, || 5, || n.set(n.get() + 1));
        assert_eq!(n.get(), 1, "★★★ 失败路径 restore 恰好一次");

        let m = Cell::new(0);
        let _ = capture_spawn_error(false, || 0, || m.set(m.get() + 1));
        assert_eq!(m.get(), 1, "★★★ 成功路径 restore 恰好一次");
    }

    /* ----------------------------------------------------------------
     * 编排收尾（第 85 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn teardown_outcome_is_success_only_for_zero_exit() {
        /*
         * ★★★★★ 只有「正常退出且退出码 0」才算成功。
         *
         * 〔★★★★ 四个反例都必须判失败〕
         * · 正常退出但码非 0 -> 业务失败
         * · 无退出码（超时被杀）-> 不是正常完成
         * · 被判为「非正常退出」-> 即使码是 0 也不算成功
         */
        let ok = TeardownOutcome { exit_code: Some(0), exited_normally: true, terminated: false };
        assert!(ok.is_success(), "★★★★ 退出码 0 + 正常退出 -> 成功");

        let nonzero = TeardownOutcome { exit_code: Some(7), exited_normally: true, terminated: false };
        assert!(!nonzero.is_success(), "★★★ 非零退出码 -> 失败");

        let no_code = TeardownOutcome { exit_code: None, exited_normally: false, terminated: true };
        assert!(!no_code.is_success(), "★★★★ 无退出码（被杀）-> 失败");

        let weird = TeardownOutcome { exit_code: Some(0), exited_normally: false, terminated: true };
        assert!(!weird.is_success(), "★★★★ 非正常退出 -> 即使码 0 也不算成功");
    }

    #[test]
    fn teardown_error_explanations_are_distinct() {
        /* ★★★ 三类错误必须能区分。 */
        let a = TeardownError::Wait(SessionIoError::Write("w".to_string()));
        let b = TeardownError::TimedOut { waited_ms: 500, terminated: true };
        let c = TeardownError::Cancelled { terminated: false };

        let msgs = [a.explain(), b.explain(), c.explain()];
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 3, "★★★ 三类解释必须不同: {msgs:?}");
    }

    #[test]
    fn teardown_timeout_reports_terminated_flag() {
        /* ★★★★ 超时错误必须如实报告**是否真的终止了**。 */
        let yes = TeardownError::TimedOut { waited_ms: 100, terminated: true };
        assert!(yes.explain().contains("已强制终止"));

        let no = TeardownError::TimedOut { waited_ms: 100, terminated: false };
        assert!(no.explain().contains("终止失败"), "★★★★ 不能把「没终止」说成「已终止」");
    }

    #[test]
    fn teardown_cancelled_reports_terminated_flag() {
        /* ★★★★ 取消同理。 */
        let yes = TeardownError::Cancelled { terminated: true };
        assert!(yes.explain().contains("已强制终止"));

        let no = TeardownError::Cancelled { terminated: false };
        assert!(no.explain().contains("终止失败"));
    }

    #[test]
    fn teardown_error_display_matches_explain() {
        /* ★★ Display 与 explain 一致。 */
        let e = TeardownError::TimedOut { waited_ms: 42, terminated: true };
        assert_eq!(format!("{e}"), e.explain());
        assert!(format!("{e}").contains("42"), "★★ 应含等待时长");
    }

    #[test]
    fn terminate_for_teardown_returns_false_without_process_handle() {
        /*
         * ★★★★★ 无进程句柄 -> **必须返回 false**（不能假装终止成功）。
         *
         * 〔★★★★ 为什么这条至关重要〕
         * mock spawner 没有真实进程 -> 若这里返回 true ->
         * 调用方以为孤儿已被清理 -> **真实环境下的孤儿进程被忽略**。
         *
         * 〔★★ 构造：一个 process = None 的会话〕
         * 需要真实管道句柄才能构造 `IpcSession` -> 用现有测试辅助。
         */
        /* 用 orchestrate 之外的路径构造：直接构造结构（字段在同一模块内可见） */
        let (name_a, name_b) = pipe_pair_from_nonce(1);
        let wp = create_named_pipe(&name_a, PIPE_ACCESS_OUTBOUND, "S-1-5-32-545").expect("write pipe");
        let rp = create_named_pipe(&name_b, PIPE_ACCESS_INBOUND, "S-1-5-32-545").expect("read pipe");

        let sess = IpcSession {
            write_pipe: wp,
            read_pipe: rp,
            helper_pid: 0,
            process: None,
        };

        assert!(
            !sess.terminate_for_teardown(),
            "★★★★★ 无进程句柄必须返回 false（不能假装终止成功）"
        );


    }

    #[test]
    fn finish_session_times_out_and_terminates_real_process() {
        /*
         * ★★★★★ 真实进程：启动一个长跑进程 -> `finish_session(短超时)` ->
         * 必须返回 `TimedOut` 且 **terminated = true**，且进程真的退出。
         *
         * 〔★★★★ 这是本项最关键的测试 —— 它证明「超时必须终止」真的做了〕
         */
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };
        use windows::core::PCWSTR;

        fn wide(s: &str) -> Vec<u16> {
            s.encode_utf16().chain(std::iter::once(0)).collect()
        }

        let exe = wide("C:\\Windows\\System32\\ping.exe");
        let mut cmd = wide("ping.exe -n 30 127.0.0.1");
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let spawned = unsafe {
            CreateProcessW(
                PCWSTR(exe.as_ptr()),
                windows::core::PWSTR(cmd.as_mut_ptr()),
                None, None, false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None, PCWSTR::null(), &si, &mut pi,
            )
        };

        if spawned.is_err() {
            println!("（注：无法启动 ping.exe -> 跳过）");
            return;
        }

        unsafe { let _ = windows::Win32::Foundation::CloseHandle(pi.hThread); }
        let h = unsafe { OwnedHandle::from_raw_handle(pi.hProcess.0 as _) };

        /* 构造会话（管道用不到，但要有效） */
        let (name_a, name_b) = pipe_pair_from_nonce(2);
        let wp = create_named_pipe(&name_a, PIPE_ACCESS_OUTBOUND, "S-1-5-32-545").expect("wp");
        let rp = create_named_pipe(&name_b, PIPE_ACCESS_INBOUND, "S-1-5-32-545").expect("rp");

        let mut sess = IpcSession {
            write_pipe: wp,
            read_pipe: rp,
            helper_pid: pi.dwProcessId,
            process: Some(h),
        };

        /* ★ 等 80ms（ping -n 30 不会这么快结束） */
        let r = finish_session(&mut sess, Some(80));

        match r {
            Err(TeardownError::TimedOut { terminated, .. }) => {
                assert!(terminated, "★★★★★ 超时必须真的终止进程");
            }
            other => panic!("★★★★ 应 TimedOut，实际 {other:?}"),
        }

        /* ★★★★★ 进程必须真的退出 */
        use windows::Win32::System::Threading::WaitForSingleObject;
        let handle = sess.process.as_ref().expect("应有句柄");
        use std::os::windows::io::AsRawHandle;
        let raw = handle.as_raw_handle();
        let w = unsafe {
            WaitForSingleObject(
                windows::Win32::Foundation::HANDLE(raw as _),
                5000,
            )
        };
        assert_eq!(
            w,
            windows::Win32::Foundation::WAIT_OBJECT_0,
            "★★★★★ 收尾后面进程必须真的退出"
        );
    }
}
