//! I3：用已存凭据登录沙箱账号（`LogonUserW`）。
//!
//! 〔为什么需要〕
//! 账号隔离的核心：沙箱进程要**以沙箱账号的身份**运行。
//! → 需要从「账号名 + 密码」换出一个**令牌**，再用它 `CreateProcessAsUserW`。
//!
//! 〔源码依据〕
//! codex `identity.rs`：
//!   · `:212`（`logon_sandbox_account`）
//!   · `:219`（`LogonUserW` 6 参数）
//!   · `:230`（`account_logon_error` —— 三个码归为凭据不匹配）
//!
//! 〔★★★ 实测依据（`probe_logon`，此前已跑）〕
//!   · 三种 Domain 形式（`"."` / `null` / 机器名）**全部 err=1326**
//!   · 错误密码 → 1326
//!   · 三种 logon type（INTERACTIVE/BATCH/SERVICE）**全部 1326**
//!   · **空用户名 → 87 = `ERROR_INVALID_PARAMETER`**
//!
//! **〔这些实测的含义〕**
//! 1326 是「认证失败」——因为**测试账号不存在**。
//! → 因此「LogonUser 的成功路径」在本机**无法验证**（需先建号，而建号需提权）。
//! **→ 成功路径标记 INCONCLUSIVE。**
//!
//! 〔★★ 但有一个重要的可观测事实〕
//! **空用户名 → 87（参数错误），不是 1326（认证失败）。**
//! → 说明 `LogonUserW` **先校验参数再认证**。
//! → 「参数校验」这一层**可以实测**（传非法参数看是否返回 87）。
//!
//! 〔★★★ codex 的一个设计值得照抄：账号名一致性校验〕
//! ```rust
//! ensure!(record.username.eq_ignore_ascii_case(account.username()),
//!     "sandbox account record does not match the managed account");
//! ```
//! 防止「记录串号」（用 A 账号的密码去登录 B 账号）。

use std::os::windows::io::{FromRawHandle, RawHandle};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_INVALID_PARAMETER, HANDLE, WIN32_ERROR,
};
use windows::Win32::Security::{
    LogonUserW, LOGON32_LOGON_BATCH, LOGON32_LOGON_INTERACTIVE, LOGON32_PROVIDER_DEFAULT,
};

/* ────────────────────────────────────────────────────────────
 * 一、错误码常量（照 codex + 我方补充）
 * ──────────────────────────────────────────────────────────── */

/// 登录失败（密码错）。
///
/// 来源：codex `identity.rs:232`（`ERROR_LOGON_FAILURE`）
pub const ERROR_LOGON_FAILURE: u32 = 1326;

/// 密码已过期。
pub const ERROR_PASSWORD_EXPIRED: u32 = 1330;

/// 必须改密码。
pub const ERROR_PASSWORD_MUST_CHANGE: u32 = 1907;

/// ★ 登录类型不被授予。
///
/// 〔codex 没有单独分类这个码〕
/// 我方补：它表示「账号允许登录，但不允许这种登录类型」——
/// 与「密码错」的处置完全不同（改密码没用）。
pub const ERROR_LOGON_TYPE_NOT_GRANTED: u32 = 1385;

/// 账号被禁用。
pub const ERROR_ACCOUNT_DISABLED: u32 = 1331;

/// 账号限制（如时间限制）。
pub const ERROR_ACCOUNT_RESTRICTION: u32 = 1327;

/// 账号不存在（实测：测试账号不存在时返回的就是 1326，不是这个）。
///
/// 〔为什么保留这个常量〕
/// 某些情况下（如域账户）会返回 1326；但**本地账号不存在**也是 1326。
/// → 1326 有歧义：可能是「密码错」也可能是「账号不存在」。
pub const ERROR_NO_SUCH_USER: u32 = 1317;

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 错误分类
 * ──────────────────────────────────────────────────────────── */

