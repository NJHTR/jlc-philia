//! G7：卸载/安装的**真实前置条件**（提权检测 + 安装锁 + COM 初始化）。
//!
//! 〔本模块补的是什么缺口〕
//! U1 的 `prepare` 与 `finish` 都需要：
//! 1. **确认已提权**（删账号/改网络需要管理员）
//! 2. **持有安装锁**（序列化 setup 与 uninstall，避免并发改账号）
//! 3. **COM 已初始化**（防火墙规则走 COM API）
//!
//! 之前这三点全部缺失 → 真实卸载**无法开始**。
//!
//! 〔源码依据（逐行对照）〕
//! codex：
//! · `setup.rs:507`（**`is_elevated`** → `AllocateAndInitializeSid` + `CheckTokenMembership`）
//! · `setup_mutex.rs:44`（**`acquire_sandbox_setup_lock`**）
//! · `setup_mutex.rs:45`（SDDL `D:P(A;;GA;;;SY)(A;;GA;;;BA)`）
//! · `setup_mutex.rs:63`（`Global\CodexSandboxSetup`）
//! · `setup_mutex.rs:76`（**`WAIT_ABANDONED` 也算成功**）
//! · `uninstall_windows.rs:23-26`（`ensure!(is_elevated())`）
//! · `uninstall_windows.rs:27`（`acquire_sandbox_setup_lock(5_000)`）
//! · `uninstall_windows.rs:31`（`CoInitializeEx(None, COINIT_MULTITHREADED)`）
//! · `uninstall_windows.rs:39`（`CoUninitialize()`）
//! · `firewall.rs:69-78`（**`RPC_E_CHANGED_MODE` 不算失败**）

use std::marker::PhantomData;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    GetLastError, BOOL, HANDLE, HLOCAL, LocalFree, RPC_E_CHANGED_MODE, WAIT_ABANDONED,
    WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
use windows::Win32::Security::{
    AllocateAndInitializeSid, CheckTokenMembership, FreeSid, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_ATTRIBUTES, SECURITY_NT_AUTHORITY,
};
/*
 * ★★★ 这两个 RID 常量在 `System::SystemServices`（**不是** `Security`）：
 * `SECURITY_BUILTIN_DOMAIN_RID: i32 = 32`
 * `DOMAIN_ALIAS_RID_ADMINS: i32 = 544`
 * → 编译错误实测发现（第一次写在 `Security` 下 → 找不到）。
 */
use windows::Win32::System::SystemServices::{DOMAIN_ALIAS_RID_ADMINS, SECURITY_BUILTIN_DOMAIN_RID};
use windows::Win32::System::Com::{
    CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};

/* ────────────────────────────────────────────────────────────
 * 一、★★★★★ 提权检测（照 codex `setup.rs:507`）
 * ──────────────────────────────────────────────────────────── */

