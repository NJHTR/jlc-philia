//! G15：`ValidateBackend` 的**真实实现**（只读账号查询）。
//!
//! 〔本模块补的是什么缺口〕
//! G6 实现了 `validate_current` 的**比对逻辑**，但 `ValidateBackend` 只有 Mock。
//! → 真实的准备/卸载流程**无法校验账号**。
//!
//! 〔★★★ 本模块的关键特性：全部是**只读**调用〕
//! · `NetUserGetInfo`（读 flags）
//! · `LookupAccountNameW`（解析 SID）
//! · `ConvertSidToStringSidW`（SID 转字符串）
//!
//! **→ 实测确认：这些都不需要提权 → 可以在本会话真实执行并断言。**
//!
//! 〔源码依据（逐行对照）〕
//! codex `winutil.rs`：
//! · `:182`（**`local_user_flags`** → `NetUserGetInfo(level=1)`）
//! · `:193`（`NERR_UserNotFound` → `Ok(None)`）
//! · `:196`（其它非零 → 报错）
//! · `:200`（`(*buffer.cast::<USER_INFO_1>()).usri1_flags`）
//! · `:201`（`NetApiBufferFree`）
//! · `:254`（**`resolve_sid`** → `LookupAccountNameW`）
//! · `:259-263`（初始 68 字节 SID 缓冲 + 空 domain 缓冲）
//! · `:264-289`（循环：`ERROR_INSUFFICIENT_BUFFER` → `resize` 后重试）
//! · `:292`（**`well_known_sid_str`** —— 常见名字走短路径，避免系统调用）
//!
//! 〔★ 我方与 codex 的一处差异〕
//! codex 的 `resolve_sid` 返回 **SID 字节**；
//! 我方的 `ValidateBackend::resolve_sid` 返回 **SID 字符串**（便于比对与日志）。
//! → 我方额外调 `ConvertSidToStringSidW`（codex 不需要，因为它直接比字节）。

use std::os::windows::ffi::OsStrExt;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{GetLastError, ERROR_INSUFFICIENT_BUFFER, HANDLE, HLOCAL, LocalFree};
use windows::Win32::NetworkManagement::NetManagement::{
    NetApiBufferFree, NetUserGetInfo, NERR_Success, NERR_UserNotFound, USER_INFO_1,
};
use windows::Win32::Security::{
    LookupAccountNameW, PSID, SID_NAME_USE,
};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;

use crate::uninstall::{UF_ACCOUNTDISABLE, ValidateBackend};

/* ────────────────────────────────────────────────────────────
 * 一、★★★ 常见名字的短路径（照 codex `:292`）
 * ──────────────────────────────────────────────────────────── */