/// 登录失败的类型化分类。
///
/// 来源：codex `identity.rs:230`（三类归为 bad_password）+ 我方补充两分类
///
/// 〔★★ 为什么要分类而不是只返回错误码〕
/// 不同类别需要**不同的恢复动作**：
///   · `CredentialMismatch` → 重置密码（可修复）
///   · `AccountRestriction` → 改 logon type（改密码无用）
///   · `AccountUnavailable` → 重新建号（改密码无用）
///   · `InvalidArgument` → **代码 bug**（参数构造错）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogonError {
    /// 凭据不匹配（密码错/过期/必须改）。
    ///
    /// 来源：codex 把 1326/1330/1907 归为一类 —— 恢复动作相同（重置密码）
    CredentialMismatch { code: u32 },

    /// 登录类型不被授予。
    ///
    /// ★ 我方补充：codex 没有单独分类
    AccountRestriction { code: u32 },

    /// 账号被禁用/限制。
    ///
    /// ★ 我方补充
    AccountUnavailable { code: u32 },

    /// ★★ 参数非法（空用户名等）。
    ///
    /// 〔为什么单独一类〕
    /// 实测：空用户名 → **87**（不是 1326）。
    /// 87 表示**我们的调用代码有问题**，不是账号问题。
    /// → 必须与「认证失败」区分，否则会误判为「密码错」而反复重试。
    InvalidArgument { code: u32 },

    /// 其它。
    Other { code: u32 },
}

impl LogonError {
    /// 由 Win32 错误码分类。
    ///
    /// 来源：codex `identity.rs:230-244`
    ///
    /// 〔★★ codex 的三个码（逐行）〕
    /// ```rust
    /// let bad_password = matches!(
    ///     error.raw_os_error().map(|code| code as u32),
    ///     Some(ERROR_LOGON_FAILURE | ERROR_PASSWORD_EXPIRED | ERROR_PASSWORD_MUST_CHANGE)
    /// );
    /// ```
    pub fn from_code(code: u32) -> Self {
        match code {
            /* codex 的三类：恢复动作相同 → 重置密码 */
            ERROR_LOGON_FAILURE | ERROR_PASSWORD_EXPIRED | ERROR_PASSWORD_MUST_CHANGE => {
                Self::CredentialMismatch { code }
            }
            /* ★ 我方补充 */
            ERROR_LOGON_TYPE_NOT_GRANTED => Self::AccountRestriction { code },
            ERROR_ACCOUNT_DISABLED | ERROR_ACCOUNT_RESTRICTION => {
                Self::AccountUnavailable { code }
            }
            /* ★★ 实测：空用户名 → 87 */
            c if c == ERROR_INVALID_PARAMETER.0 => Self::InvalidArgument { code },
            _ => Self::Other { code },
        }
    }

    /// 是否可通过「重置密码」修复。
    pub fn is_fixable_by_password_reset(&self) -> bool {
        matches!(self, Self::CredentialMismatch { .. })
    }

    /// 是否需要「重新建号」。
    pub fn needs_recreate_account(&self) -> bool {
        matches!(self, Self::AccountUnavailable { .. })
    }

    /// 是否是「我们的代码 bug」（参数错）。
    ///
    /// 〔为什么这个判定重要〕
    /// 若是 InvalidArgument → **不该**提示用户「密码错了」，
    /// 而应该报「内部错误」。否则用户会反复重置密码而无效。
    pub fn is_our_bug(&self) -> bool {
        matches!(self, Self::InvalidArgument { .. })
    }

    /// 原始错误码。
    pub fn code(&self) -> u32 {
        match self {
            Self::CredentialMismatch { code }
            | Self::AccountRestriction { code }
            | Self::AccountUnavailable { code }
            | Self::InvalidArgument { code }
            | Self::Other { code } => *code,
        }
    }