/// 当前进程是否以**管理员权限**运行。
///
/// 来源：codex `setup.rs:507`（`is_elevated`）
///
/// # ★★★ 为什么用「检查是否在 Administrators 组」而不是别的办法
///
/// Windows 上「是否提权」有三种常见判法：
///
/// | 判法 | 问题 |
/// |---|---|
/// | `IsUserAnAdmin()` | **已废弃**（MSDN 明确不推荐） |
/// | 读 token 的 `TokenElevation` | 需要 `OpenProcessToken` + `GetTokenInformation`（更繁琐） |
/// | **`CheckTokenMembership(Administrators)`** | **codex 的做法，语义最直接** |
///
/// 〔★★ `CheckTokenMembership` 为什么比 `TokenElevation` 更合适〕
/// `TokenElevation` 只看「这个 token 是提权的吗」；
/// `CheckTokenMembership` 看「**当前有效 token 是否属于 Administrators**」——
/// 后者在 UAC 场景下更准确（提权后的 token 才属于 Administrators）。
///
/// # ★★★★ 本函数**不需要提权**（只是检查自己）
/// → 可以真实执行并断言。
pub fn is_elevated() -> Result<bool, String> {
    unsafe {
        /* ① 构造 Administrators 组 SID */
        let mut admins_sid: PSID = PSID::default();

        /*
         * 〔参数含义〕
         * · `&SECURITY_NT_AUTHORITY` —— SID 的权威机构
         * · `2` —— 后续子授权个数（RID 个数）
         * · `SECURITY_BUILTIN_DOMAIN_RID`（32）—— 内置域
         * · `DOMAIN_ALIAS_RID_ADMINS`（544）—— Administrators
         * → 得到 `S-1-5-32-544`
         */
        let ok = AllocateAndInitializeSid(
            &SECURITY_NT_AUTHORITY,
            2,
            SECURITY_BUILTIN_DOMAIN_RID as u32,
            DOMAIN_ALIAS_RID_ADMINS as u32,
            0,
            0,
            0,
            0,
            0,
            0,
            &mut admins_sid,
        );

        if ok.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!(
                "AllocateAndInitializeSid(Administrators) 失败: Win32 {}",
                e.0
            ));
        }

        /* ② 检查当前 token 是否属于该组 */
        let mut is_member: BOOL = BOOL(0);
        let check = CheckTokenMembership(
            /* TokenHandle */ HANDLE::default(),
            admins_sid,
            &mut is_member,
        );

        /* ③ ★ 必须释放 SID（照 codex `:535`） */
        let _ = FreeSid(admins_sid);

        if check.is_err() {
            let e = unsafe { GetLastError() };
            return Err(format!(
                "CheckTokenMembership(Administrators) 失败: Win32 {}",
                e.0
            ));
        }

        Ok(is_member.as_bool())
    }
}

/// 提权检测的结果（便于报告）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ElevationStatus {
    /// 已提权。
    Elevated,
    /// 未提权。
    NotElevated,
    /// 检测本身失败（不是「未提权」，是「查不了」）。
    Unknown { reason: String },
}

impl ElevationStatus {
    /// 是否确认已提权。
    pub fn is_elevated(&self) -> bool {
        matches!(self, Self::Elevated)
    }

    /// 是否确认未提权。
    pub fn is_not_elevated(&self) -> bool {
        matches!(self, Self::NotElevated)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Elevated => "已以管理员权限运行".to_string(),
            Self::NotElevated => {
                "★★ 未以管理员权限运行 —— 卸载需要管理员权限（要删账号/改网络规则）".to_string()
            }
            Self::Unknown { reason } => {
                format!("★★★ 无法确定提权状态: {reason}（拒绝继续，避免半途失败）")
            }
        }
    }
}