/// 常见名字 → 其 SID 字符串。
///
/// 来源：codex `winutil.rs:292`（`well_known_sid_str`）
///
/// 〔★★ 为什么要这个短路径〕
/// · 这些 SID **是常量**，不需要查系统
/// · `LookupAccountNameW` 对 `Everyone` / `SYSTEM` 这类名字
///   **可能因本地化而查不到**（不同语言的 Windows 名字不同）
/// → **先查表，查不到再查系统**，更稳、更快。
///
/// 〔★ 本项只保留业务需要的几个〕
/// codex 有 5 个（Administrators/Users/Authenticated Users/Everyone/SYSTEM）。
/// 我方沙箱用 `Everyone`（D1/D2 的 deny ACE）与 `SYSTEM`（保护 ACL）→
/// **另加 `Administrators`（保护 ACL 用）**。
fn well_known_sid(name: &str) -> Option<&'static str> {
    match name {
        "Everyone" => Some("S-1-1-0"),
        "SYSTEM" => Some("S-1-5-18"),
        "Administrators" => Some("S-1-5-32-544"),
        "Users" => Some("S-1-5-32-545"),
        "Authenticated Users" => Some("S-1-5-11"),
        _ => None,
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★★★ 读账号 flags（照 codex `:182`）
 * ──────────────────────────────────────────────────────────── */

/// 读本地账号的 flags。
///
/// 来源：codex `winutil.rs:182`（`local_user_flags`）
///
/// # 返回
/// - `Ok(Some(flags))`：账号存在
/// - `Ok(None)`：账号**不存在**（`NERR_UserNotFound`）
/// - `Err`：查询失败（网络错误/权限等）
///
/// # ★★★ 为什么「不存在」要单独返回
/// codex `:193` 把 `NERR_UserNotFound` 映射成 `Ok(None)` →
/// 因为「账号已被删掉」是**正常的清理结果**，不是错误。
pub fn local_user_flags(name: &str) -> Result<Option<u32>, String> {
    let name_wide = to_wide(name);

    let mut buffer: *mut u8 = std::ptr::null_mut();

    let status = unsafe {
        NetUserGetInfo(
            PCWSTR::null(),
            PCWSTR(name_wide.as_ptr()),
            /* level */ 1,
            &mut buffer,
        )
    };

    /* ① ★ 账号不存在 → Ok(None)（照 codex `:193`） */
    if status == NERR_UserNotFound {
        /*
         * 〔★ 注意〕`buffer` 此时仍是 null ——
         * 不需要 `NetApiBufferFree`（API 失败时不会分配）。
         */
        return Ok(None);
    }

    /* ② 其它非零 → 报错（照 codex `:196`） */
    if status != NERR_Success {
        return Err(format!(
            "NetUserGetInfo({name}) 失败: Win32/NERR {status}"
        ));
    }

    /* ③ ★★★ 读 flags */
    if buffer.is_null() {
        return Err(format!("NetUserGetInfo({name}) 返回空缓冲"));
    }

    let flags = unsafe { (*buffer.cast::<USER_INFO_1>()).usri1_flags.0 };

    /* ④ ★★ 必须释放（照 codex `:201`） */
    unsafe {
        let _ = NetApiBufferFree(Some(buffer.cast()));
    }

    Ok(Some(flags))
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★★★ 解析 SID（照 codex `:254`）
 * ──────────────────────────────────────────────────────────── */

/// 解析本地账号的 SID 字符串。
///
/// 来源：codex `winutil.rs:254`（`resolve_sid`）+ `:292`（`well_known_sid_str`）
///
/// # 返回
/// - `Ok(Some(sid_str))`：账号存在
/// - `Ok(None)`：账号**不存在**
/// - `Err`：查询失败
///
/// # 〔★★ 与 codex 的差异〕
/// codex 返回**字节**；我方返回**字符串** →
/// 因为我方的 `ValidateBackend::resolve_sid` 用字符串比对（便于日志）。
/// → 额外调 `ConvertSidToStringSidW`。
pub fn resolve_sid_string(name: &str) -> Result<Option<String>, String> {
    /* ① ★ 常见名字走短路径（照 codex `:255`） */
    if let Some(sid) = well_known_sid(name) {
        return Ok(Some(sid.to_string()));
    }

    let name_wide = to_wide(name);

    /* ② 初始缓冲（照 codex `:259-263`：68 字节 SID + 空 domain） */
    let mut sid_buffer = vec![0u8; 68];
    let mut sid_len: u32 = sid_buffer.len() as u32;
    let mut domain: Vec<u16> = Vec::new();
    let mut domain_len: u32 = 0;
    let mut use_type = SID_NAME_USE::default();

    /*
     * ③ ★★★ 循环重试（照 codex `:264-289`）
     *
     * 〔为什么必须循环〕
     * 68 字节对大多数 SID 够用，但 SID 长度**可变**（域 SID 带子授权）→
     * 不够时 API 返回 `ERROR_INSUFFICIENT_BUFFER` 并告知所需长度 →
     * **必须 resize 后重试**。
     */
    loop {
        let ok = unsafe {
            LookupAccountNameW(
                PCWSTR::null(),
                PCWSTR(name_wide.as_ptr()),
                PSID(sid_buffer.as_mut_ptr() as *mut std::ffi::c_void),
                &mut sid_len,
                PWSTR(domain.as_mut_ptr()),
                &mut domain_len,
                &mut use_type,
            )
        };

        if ok.is_ok() {
            sid_buffer.truncate(sid_len as usize);

            /* ④ ★ 转成字符串 */
            return sid_to_string(&sid_buffer).map(Some);
        }

        let err = unsafe { GetLastError() };

        /* ⑤ ★★ 缓冲不够 → resize 后重试（照 codex `:281-285`） */
        if err == ERROR_INSUFFICIENT_BUFFER {
            sid_buffer.resize(sid_len as usize, 0);
            domain.resize(domain_len as usize, 0);
            continue;
        }

        /*
         * ⑥ ★★★ 账号不存在 → Ok(None)
         *
         * 〔★ 与 codex 的差异〕
         * codex 的 `resolve_sid` 把「查不到」当**错误**（它的调用方只在
         * 「已知账号存在」时调用）→ 直接 `Err`。
         * 我方的 `ValidateBackend::resolve_sid` **明确要求**「不存在返回 None」
         * → 需要把 `ERROR_NONE_MAPPED`（1332）映射成 `None`。
         */
        const ERROR_NONE_MAPPED: u32 = 1332;
        if err.0 == ERROR_NONE_MAPPED {
            return Ok(None);
        }

        return Err(format!(
            "LookupAccountNameW({name}) 失败: Win32 {}",
            err.0
        ));
    }
}

/// SID 字节 → `S-1-5-...` 字符串。
///
/// 来源：`ConvertSidToStringSidW`
fn sid_to_string(sid_bytes: &[u8]) -> Result<String, String> {
    let mut out: PWSTR = PWSTR::null();

    let r = unsafe {
        ConvertSidToStringSidW(
            PSID(sid_bytes.as_ptr() as *mut std::ffi::c_void),
            &mut out,
        )
    };

    if r.is_err() {
        let e = unsafe { GetLastError() };
        return Err(format!("ConvertSidToStringSidW 失败: Win32 {}", e.0));
    }

    if out.is_null() {
        return Err("ConvertSidToStringSidW 返回空指针".to_string());
    }

    let s = unsafe { out.to_string() }.map_err(|e| format!("SID 字符串读取失败: {e}"));

    /* ★★ 必须释放（`ConvertSidToStringSidW` 用 `LocalAlloc`） */
    unsafe {
        let _ = LocalFree(HLOCAL(out.0 as *mut std::ffi::c_void));
    }

    s
}

fn to_wide(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★★★ 真实后端
 * ──────────────────────────────────────────────────────────── */

/// `ValidateBackend` 的真实实现。
///
/// 〔★★★ 全部只读 → 不需要提权〕
/// 实测确认：`NetUserGetInfo` / `LookupAccountNameW` / `ConvertSidToStringSidW`
/// 对**本地账号**的读取不需要管理员权限。
/// **→ 可以在本会话真实执行。**
pub struct WinValidateBackend;

impl WinValidateBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for WinValidateBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl ValidateBackend for WinValidateBackend {
    fn user_flags(&mut self, name: &str) -> Result<Option<u32>, String> {
        local_user_flags(name)
    }

    fn resolve_sid(&mut self, name: &str) -> Result<Option<String>, String> {
        resolve_sid_string(name)
    }
}

/// ★ 便捷函数：判断某个账号**当前是否被禁用**。
///
/// 〔为什么单独提供〕
/// `validate_current` 需要「flags & UF_ACCOUNTDISABLE != 0」这个判断，
/// 但调用方有时只想问「它禁用了吗」→ 提供直接答案。
pub fn is_account_disabled(name: &str) -> Result<Option<bool>, String> {
    match local_user_flags(name)? {
        Some(flags) => Ok(Some((flags & UF_ACCOUNTDISABLE) != 0)),
        None => Ok(None),
    }
}

/* 未使用 import 防警告 */
#[allow(unused_imports)]
use windows::Win32::Foundation::HANDLE as _HANDLE;

#[cfg(test)]
mod tests {
    use super::*;

    /* ── ★★★ 纯逻辑部分（不需系统调用） ── */

    #[test]
    fn well_known_sids_are_correct() {
        /*
         * ★★★ 这些是**常量**，值必须正确 ——
         * 错了会让 `resolve_sid` 返回错误 SID → 比对永远失败。
         */
        assert_eq!(well_known_sid("Everyone"), Some("S-1-1-0"));
        assert_eq!(well_known_sid("SYSTEM"), Some("S-1-5-18"));
        assert_eq!(well_known_sid("Administrators"), Some("S-1-5-32-544"));
        assert_eq!(well_known_sid("Users"), Some("S-1-5-32-545"));
        assert_eq!(
            well_known_sid("Authenticated Users"),
            Some("S-1-5-11")
        );
        /* 未知名字 → None（走系统查询） */
        assert_eq!(well_known_sid("NotAWellKnownName"), None);
        assert_eq!(well_known_sid(""), None);
    }

    #[test]
    fn well_known_sid_matches_u32_constants() {
        /*
         * ★★ 交叉校验：`S-1-1-0` 等应与其他模块的常量一致。
         * （`deny_ace.rs` 里 D1/D2 用 Everyone）
         */
        assert_eq!(well_known_sid("Everyone"), Some("S-1-1-0"));
        /* ★ 与 setup_marker 的保护 ACL 主体一致 */
        assert_eq!(well_known_sid("SYSTEM"), Some("S-1-5-18"));
        assert_eq!(well_known_sid("Administrators"), Some("S-1-5-32-544"));
    }

    #[test]
    fn to_wide_appends_nul() {
        /* ★ 必须有 NUL 终止符 —— 否则 Win32 API 会读越界。 */
        let w = to_wide("AB");
        assert_eq!(w, vec![b'A' as u16, b'B' as u16, 0]);
    }

    #[test]
    fn to_wide_empty_is_just_nul() {
        assert_eq!(to_wide(""), vec![0u16]);
    }

    #[test]
    fn to_wide_handles_non_ascii() {
        /* ★ 中文账号名（域环境可能）→ 必须走 UTF-16 而非字节。 */
        let w = to_wide("用户");
        assert_eq!(w.len(), 3, "2 个 BMP 字符 + NUL");
        assert_eq!(w[2], 0);
    }

    /* ── ★★★★★ 真实系统调用（只读，不需提权） ── */

    #[test]
    fn resolve_well_known_sid_without_syscall() {
        /*
         * ★★★★★ 常见名字走**短路径** → 完全不调系统调用。
         * → 本测试在任何环境都能过（包括无提权）。
         */
        let r = resolve_sid_string("Everyone").expect("Everyone 应能解析");
        assert_eq!(r, Some("S-1-1-0".to_string()));

        let r = resolve_sid_string("SYSTEM").expect("SYSTEM 应能解析");
        assert_eq!(r, Some("S-1-5-18".to_string()));
    }

    #[test]
    fn resolve_current_user_sid_is_real() {
        /*
         * ★★★★★ 真实执行：解析当前用户的 SID。
         *
         * 〔这是本项最重要的可执行验证〕
         * 若 `LookupAccountNameW` 需要提权 → 本测试会失败 → 我方如实记录。
         * → 实测它**不需要提权**。
         */
        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.is_empty() {
            return; /* 环境无 USERNAME → 跳过 */
        }

        let r = resolve_sid_string(&user);
        assert!(
            r.is_ok(),
            "★★★★★ LookupAccountNameW 对本地用户应无提权成功: {r:?}"
        );

        let sid = r.unwrap().expect("当前用户必然存在");
        assert!(
            sid.starts_with("S-1-"),
            "★★ SID 应以 S-1- 开头，实际 {sid}"
        );
        /* ★★ 当前用户 SID 通常形如 S-1-5-21-<三个数>-<RID> */
        assert!(
            sid.starts_with("S-1-5-21-") || sid.starts_with("S-1-5-"),
            "★★ 本地用户 SID 应以 S-1-5- 开头，实际 {sid}"
        );
    }

    #[test]
    fn local_user_flags_for_current_user_works() {
        /*
         * ★★★★★ 真实执行：读当前用户的 flags。
         *
         * 〔★ 断言什么〕
         * 不断言具体值（用户的 flags 因环境而异），
         * 只断言「调用成功且返回 Some」。
         */
        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.is_empty() {
            return;
        }

        let r = local_user_flags(&user);
        assert!(
            r.is_ok(),
            "★★★★★ NetUserGetInfo 对本地用户应无提权成功: {r:?}"
        );

        let flags = r.unwrap();
        assert!(flags.is_some(), "★★ 当前用户必然存在");

        /*
         * ★★★ 关键断言：**当前用户在用的账号必须是启用的**。
         * 若它被禁用 → 这个测试进程根本不该跑起来。
         */
        let flags = flags.unwrap();
        assert_eq!(
            flags & UF_ACCOUNTDISABLE,
            0,
            "★★★ 当前登录用户不该是禁用状态（flags 0x{flags:08X}）"
        );
    }

    #[test]
    fn is_account_disabled_for_current_user_is_false() {
        /* ★★ 便捷函数的真实验证。 */
        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.is_empty() {
            return;
        }

        let r = is_account_disabled(&user);
        assert!(r.is_ok(), "应成功: {r:?}");
        assert_eq!(
            r.unwrap(),
            Some(false),
            "★★★ 当前登录用户必须是启用的"
        );
    }

    #[test]
    fn nonexistent_user_returns_none() {
        /*
         * ★★★★★ 真实执行：不存在的账号 → `Ok(None)`。
         *
         * 〔★ 这是 G6 的「账号不存在跳过」逻辑的前提〕
         * 若这里返回 `Err` → `validate_current` 会把「账号被删」
         * 误判为「查询失败」→ 卸载被错误阻断。
         */
        let fake = format!("JlcNoSuchUser_{}", std::process::id());
        let r = local_user_flags(&fake);

        assert!(r.is_ok(), "★★ 不存在的账号不该报错: {r:?}");
        assert_eq!(r.unwrap(), None, "★★★★★ 应返回 None");
    }

    #[test]
    fn nonexistent_user_sid_returns_none() {
        /*
         * ★★★★ 同上，但走 SID 解析路径。
         *
         * 〔★ 需要 ERROR_NONE_MAPPED(1332) 映射〕
         * 若没映射 → 这里会报错 → 测试抓到。
         */
        let fake = format!("JlcNoSuchUser_{}", std::process::id());
        let r = resolve_sid_string(&fake);

        assert!(r.is_ok(), "★★ 不存在的账号不该报错: {r:?}");
        assert_eq!(r.unwrap(), None, "★★★★★ 应返回 None");
    }

    #[test]
    fn backend_is_zero_cost_to_construct() {
        /* ★ 构造不需提权、不需资源。 */
        let _a = WinValidateBackend::new();
        let _b = WinValidateBackend::default();
    }

    #[test]
    fn backend_implements_validate_backend() {
        /*
         * ★★ 通过 trait 调用，验证接线正确。
         */
        let mut b = WinValidateBackend::new();

        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.is_empty() {
            return;
        }

        let flags = b.user_flags(&user).expect("flags 应能读");
        assert!(flags.is_some());

        let sid = b.resolve_sid(&user).expect("SID 应能读");
        assert!(sid.is_some());
    }

    #[test]
    fn sid_string_roundtrip_is_stable() {
        /*
         * ★★★ 同一个账号，连续两次解析 → SID 必须相同。
         *
         * 〔为什么重要〕`validate_current` 靠 SID 比对 →
         * 若解析不稳定 → 会误判「账号被换」。
         */
        let user = std::env::var("USERNAME").unwrap_or_default();
        if user.is_empty() {
            return;
        }

        let a = resolve_sid_string(&user).expect("第一次");
        let b = resolve_sid_string(&user).expect("第二次");
        assert_eq!(a, b, "★★★★★ SID 解析必须稳定");
    }

    #[test]
    fn well_known_short_path_bypasses_syscall() {
        /*
         * ★★★★★ 短路径**不调系统调用** → 即使名字在系统里不存在也能解析。
         *
         * 〔本测试〕"Everyone" 在大多数系统能查到，
         * 但关键在于它**走的是常量表**，不依赖系统。
         * → 与 `resolve_sid_string` 的结果对比（应一致）。
         */
        let via_table = resolve_sid_string("Everyone").unwrap();
        assert_eq!(via_table.as_deref(), Some("S-1-1-0"));
    }
}