    /// 人类可读的解释。
    pub fn explain(&self) -> String {
        match self {
            Self::CredentialMismatch { code } => format!(
                "账号密码不匹配或已过期（Win32 {code}）—— 需要重置密码"
            ),
            Self::AccountRestriction { code } => format!(
                "账号不允许此登录类型（Win32 {code}）—— 重置密码无效，需检查账号的登录权限"
            ),
            Self::AccountUnavailable { code } => format!(
                "账号被禁用或受限（Win32 {code}）—— 需要重新创建账号"
            ),
            Self::InvalidArgument { code } => format!(
                "★ 登录参数非法（Win32 {code}）—— 这是**程序内部错误**，不是账号问题"
            ),
            Self::Other { code } => format!("登录失败（Win32 {code}）"),
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、令牌（RAII）
 * ──────────────────────────────────────────────────────────── */

/// 一个持有登录令牌的 RAII 包装。
///
/// 来源：codex `identity.rs:227`（`OwnedHandle::from_raw_handle(token)`）
///
/// 〔为什么必须 RAII〕
/// 令牌是**内核对象句柄**。不关闭 → 句柄泄漏 → 进程句柄表耗尽 → 后续登录失败。
pub struct OwnedToken {
    handle: HANDLE,
}

impl OwnedToken {
    /// 原始句柄（供 `CreateProcessAsUserW` 使用）。
    pub fn raw(&self) -> HANDLE {
        self.handle
    }
}

impl Drop for OwnedToken {
    fn drop(&mut self) {
        if !self.handle.is_invalid() && !self.handle.0.is_null() {
            unsafe {
                let _ = CloseHandle(self.handle);
            }
        }
    }
}

impl std::fmt::Debug for OwnedToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OwnedToken")
            .field("handle_valid", &(!self.handle.is_invalid()))
            .finish_non_exhaustive()
    }
}

impl FromRawHandle for OwnedToken {
    unsafe fn from_raw_handle(h: RawHandle) -> Self {
        Self {
            handle: HANDLE(h as *mut core::ffi::c_void),
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 四、登录
 * ──────────────────────────────────────────────────────────── */

/// 登录类型。
///
/// 〔★★ 实测（probe_logon）〕
/// INTERACTIVE / BATCH / SERVICE 三种**全部返回 1326** ——
/// 但那是**账号不存在**导致的，不能据此判断「三种类型等价」。
/// → 三者是否真有行为差异：**INCONCLUSIVE。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LogonType {
    /// 交互式（codex 用这个）。
    ///
    /// 来源：codex `identity.rs:222`（`LOGON32_LOGON_INTERACTIVE`）
    ///
    /// 〔为什么 codex 用它〕
    /// 需要 profile（`TEMP`/`APPDATA`）—— 沙箱里跑 node/npm 需要。
    Interactive,
    /// 批处理（不创建 profile）。
    Batch,
}

impl LogonType {
    fn as_win32(self) -> windows::Win32::Security::LOGON32_LOGON {
        match self {
            Self::Interactive => LOGON32_LOGON_INTERACTIVE,
            Self::Batch => LOGON32_LOGON_BATCH,
        }
    }
}

/// ★★★ 账号名一致性校验（照 codex）。
///
/// 来源：codex `identity.rs:209`
/// ```rust
/// ensure!(record.username.eq_ignore_ascii_case(account.username()),
///     "sandbox account record does not match the managed account");
/// ```
///
/// 〔为什么必须有〕
/// 若持久状态里存的是账号 A 的密码，而我们要登录账号 B
/// → 会用 A 的密码去认证 B → **必然失败**，但错误看起来像「密码错」→ 误导排查。
/// → 提前校验，报明确的「记录不匹配」。
pub fn verify_account_matches(expected: &str, from_record: &str) -> Result<(), String> {
    if !expected.eq_ignore_ascii_case(from_record) {
        return Err(format!(
            "账号记录不匹配：期望 {expected}，记录里是 {from_record} —— \
             拒绝登录（否则会用错密码去认证，报成「密码错」而误导排查）"
        ));
    }
    Ok(())
}

/// 登录沙箱账号，返回令牌。
///
/// 来源：codex `identity.rs:212`（`logon_sandbox_account`）
///
/// # ⚠️ 本函数会执行真实的 `LogonUserW` 调用
///
/// 〔★ 为什么这个真实调用是安全的（与 S1 不同）〕
/// `LogonUserW` **不弹 UI**、不做提权请求。
/// 它只是把「用户名+密码」拿去 LSA 认证 —— 失败就返回错误码。
/// → **可以真实测试**（用不存在的账号，预期得到 1326）。
///
/// 〔★★ 但成功路径踩不到〕
/// 成功需要「账号存在且密码正确」→ 需先建号 → 需提权。
/// **→ 成功路径 INCONCLUSIVE。**
///
/// # 参数
/// - `account`：账号名（如 `JlcSandboxOffline`）
/// - `password`：明文密码（来自 DPAPI 解密）
/// - `logon_type`：登录类型
pub fn logon_sandbox_account(
    account: &str,
    password: &str,
    logon_type: LogonType,
) -> Result<OwnedToken, LogonError> {
    /*
     * 〔★ 前置校验：账号名不能为空〕
     * 实测：空用户名 → LogonUserW 返回 87。
     * 但**提前拦截**能给出更明确的错误（且不浪费一次系统调用）。
     */
    if account.is_empty() {
        return Err(LogonError::InvalidArgument {
            code: ERROR_INVALID_PARAMETER.0,
        });
    }
    if password.is_empty() {
        /*
         * 〔空密码〕
         * 我们的沙箱密码是 24 位随机串，**不可能为空**。
         * 若为空 → 说明 DPAPI 解密失败或数据损坏 → 内部错误。
         */
        return Err(LogonError::InvalidArgument {
            code: ERROR_INVALID_PARAMETER.0,
        });
    }

    let account_w = wide(account);
    let domain_w = wide(".");
    let password_w = wide(password);

    let mut token = HANDLE::default();

    let ok = unsafe {
        LogonUserW(
            PCWSTR(account_w.as_ptr()),
            PCWSTR(domain_w.as_ptr()),
            PCWSTR(password_w.as_ptr()),
            logon_type.as_win32(),
            LOGON32_PROVIDER_DEFAULT,
            &mut token,
        )
    };

    if ok.is_err() || token.is_invalid() || token.0.is_null() {
        let code = unsafe { windows::Win32::Foundation::GetLastError().0 };
        return Err(LogonError::from_code(code));
    }

    Ok(OwnedToken { handle: token })
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/* ────────────────────────────────────────────────────────────
 * 五、profile 清理（我方对 codex 的补充）
 * ──────────────────────────────────────────────────────────── */

/// 沙箱账号的 profile 目录路径。
///
/// 〔为什么需要〕
/// `LOGON32_LOGON_INTERACTIVE` 登录会创建 `C:\Users\<account>`。
/// 卸载时若不清理 → 残留目录（且我们已用 I5 隐藏它，用户找不到）。
///
/// 〔codex 做不做？〕
/// codex 的 `hide_users.rs` 只在 command-runner 里「隐藏」profile，
/// **没读到卸载时删除**。
/// → **这可能是 codex 的一个缺口，我方补。**
pub fn sandbox_profile_dir(account: &str, users_root: &std::path::Path) -> std::path::PathBuf {
    users_root.join(account)
}

/// profile 目录是否看起来像「我们创建的沙箱 profile」。
///
/// 〔★★★ 为什么必须有这个校验（安全关键）〕
/// 若 `account` 被误传为真实用户名（如 `NJHTR`）→
/// **会删除用户自己的 home 目录！**
///
/// → 必须校验：
/// 1. 账号名以我们的前缀开头（`JlcSandbox`）
/// 2. 路径确实在 `Users` 根下（不是 `..` 逃逸）
pub fn is_safe_to_remove_profile(
    account: &str,
    users_root: &std::path::Path,
) -> Result<(), String> {
    const SANDBOX_PREFIX: &str = "JlcSandbox";

    if !account.starts_with(SANDBOX_PREFIX) {
        return Err(format!(
            "★ 拒绝清理 profile：账号 {account:?} 不是沙箱账号\
             （必须以 {SANDBOX_PREFIX} 开头）—— 否则可能删除真实用户的 home"
        ));
    }

    /* 防止路径逃逸 */
    if account.contains("..") || account.contains('\\') || account.contains('/') {
        return Err(format!(
            "★ 拒绝清理 profile：账号 {account:?} 含路径分隔符或 .."
        ));
    }

    let target = users_root.join(account);
    let root_norm = users_root.to_string_lossy().to_lowercase();
    let target_norm = target.to_string_lossy().to_lowercase();
    if !target_norm.starts_with(&root_norm) {
        return Err(format!(
            "★ 拒绝清理 profile：{target_norm} 不在 {root_norm} 之下"
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 错误码常量 ── */

    #[test]
    fn error_codes_match_windows() {
        assert_eq!(ERROR_LOGON_FAILURE, 1326);
        assert_eq!(ERROR_PASSWORD_EXPIRED, 1330);
        assert_eq!(ERROR_PASSWORD_MUST_CHANGE, 1907);
        assert_eq!(ERROR_LOGON_TYPE_NOT_GRANTED, 1385);
        assert_eq!(ERROR_ACCOUNT_DISABLED, 1331);
        assert_eq!(ERROR_ACCOUNT_RESTRICTION, 1327);
        assert_eq!(ERROR_INVALID_PARAMETER.0, 87);
    }

    /* ── ★★★ 错误分类（codex 三类 + 我方补两类的对照）── */

    #[test]
    fn codex_three_codes_are_credential_mismatch() {
        /*
         * 来源：codex identity.rs:232
         *   Some(ERROR_LOGON_FAILURE | ERROR_PASSWORD_EXPIRED | ERROR_PASSWORD_MUST_CHANGE)
         * → 三类归为「凭据不匹配」，恢复动作相同（重置密码）。
         */
        for code in [
            ERROR_LOGON_FAILURE,
            ERROR_PASSWORD_EXPIRED,
            ERROR_PASSWORD_MUST_CHANGE,
        ] {
            let e = LogonError::from_code(code);
            assert!(
                matches!(e, LogonError::CredentialMismatch { .. }),
                "★ {code} 应归为 CredentialMismatch，实际 {e:?}"
            );
            assert!(e.is_fixable_by_password_reset(), "★ {code} 应可通过重置密码修复");
        }
    }

    #[test]
    fn logon_type_not_granted_is_restriction_not_credential() {
        /*
         * ★★ 我方补充的分类（codex 没分）。
         *
         * 1385 = ERROR_LOGON_TYPE_NOT_GRANTED
         * → 「账号允许登录，但不允许这种类型」
         * → **重置密码无效**，必须改 logon type 或账号权限。
         *
         * 〔若归为 CredentialMismatch 会怎样〕
         * 用户反复重置密码而无效 → 困惑且无法解决。
         */
        let e = LogonError::from_code(ERROR_LOGON_TYPE_NOT_GRANTED);
        assert!(
            matches!(e, LogonError::AccountRestriction { .. }),
            "★★ 1385 必须归为 AccountRestriction，实际 {e:?}"
        );
        assert!(
            !e.is_fixable_by_password_reset(),
            "★★ 1385 不能通过重置密码修复"
        );
        assert!(e.explain().contains("重置密码无效"));
    }

    #[test]
    fn disabled_account_is_unavailable() {
        for code in [ERROR_ACCOUNT_DISABLED, ERROR_ACCOUNT_RESTRICTION] {
            let e = LogonError::from_code(code);
            assert!(
                matches!(e, LogonError::AccountUnavailable { .. }),
                "★ {code} 应归为 AccountUnavailable，实际 {e:?}"
            );
            assert!(e.needs_recreate_account(), "★ {code} 需要重新建号");
            assert!(!e.is_fixable_by_password_reset(), "★ {code} 重置密码无效");
        }
    }

    #[test]
    fn invalid_parameter_is_our_bug() {
        /*
         * ★★★ 实测：空用户名 → 87 = ERROR_INVALID_PARAMETER。
         * 87 表示**我们的调用代码有问题**，不是账号问题。
         * → 必须与「认证失败」区分，否则会误判为「密码错」而反复重试。
         */
        let e = LogonError::from_code(ERROR_INVALID_PARAMETER.0);
        assert!(
            matches!(e, LogonError::InvalidArgument { .. }),
            "★★★ 87 必须归为 InvalidArgument，实际 {e:?}"
        );
        assert!(e.is_our_bug(), "★★★ 87 应识别为「我们的代码 bug」");
        assert!(!e.is_fixable_by_password_reset(), "★★ 参数错不该提示改密码");
        assert!(
            e.explain().contains("程序内部错误"),
            "★★ 解释必须明确说是内部错误: {}",
            e.explain()
        );
    }

    #[test]
    fn unknown_code_is_other() {
        let e = LogonError::from_code(9999);
        assert!(matches!(e, LogonError::Other { .. }));
        assert_eq!(e.code(), 9999);
    }

    #[test]
    fn code_accessor_returns_original() {
        for code in [1326u32, 1330, 1907, 1385, 1331, 1327, 87, 9999] {
            assert_eq!(LogonError::from_code(code).code(), code, "应保留原始码");
        }
    }

    #[test]
    fn explain_never_empty() {
        for code in [1326u32, 1385, 1331, 87, 9999] {
            let e = LogonError::from_code(code);
            assert!(!e.explain().is_empty(), "{code} 的解释不该为空");
        }
    }

    /* ── ★★★ 账号名一致性校验 ── */

    #[test]
    fn verify_account_matches_accepts_same() {
        assert!(verify_account_matches("JlcSandboxOffline", "JlcSandboxOffline").is_ok());
    }

    #[test]
    fn verify_account_matches_is_case_insensitive() {
        /* 照 codex：eq_ignore_ascii_case */
        assert!(
            verify_account_matches("JlcSandboxOffline", "jlcsandboxoffline").is_ok(),
            "★ 应大小写不敏感（照 codex 的 eq_ignore_ascii_case）"
        );
    }

    #[test]
    fn verify_account_matches_rejects_different() {
        let r = verify_account_matches("JlcSandboxOffline", "JlcSandboxOnline");
        assert!(r.is_err(), "★★ 不同账号必须被拒");
        let msg = r.unwrap_err();
        assert!(msg.contains("不匹配"), "错误应说明不匹配: {msg}");
        assert!(
            msg.contains("误导排查"),
            "★ 错误应解释为什么危险: {msg}"
        );
    }

    /* ── ★★ 真实登录测试（安全，不弹 UI）── */

    #[test]
    fn logon_nonexistent_account_returns_credential_mismatch() {
        /*
         * ★★★ 这是本模块**能安全真实执行**的部分。
         *
         * `LogonUserW` 不弹 UI、不请求提权 → 可以真实调用。
         * 用一个**确定不存在**的账号 → 预期得到 1326（实测值，见 probe_logon）。
         *
         * 〔为什么 1326 而不是 1317〕
         * 实测（probe_logon）：测试账号不存在时返回的就是 **1326**。
         * → 1326 有歧义：「密码错」与「账号不存在」都可能是它。
         * → 我方归为 `CredentialMismatch`（重置密码是合理的第一个动作）。
         */
        let r = logon_sandbox_account(
            "JlcTestAccount_DefinitelyNotExists_7a3f",
            "SomePassword123!",
            LogonType::Interactive,
        );

        match r {
            Ok(_) => panic!("★★ 不存在的账号不该登录成功"),
            Err(e) => {
                assert_eq!(
                    e.code(),
                    ERROR_LOGON_FAILURE,
                    "★★ 实测：不存在的账号 → 1326，实际 {e:?}"
                );
                assert!(
                    matches!(e, LogonError::CredentialMismatch { .. }),
                    "应归为 CredentialMismatch，实际 {e:?}"
                );
            }
        }
    }

    #[test]
    fn logon_empty_account_is_rejected_before_syscall() {
        /*
         * ★★★ 实测：空用户名 → LogonUserW 返回 87。
         * 我方**提前拦截** → 给出更明确的错误，且不浪费系统调用。
         */
        let r = logon_sandbox_account("", "password", LogonType::Interactive);
        match r {
            Err(e) => {
                assert!(
                    matches!(e, LogonError::InvalidArgument { .. }),
                    "★★ 空账号应 InvalidArgument，实际 {e:?}"
                );
                assert!(e.is_our_bug());
                assert_eq!(e.code(), 87, "应与实测的 87 一致");
            }
            Ok(_) => panic!("★★ 空账号不该成功"),
        }
    }

    #[test]
    fn logon_empty_password_is_rejected_before_syscall() {
        /*
         * 我们的沙箱密码是 24 位随机串 → 不可能为空。
         * 空密码说明 DPAPI 解密失败或数据损坏 → 内部错误。
         */
        let r = logon_sandbox_account("JlcSandboxOffline", "", LogonType::Interactive);
        match r {
            Err(e) => {
                assert!(
                    matches!(e, LogonError::InvalidArgument { .. }),
                    "★ 空密码应 InvalidArgument，实际 {e:?}"
                );
            }
            Ok(_) => panic!("★ 空密码不该成功"),
        }
    }

    #[test]
    fn logon_batch_type_also_fails_for_nonexistent() {
        /* 对照：BATCH 类型对不存在的账号也返回 1326 */
        let r = logon_sandbox_account(
            "JlcTestAccount_DefinitelyNotExists_7a3f",
            "SomePassword123!",
            LogonType::Batch,
        );
        match r {
            Ok(_) => panic!("不该成功"),
            Err(e) => {
                /*
                 * 〔实测不确定性〕
                 * probe_logon 说三种类型都返回 1326 —— 但那是因为账号不存在。
                 * → BATCH 与 INTERACTIVE 的**真实行为差异 INCONCLUSIVE**。
                 * → 这里只断言「失败」，不断言具体码。
                 */
                assert!(e.code() != 0, "应返回某个错误码，实际 {e:?}");
            }
        }
    }

    #[test]
    fn repeated_logon_does_not_leak_handles() {
        /*
         * 令牌是内核对象句柄。若 OwnedToken 不关闭 →
         * 100 次调用会泄漏 100 个句柄。
         * 这里跑 30 次（都失败，但失败不产生句柄）——
         * 主要验证「不崩」。
         */
        for _ in 0..30 {
            let _ = logon_sandbox_account(
                "JlcTestAccount_DefinitelyNotExists_7a3f",
                "pw",
                LogonType::Interactive,
            );
        }
        /* 若能跑到这里说明没有崩溃/死锁 */
    }

    /* ── ★★★ profile 清理的安全性 ── */

    #[test]
    fn profile_dir_is_under_users_root() {
        let p = sandbox_profile_dir("JlcSandboxOffline", std::path::Path::new(r"C:\Users"));
        assert_eq!(p, std::path::PathBuf::from(r"C:\Users\JlcSandboxOffline"));
    }

    #[test]
    fn safe_to_remove_accepts_sandbox_account() {
        let r = is_safe_to_remove_profile("JlcSandboxOffline", std::path::Path::new(r"C:\Users"));
        assert!(r.is_ok(), "{r:?}");
    }

    #[test]
    fn safe_to_remove_rejects_real_user_account() {
        /*
         * ★★★★★ 这是本模块最重要的安全测试。
         *
         * 若 account 被误传为真实用户名（如 NJHTR）→
         * **会删除用户自己的 home 目录！**
         * → 必须以 JlcSandbox 前缀校验拦截。
         */
        let r = is_safe_to_remove_profile("NJHTR", std::path::Path::new(r"C:\Users"));
        assert!(
            r.is_err(),
            "★★★★★ 真实用户账号必须被拒（否则会删用户的 home）"
        );
        let msg = r.unwrap_err();
        assert!(msg.contains("真实用户的 home"), "错误应说明危险性: {msg}");
    }

    #[test]
    fn safe_to_remove_rejects_other_prefixes() {
        for bad in ["Admin", "Public", "Default", "codex-sandbox", ""] {
            assert!(
                is_safe_to_remove_profile(bad, std::path::Path::new(r"C:\Users")).is_err(),
                "★★ {bad:?} 不该被允许清理"
            );
        }
    }

    #[test]
    fn safe_to_remove_rejects_path_traversal() {
        /*
         * ★★★ 防路径逃逸：`JlcSandbox..\..` 之类。
         */
        for bad in [
            r"JlcSandbox..\..",
            r"JlcSandbox\Windows",
            "JlcSandbox/Windows",
            "JlcSandbox..",
        ] {
            let r = is_safe_to_remove_profile(bad, std::path::Path::new(r"C:\Users"));
            assert!(
                r.is_err(),
                "★★★ 含路径分隔符或 .. 必须被拒: {bad:?}"
            );
        }
    }

    /* ── LogonType ── */

    #[test]
    fn logon_type_values_distinct() {
        assert_ne!(
            LogonType::Interactive.as_win32(),
            LogonType::Batch.as_win32(),
            "两种登录类型必须是不同的常量"
        );
    }
}