/// ★ 检测提权状态（不报错，返回三态）。
///
/// 〔为什么提供三态版本〕
/// `is_elevated()` 返回 `Result<bool>` ——
/// 但调用方往往只想问「**确定**提权了吗」→
/// 「查不了」和「未提权」都应该**阻止卸载**，但错误信息不同。
pub fn elevation_status() -> ElevationStatus {
    match is_elevated() {
        Ok(true) => ElevationStatus::Elevated,
        Ok(false) => ElevationStatus::NotElevated,
        Err(reason) => ElevationStatus::Unknown { reason },
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★★★ 安装锁（照 codex `setup_mutex.rs:44`）
 * ──────────────────────────────────────────────────────────── */

/// 安装锁的 SDDL。
///
/// 来源：codex `setup_mutex.rs:45`
///
/// 〔★★★ 为什么必须是 D:P + 只有 SYSTEM/BA〕
/// 这个 mutex 是 `Global\` 命名空间的 →
/// **所有用户/会话都能看到它** →
/// 若授予 Everyone → **普通用户可以抢锁** → 阻塞安装。
/// → 只授 SYSTEM 与 Administrators。
pub const SETUP_MUTEX_SDDL: &str = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";

/// 安装锁的名字。
///
/// 来源：codex `setup_mutex.rs:63`（`Global\CodexSandboxSetup`）
///
/// 〔★ 我方用**自己的名字**（不是 `CodexSandboxSetup`）〕
/// 避免与 codex 互相阻塞。
pub const SETUP_MUTEX_NAME: &str = r"Global\JlcSandboxSetup";

/// 机器范围的安装锁。
///
/// 来源：codex `setup_mutex.rs:30`（`SandboxSetupLock`）
///
/// # ★★★ 两个关键设计
///
/// **① `#[must_use]`** —— 拿到锁必须持有到改完为止，
/// 若「拿到就丢」→ 锁形同虚设。
///
/// **② `PhantomData<*mut ()>`** —— 让 `SandboxSetupLock` **不是 `Send`**。
///
/// 〔为什么必须让锁绑定线程〕
/// Win32 mutex **属于获取它的线程** ——
/// 若把 guard 移到另一个线程再 Drop →
/// `ReleaseMutex` 会失败（`ERROR_NOT_OWNER`）→ **锁永久泄漏**。
/// **→ 用 `PhantomData<*mut ()>` 让它在编译期就不能跨线程。**
#[must_use = "持有的锁必须在改完账号/网络之后才释放"]
pub struct SandboxSetupLock {
    handle: OwnedHandle,
    /// 让本类型**不是 `Send`**（见上）。
    _thread_bound: PhantomData<*mut ()>,
}

impl SandboxSetupLock {
    /// 锁的原始句柄（诊断用）。
    pub fn raw(&self) -> HANDLE {
        unsafe { HANDLE(self.handle.as_raw_handle() as *mut std::ffi::c_void) }
    }
}

impl Drop for SandboxSetupLock {
    /// 释放锁（照 codex `setup_mutex.rs:35`）。
    ///
    /// 〔★ 与 `panic = "abort"` 的交互〕
    /// 本项目 `panic = "abort"` → panic 时 **Drop 不执行** →
    /// mutex 不会 `ReleaseMutex` → 但**线程退出时内核会回收**（mutex 变成 `WAIT_ABANDONED`）→
    /// 下一个持有者会看到 `WAIT_ABANDONED` 并**视为成功**（照 codex）→ **不会死锁**。
    fn drop(&mut self) {
        unsafe {
            let _ = ReleaseMutex(HANDLE(self.handle.as_raw_handle() as *mut std::ffi::c_void));
        }
    }
}

/// 安装/卸载时的锁获取结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LockStatus {
    /// 正常获取。
    Acquired,
    /// ★ 上一个持有者崩溃（`WAIT_ABANDONED`）—— 仍算成功。
    AcquiredAfterAbandon,
    /// 超时。
    TimedOut { waited_ms: u32 },
}

/// 获取机器范围的安装锁。
///
/// 来源：codex `setup_mutex.rs:44`（`acquire_sandbox_setup_lock`）
///
/// # 参数
/// - `timeout_ms`：等待上限。codex 在卸载时用 **5000**；setup 用 `INFINITE`。
///
/// # ★★★ 为什么超时后要报错（而不是继续）
/// 另一个 setup/uninstall 正在改账号 →
/// 我方若并发改 → **两者的回滚逻辑互相破坏** → 账号状态可能永久错乱。
pub fn acquire_sandbox_setup_lock(timeout_ms: u32) -> Result<(SandboxSetupLock, LockStatus), String> {
    /* ① 构造 mutex 的 security descriptor（照 codex `:45-57`） */
    let sddl_wide = to_wide(SETUP_MUTEX_SDDL);

    let mut descriptor = PSECURITY_DESCRIPTOR::default();

    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_wide.as_ptr()),
            /* sddl revision */ 1,
            &mut descriptor,
            /* securitydescriptorsize */ None,
        )
    };

    if ok.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "ConvertStringSecurityDescriptorToSecurityDescriptorW 失败: Win32 {}",
            e.0
        ));
    }

    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: BOOL(0),
    };

    /* ② 创建/打开 mutex（照 codex `:63-66`） */
    let name_wide = to_wide(SETUP_MUTEX_NAME);

    let raw_handle = unsafe {
        CreateMutexW(
            Some(&attributes),
            /* binitialowner */ false,
            PCWSTR(name_wide.as_ptr()),
        )
    };

    /* ③ ★ 无论成功失败都要释放 descriptor（照 codex `:72`） */
    unsafe {
        let _ = LocalFree(HLOCAL(descriptor.0));
    }

    let raw_handle = match raw_handle {
        Ok(h) => h,
        Err(e) => {
            return Err(format!("CreateMutexW({SETUP_MUTEX_NAME}) 失败: {e}"));
        }
    };

    let handle = unsafe { OwnedHandle::from_raw_handle(raw_handle.0 as _) };

    /* ④ 等待（照 codex `:74-82`） */
    let wait = unsafe {
        WaitForSingleObject(
            HANDLE(handle.as_raw_handle() as *mut std::ffi::c_void),
            timeout_ms,
        )
    };

    /*
     * ★★★ `WAIT_ABANDONED` 也算成功（照 codex `:76`）
     *
     * 〔为什么〕上一个持有者崩溃了 → mutex 被内核标记为 abandoned →
     * 但**锁本身是可用的**（已归我方）。
     * 若把它当失败 → **一个崩溃的 setup 会永久阻塞所有后续安装**。
     */
    let status = if wait == WAIT_OBJECT_0 {
        LockStatus::Acquired
    } else if wait == WAIT_ABANDONED {
        LockStatus::AcquiredAfterAbandon
    } else if wait == WAIT_TIMEOUT {
        return Err(format!(
            "等待安装锁超时（{timeout_ms} ms）—— 另一个安装/卸载正在进行"
        ));
    } else {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "WaitForSingleObject(安装锁) 失败: Win32 {}",
            e.0
        ));
    };

    Ok((
        SandboxSetupLock {
            handle,
            _thread_bound: PhantomData,
        },
        status,
    ))
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ COM 初始化（照 codex `firewall.rs:69`）
 * ──────────────────────────────────────────────────────────── */

/// COM 的线程模型。
///
/// 来源：codex `firewall.rs:69`（`COINIT_APARTMENTTHREADED`）/
///       `uninstall_windows.rs:31`（`COINIT_MULTITHREADED`）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComApartment {
    /// 单线程套间（STA）—— 防火墙 COM 用这个。
    ApartmentThreaded,
    /// 多线程套间（MTA）—— 卸载入口用这个。
    MultiThreaded,
}

/// 已初始化的 COM 守卫（Drop 时 `CoUninitialize`）。
///
/// 来源：codex `firewall.rs:63`（`FirewallComApartment`）
///
/// # ★★★ 为什么要有这个守卫（而不是直接调 `CoInitializeEx`）
/// 每次**成功的** `CoInitializeEx` 都必须配对一次 `CoUninitialize` ——
/// 否则 COM 库的引用计数会泄漏。
/// → RAII 保证配对（成功才 Drop 释放）。
///
/// # ★★ 「已经初始化过」的情况怎么办
/// 见 [`ComGuard::initialize`] 的 `RPC_E_CHANGED_MODE` 处理。
#[must_use = "COM 守卫必须在用完后才 Drop（否则提前 CoUninitialize）"]
pub struct ComGuard {
    /// 我方是否**真的**初始化了（决定 Drop 是否 `CoUninitialize`）。
    ///
    /// 〔★ 为什么需要这个字段〕
    /// `CoInitializeEx` 可能返回 `S_FALSE`（本线程已初始化过，**不需要再 Uninitialize**）
    /// 或 `RPC_E_CHANGED_MODE`（已在**另一个**套间 → 我方**没有**初始化成功 → 也不能 Uninitialize）。
    /// **→ 只有 `hr.is_ok() && hr != S_FALSE` 时才需要 Drop 时释放。**
    owns_reference: bool,
}

impl ComGuard {
    /// 初始化 COM。
    ///
    /// 来源：codex `firewall.rs:69-78`
    ///
    /// # ★★★★★ `RPC_E_CHANGED_MODE` 的处理（照 codex `:70`）
    ///
    /// ```rust
    /// let hr = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    /// if hr.is_err() && hr != RPC_E_CHANGED_MODE {
    ///     return Err(...);
    /// }
    /// ```
    ///
    /// 〔为什么 `RPC_E_CHANGED_MODE` 不算失败〕
    /// 本线程**已经**以**另一个**套间初始化过 COM →
    /// 我方的这次调用没成功，但**COM 是可用的**（只是套间不同）。
    /// 若把它当失败 → **在已初始化的线程上做防火墙操作会无故失败**。
    ///
    /// 〔★★ 但要区分 `S_FALSE`〕
    /// `S_FALSE`（`hr.is_ok() == true` 但值为 1）表示「本线程**已**以**同一**套间初始化」→
    /// 这时**引用计数增加了一次**？**不是** —— `CoInitializeEx` 对同套间重复调用返回 `S_FALSE`
    /// 且**不再增加引用计数** → 我方**不能** `CoUninitialize`。
    /// **→ 所以 `owns_reference` 只在 `hr.is_ok() && hr.0 == 0`（S_OK）时为 true。**
    pub fn initialize(apartment: ComApartment) -> Result<Self, String> {
        let flags = match apartment {
            ComApartment::ApartmentThreaded => COINIT_APARTMENTTHREADED,
            ComApartment::MultiThreaded => COINIT_MULTITHREADED,
        };

        let hr = unsafe { CoInitializeEx(None, flags) };


        if hr.is_err() && hr != RPC_E_CHANGED_MODE {
            /* ★ 真正的失败 */
            return Err(format!("CoInitializeEx 失败: {hr:?}"));
        }

        /*
         * ★★ 只有 S_OK（值为 0）才真正「拥有」一次引用：
         * · S_OK（0）→ 我方初始化成功 → Drop 时 Uninitialize
         * · S_FALSE（1）→ 本线程已同套间初始化 → **不拥有**
         * · RPC_E_CHANGED_MODE → 已异套间初始化 → **不拥有**
         */
        let owns_reference = hr.is_ok() && hr.0 == 0;

        Ok(Self { owns_reference })
    }

    /// 本次初始化是否真的「拥有」引用。
    pub fn owns_reference(&self) -> bool {
        self.owns_reference
    }
}

/// ★ 手动实现 `Debug`（不派生 —— 派生会要求所有字段 `Debug`）。
impl std::fmt::Debug for ComGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ComGuard")
            .field("owns_reference", &self.owns_reference)
            .finish()
    }
}

impl Drop for ComGuard {
    /// 释放 COM（照 codex `uninstall_windows.rs:39`）。
    ///
    /// 〔★ 只在「真的拥有引用」时调用〕
    /// 否则会减少别人（同线程其它代码）的引用计数 → **COM 提前卸载 → 崩溃**。
    fn drop(&mut self) {
        if self.owns_reference {
            unsafe {
                CoUninitialize();
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★★★ 前置条件检查（组合）
 * ──────────────────────────────────────────────────────────── */

/// 卸载/安装的**全部前置条件**。
///
/// 〔为什么组合起来〕
/// 分开检查会让调用方**忘掉某一项** ——
/// 例如忘检提权 → 删账号失败在中途 → 半完成状态。
/// **→ 提供一个「全检」入口。**
/*
 * ★★ 没有 derive(Debug/Clone/Eq)：
 * 内含 `SandboxSetupLock` 与 `ComGuard` —— 两者都是 **RAII 独占资源**：
 * · 不能 `Clone`（克隆会让两个守卫都尝试释放同一个锁/COM 引用）
 * 不能比较相等
 * **→ 只能 move，不能复制。这是正确的资源语义。**
 */
pub struct Preconditions {
    pub elevation: ElevationStatus,
    /// 锁（持有到改完为止）。
    lock: Option<SandboxSetupLock>,
    pub lock_status: Option<LockStatus>,
    /// COM 守卫。
    com: Option<ComGuard>,
}

impl Preconditions {
    /// ★★★★★ 检查并获取全部前置条件。
    ///
    /// # 顺序（★ 为什么是这个顺序）
    /// 1. **提权检测**（不需要锁，最快失败）
    /// 2. **抓锁**（一旦抓锁，别的 setup 就进不来）
    /// 3. **COM 初始化**（最轻，但需要持有锁后再做 —— 因为防火墙规则要在锁内改）
    ///
    /// 〔★★ 为什么「提权检测」在抓锁之前〕
    /// 未提权时抓锁会**成功**（mutex 创建不需要管理员，只是 DACL 限制访问）……
    /// 但等一下 —— SDDL 是 `D:P(A;;GA;;;SY)(A;;GA;;;BA)` →
    /// **未提权的进程连打开这个 mutex 都会被拒**！
    /// 〔所以〕未提权时 `acquire_sandbox_setup_lock` 会返回 `CreateMutexW` 的错误 →
    /// 报错信息不如「未提权」清晰。
    /// **→ 先检提权，给出清晰错误。**
    pub fn acquire(timeout_ms: u32, apartment: ComApartment) -> Result<Self, String> {
        /* ① 提权检测 */
        let elevation = elevation_status();

        if !elevation.is_elevated() {
            return Err(elevation.explain());
        }

        /* ② 抓锁 */
        let (lock, lock_status) = acquire_sandbox_setup_lock(timeout_ms)?;

        /* ③ COM 初始化 */
        let com = ComGuard::initialize(apartment)?;

        Ok(Self {
            elevation,
            lock: Some(lock),
            lock_status: Some(lock_status),
            com: Some(com),
        })
    }

    /// 是否持有锁。
    pub fn holds_lock(&self) -> bool {
        self.lock.is_some()
    }

    /// 是否已初始化 COM。
    pub fn has_com(&self) -> bool {
        self.com.is_some()
    }

    /// COM 是否真的「拥有引用」。
    pub fn com_owns_reference(&self) -> bool {
        self.com.as_ref().map(|c| c.owns_reference()).unwrap_or(false)
    }
}

/// ★ 手动实现 `Debug` —— **只打印可读字段**，不碰 RAII 句柄。
///
/// 〔为什么不派生〕派生会要求 `SandboxSetupLock` / `ComGuard` 都实现 `Debug`，
/// 而它们持有裸句柄 → 打印出来意义不大且可能泄露细节。
impl std::fmt::Debug for Preconditions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Preconditions")
            .field("elevation", &self.elevation)
            .field("lock_status", &self.lock_status)
            .field("holds_lock", &self.holds_lock())
            .field("has_com", &self.has_com())
            .field("com_owns_reference", &self.com_owns_reference())
            .finish()
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/* 未使用 import 防警告 */
#[allow(unused_imports)]
use windows::Win32::Security::SID_IDENTIFIER_AUTHORITY as _SIA;

#[cfg(test)]
mod tests {
    use super::*;

    /* ── ★★★ 纯逻辑部分 ── */

    #[test]
    fn setup_mutex_sddl_is_protected() {
        /*
         * ★★★★★ 这个 SDDL 是**安全属性**：
         * 必须是 D:P（保护 DACL，不继承）+ 只授 SYSTEM/BA。
         *
         * 〔为什么〕`Global\` mutex 所有用户可见 →
         * 若授 Everyone → **普通用户能抢锁** → 阻塞安装。
         */
        assert!(SETUP_MUTEX_SDDL.starts_with("D:P"));
        assert!(SETUP_MUTEX_SDDL.contains("(A;;GA;;;SY)"));
        assert!(SETUP_MUTEX_SDDL.contains("(A;;GA;;;BA)"));
        /* ★ 必须不含 Everyone */
        assert!(
            !SETUP_MUTEX_SDDL.contains("WD"),
            "★★★★★ 不该授 Everyone: {SETUP_MUTEX_SDDL}"
        );
    }

    #[test]
    fn setup_mutex_name_is_global_and_not_codex() {
        /*
         * ★★★ 必须是 Global\ 前缀（跨会话互斥）。
         * ★★ 必须**不是** codex 的名字（避免互相阻塞）。
         */
        assert!(
            SETUP_MUTEX_NAME.starts_with(r"Global\"),
            "★★ 必须在全局命名空间"
        );
        assert!(
            !SETUP_MUTEX_NAME.contains("Codex"),
            "★★ 不该用 codex 的名字（会互相阻塞）"
        );
        assert!(SETUP_MUTEX_NAME.contains("Jlc"), "★ 应带我方标识");
    }

    #[test]
    fn elevation_status_explanations_differ() {
        let a = ElevationStatus::Elevated;
        let b = ElevationStatus::NotElevated;
        let c = ElevationStatus::Unknown {
            reason: "x".to_string(),
        };

        assert!(a.is_elevated());
        assert!(!a.is_not_elevated());

        assert!(b.is_not_elevated());
        assert!(!b.is_elevated());

        assert!(!c.is_elevated());
        assert!(!c.is_not_elevated());

        assert_ne!(a.explain(), b.explain());
        assert_ne!(b.explain(), c.explain());
    }

    #[test]
    fn not_elevated_explanation_mentions_admin() {
        /* ★★ 错误信息必须说清「需要管理员」。 */
        let e = ElevationStatus::NotElevated.explain();
        assert!(e.contains("管理员"), "★★ 应提到管理员: {e}");
        assert!(e.contains("卸载"), "★ 应说明是卸载需要: {e}");
    }

    #[test]
    fn unknown_explanation_admits_it_cannot_proceed() {
        /* ★★★ 「查不了」必须拒绝继续（不是当成未提权，也不是当成提权）。 */
        let e = ElevationStatus::Unknown {
            reason: "boom".to_string(),
        }
        .explain();
        assert!(e.contains("无法确定"), "★★ 应说明无法确定: {e}");
        assert!(e.contains("拒绝继续"), "★★★ 应说明拒绝继续: {e}");
    }

    #[test]
    fn lock_status_variants_differ() {
        /* ★★ 三种状态必须可区分。 */
        let a = LockStatus::Acquired;
        let b = LockStatus::AcquiredAfterAbandon;
        let c = LockStatus::TimedOut { waited_ms: 5000 };
        assert_ne!(a, b);
        assert_ne!(b, c);
    }

    /* ── ★★★★★ 真实系统调用 ── */

    #[test]
    fn is_elevated_runs_without_panic() {
        /*
         * ★★★★★ 真实执行：检查提权状态。
         *
         * 〔★ 断言什么〕
         * 不断言具体值（取决于当前进程是否提权），
         * 只断言「调用成功」——
         * 因为 `is_elevated` **本身不需要提权**（只是检查自己）。
         */
        let r = is_elevated();
        assert!(
            r.is_ok(),
            "★★★★★ is_elevated 不该失败（它不需要提权）: {r:?}"
        );
    }

    #[test]
    fn elevation_status_is_consistent_with_is_elevated() {
        /*
         * ★★★ 两个 API 必须一致。
         */
        let b = is_elevated().expect("应成功");
        let s = elevation_status();

        if b {
            assert_eq!(s, ElevationStatus::Elevated);
        } else {
            assert_eq!(s, ElevationStatus::NotElevated);
        }
    }

    #[test]
    fn elevation_result_is_stable_across_calls() {
        /*
         * ★★★ 连续两次调用必须一致（提权状态在一个进程里不会变）。
         */
        let a = is_elevated().expect("第一次");
        let b = is_elevated().expect("第二次");
        assert_eq!(a, b, "★★ 提权状态不该变");
    }

    #[test]
    fn com_initialize_and_uninitialize() {
        /*
         * ★★★★★ 真实执行：COM 初始化。
         *
         * 〔★ 本线程可能已初始化过〕
         * 测试框架可能已初始化 COM → 返回 S_FALSE / RPC_E_CHANGED_MODE。
         * → 无论哪种，都**不该失败**（除了真正的错误）。
         */
        let g = ComGuard::initialize(ComApartment::MultiThreaded);
        assert!(
            g.is_ok(),
            "★★★★ CoInitializeEx 不该失败（已初始化是可接受的）: {g:?}"
        );
        /* Drop 时自动 Uninitialize（若拥有引用） */
    }

    #[test]
    fn com_guard_owns_reference_semantics() {
        /*
         * ★★★ 验证「是否拥有引用」的语义：
         * · 第一次成功初始化 → owns_reference = true
         * · 但若测试框架已初始化 → false
         * → 只断言「不 panic」与「值合理」。
         */
        let g = ComGuard::initialize(ComApartment::MultiThreaded).expect("初始化");
        /* 无论是 true 还是 false 都合法（取决于环境） */
        let _ = g.owns_reference();
    }

    #[test]
    fn com_apartment_variants_differ() {
        /* ★★ 两种套间必须可区分。 */
        assert_ne!(
            ComApartment::ApartmentThreaded,
            ComApartment::MultiThreaded
        );
    }

    /* ── ★★★ 前置条件组合 ── */

    /// ★★★ 独立判断「当前是否提权」—— **不复用被测函数**。
    ///
    /// 〔★★★★★ 为什么必须独立〕
    /// 破坏验证场景⑧ 暴露的缺陷：
    /// `preconditions_fails_without_elevation` 原来用
    /// `if is_elevated().unwrap_or(false) { return; }` 决定是否跳过 ——
    /// **用被测函数自己当跳过条件** →
    /// 一旦 `is_elevated` 被破坏成恒 true → 测试跳过 → **抓不到**。
    ///
    /// 〔★ 这是「自举悖论」在测试里的形态〕
    /// 被测对象同时充当「被测目标」与「测试前提」→ 破坏会让前提偏移。
    ///
    /// 〔修法〕本函数**直接调 Win32**，不复用 `is_elevated` 的任何代码。
    fn probe_elevated_independently() -> bool {
        unsafe {
            let mut sid: PSID = PSID::default();
            let ok = AllocateAndInitializeSid(
                &SECURITY_NT_AUTHORITY,
                2,
                SECURITY_BUILTIN_DOMAIN_RID as u32,
                DOMAIN_ALIAS_RID_ADMINS as u32,
                0, 0, 0, 0, 0, 0,
                &mut sid,
            );
            if ok.is_err() {
                return false;
            }
            let mut member: BOOL = BOOL(0);
            let check = CheckTokenMembership(HANDLE::default(), sid, &mut member);
            let _ = FreeSid(sid);
            check.is_ok() && member.as_bool()
        }
    }

    #[test]
    fn preconditions_fails_without_elevation() {
        /*
         * ★★★★★ 关键验收：未提权时 `Preconditions::acquire` 必须**明确拒绝**。
         *
         * 〔★★★ 跳过条件用独立探针（不是被测函数）〕
         * 见 `probe_elevated_independently` 的说明。
         */
        if probe_elevated_independently() {
            return; /* 环境已提权 → 无法测未提权分支 */
        }

        let r = Preconditions::acquire(1_000, ComApartment::MultiThreaded);
        assert!(r.is_err(), "★★★★★ 未提权必须拒绝");

        let msg = r.unwrap_err();
        assert!(
            msg.contains("管理员"),
            "★★ 错误应说明需要管理员: {msg}"
        );
    }

    #[test]
    fn preconditions_acquire_when_elevated() {
        /*
         * ★★★ 提权环境下：应能成功抓锁 + 初始化 COM。
         *
         * 〔★ 同样用独立探针〕
         */
        if !probe_elevated_independently() {
            return; /* 未提权 → 跳过 */
        }

        let p = Preconditions::acquire(1_000, ComApartment::MultiThreaded);
        assert!(p.is_ok(), "★★ 提权时前置条件应满足: {p:?}");

        let p = p.unwrap();
        assert!(p.holds_lock(), "★ 应持有锁");
        assert!(p.has_com(), "★ 应已初始化 COM");
    }


    #[test]
    fn level_of_elevation_is_environment_dependent() {
        /*
         * ★★ 记录当前环境的提权状态（作为证据，不断言）。
         */
        let s = elevation_status();
        println!("当前提权状态: {:?} —— {}", s, s.explain());
    }
}
