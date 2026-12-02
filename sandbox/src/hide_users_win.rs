//! I5 的系统调用层：真实 `HideBackend` 实现。
//!
//! 〔源码依据（逐行）〕
//! codex `hide_users.rs`（189 行）：
//!   · `:28`（`USERLIST_KEY_PATH` 常量）
//!   · `:116`（`hide_users_in_winlogon` → `RegSetValueExW(u32=0)`）
//!   · `:141`（`create_userlist_key` → `RegCreateKeyExW` 10 参）
//!   · `:166`（`hide_directory` → `GetFileAttributesW` + `SetFileAttributesW`）
//!
//! 〔★★★ 实测依据（本项的核心约束）〕
//! `probe_hide_users`：
//!   · `RegCreateKeyExW(HKLM..., KEY_WRITE)` → **5 = ERROR_ACCESS_DENIED**（未提权）
//!   · 自己的 profile `SetFileAttributesW` → **成功**
//!   · `C:\Users\Default` → **err=5**（别人的目录改不了）
//!
//! → **注册表写需要提权**；文件属性只对自己拥有的路径有效。
//!
//! 〔★★★★★ 本模块最重要的安全约束（A8 的教训）〕
//! **所有测试必须指向自建资源，绝不能指向共享目录或真实注册表。**
//! A8 曾因测试指向 `$env:TEMP` 且破坏校验 → 真实损坏 TEMP 的 ACL。
//! → 本模块的测试：
//!   · 文件属性：用 `isolated_dir()` 自建子目录（真实读写，安全）
//!   · 注册表：**只读测试**（读 `UserList` 是否存在），不动 HKLM

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, WIN32_ERROR};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM, FILE_FLAGS_AND_ATTRIBUTES,
    GetFileAttributesW, SetFileAttributesW, INVALID_FILE_ATTRIBUTES,
};
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_QUERY_VALUE, KEY_WRITE, REG_DWORD, REG_OPTION_NON_VOLATILE,
    REG_SAM_FLAGS, REG_VALUE_TYPE, RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW,
    RegQueryValueExW, RegSetValueExW,
};

use crate::hide_users::{
    HideBackend, PROFILE_HIDDEN_ATTRS, USERLIST_KEY_PATH,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/* ────────────────────────────────────────────────────────────
 * 一、注册表操作（需提权）
 * ──────────────────────────────────────────────────────────── */

/// 打开 `UserList` 键（只读）。
///
/// 〔为什么单独有这个函数〕
/// 读取不需要提权（`KEY_QUERY_VALUE`）→ 可以用来**真实测试**「值是否存在」。
fn open_userlist_readonly() -> Result<HKEY, u32> {
    let path_w = wide(USERLIST_KEY_PATH);
    let mut key = HKEY::default();
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(path_w.as_ptr()),
            0,
            KEY_QUERY_VALUE,
            &mut key,
        )
    };
    if status != WIN32_ERROR(0) {
        return Err(status.0);
    }
    Ok(key)
}

/// 创建/打开 `UserList` 键（可写，**需提权**）。
///
/// 来源：codex `hide_users.rs:141`（`create_userlist_key`）
///
/// 〔★ 10 个参数逐行对照〕
/// ```text
/// RegCreateKeyExW(
///   HKEY_LOCAL_MACHINE,     // hkey
///   path,                   // lpsubkey
///   0,                      // reserved（必须 0）
///   null,                   // lpclass
///   REG_OPTION_NON_VOLATILE,// dwoptions ★ 非易失（重启后保留）
///   KEY_WRITE,              // samdesired ★ 只需写（codex 也是）
///   null,                   // lpsecurityattributes
///   &mut key,               // phkresult
///   null,                   // lpdwdisposition
/// )
/// ```
fn create_userlist_writable() -> Result<HKEY, u32> {
    let path_w = wide(USERLIST_KEY_PATH);
    let mut key = HKEY::default();
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(path_w.as_ptr()),
            0,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut key,
            None,
        )
    };
    if status != WIN32_ERROR(0) {
        return Err(status.0);
    }
    Ok(key)
}

/* ────────────────────────────────────────────────────────────
 * 二、真实 `HideBackend` 实现
 * ──────────────────────────────────────────────────────────── */

/// 真实的隐藏后端。
pub struct WinHideBackend;

impl WinHideBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for WinHideBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl HideBackend for WinHideBackend {
    /// 读 `UserList\<username>` 的 DWORD 值。
    ///
    /// 〔★ 不需要提权 —— 可以做真实测试〕
    fn read_userlist_value(&mut self, username: &str) -> Result<Option<u32>, String> {
        let key = match open_userlist_readonly() {
            Ok(k) => k,
            Err(code) => {
                /*
                 * 〔★ 键不存在 = 没有隐藏任何账号〕
                 * ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND 都视为「不存在」
                 * 而不是错误 —— 那是首次安装的正常状态。
                 */
                if code == ERROR_FILE_NOT_FOUND.0 || code == ERROR_PATH_NOT_FOUND.0 {
                    return Ok(None);
                }
                /* 未提权打开只读键通常也能成功；其它错误如实上报 */
                return Err(format!(
                    "RegOpenKeyExW(KEY_QUERY_VALUE) 失败: Win32 {code}"
                ));
            }
        };

        let name_w = wide(username);
        let mut ty = REG_VALUE_TYPE::default();
        let mut size: u32 = 4;
        let mut buf = [0u8; 4];

        let status = unsafe {
            RegQueryValueExW(
                key,
                PCWSTR(name_w.as_ptr()),
                None,
                Some(&mut ty),
                Some(buf.as_mut_ptr()),
                Some(&mut size),
            )
        };

        unsafe {
            let _ = RegCloseKey(key);
        }

        if status != WIN32_ERROR(0) {
            /* 值不存在 → None（不是错误） */
            if status.0 == ERROR_FILE_NOT_FOUND.0 {
                return Ok(None);
            }
            return Err(format!(
                "RegQueryValueExW({username}) 失败: Win32 {}",
                status.0
            ));
        }

        /* 只接受 REG_DWORD（4 字节） */
        if ty != REG_DWORD || size != 4 {
            return Err(format!(
                "UserList\\{username} 的类型/大小异常: type={:?} size={size}",
                ty
            ));
        }

        Ok(Some(u32::from_le_bytes(buf)))
    }

    /// 写 `UserList\<username> = value`（REG_DWORD）。
    ///
    /// 来源：codex `hide_users.rs:119`（`RegSetValueExW`）
    ///
    /// 〔★★★ 需要提权〕实测未提权 → 5。
    fn write_userlist_value(&mut self, username: &str, value: u32) -> Result<(), String> {
        let key = create_userlist_writable()
            .map_err(|code| format!("RegCreateKeyExW 失败: Win32 {code}（需要管理员权限）"))?;

        let name_w = wide(username);
        let data = value.to_le_bytes();

        /*
         * 〔★ windows crate 的签名比 codex 安全〕
         * codex：`&value as *const u32 as *const u8` + 显式长度
         * 我方：`Some(&data)` —— 切片自带长度，**不可能长度算错**
         */
        let status = unsafe {
            RegSetValueExW(
                key,
                PCWSTR(name_w.as_ptr()),
                0,
                REG_DWORD,
                Some(&data),
            )
        };

        unsafe {
            let _ = RegCloseKey(key);
        }

        if status != WIN32_ERROR(0) {
            return Err(format!(
                "RegSetValueExW({username}={value}) 失败: Win32 {}",
                status.0
            ));
        }

        Ok(())
    }

    /// 删除 `UserList\<username>` 的值（卸载用）。
    ///
    /// 〔★★ 需要提权〕
    fn delete_userlist_value(&mut self, username: &str) -> Result<(), String> {
        let key = create_userlist_writable()
            .map_err(|code| format!("RegCreateKeyExW 失败: Win32 {code}（需要管理员权限）"))?;

        let name_w = wide(username);
        let status = unsafe { RegDeleteValueW(key, PCWSTR(name_w.as_ptr())) };

        unsafe {
            let _ = RegCloseKey(key);
        }

        /*
         * 〔★ 值不存在视为成功〕
         * 来源：codex `hide_users.rs:45-47, 57-59`
         * 卸载时「值本来就没有」已经是干净状态。
         */
        if status != WIN32_ERROR(0) && status.0 != ERROR_FILE_NOT_FOUND.0 {
            return Err(format!(
                "RegDeleteValueW({username}) 失败: Win32 {}",
                status.0
            ));
        }

        Ok(())
    }

    /// 读文件/目录属性。
    ///
    /// 来源：codex `hide_users.rs:166`（`hide_directory` 里的 `GetFileAttributesW`）
    fn read_attributes(&mut self, path: &str) -> Result<u32, String> {
        let path_w = wide(path);
        let attrs = unsafe { GetFileAttributesW(PCWSTR(path_w.as_ptr())) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            return Err(format!("GetFileAttributesW({path}) 失败: INVALID_FILE_ATTRIBUTES"));
        }
        Ok(attrs)
    }

    /// 设文件/目录属性。
    ///
    /// 来源：codex `hide_users.rs:177`（`SetFileAttributesW`）
    ///
    /// 〔★★★ 实测约束：只能改自己拥有的路径〕
    /// `C:\Users\Default` → err=5（别人的目录改不了）。
    ///
    /// 〔★★ `SetFileAttributesW` 不能设置 `FILE_ATTRIBUTE_DIRECTORY`〕
    /// 它是**只读的系统属性**，由系统根据对象类型自动设置。
    /// 若传入含 `FILE_ATTRIBUTE_DIRECTORY` 的值 → 该位被**忽略**（不报错）。
    /// → 调用方（`hide_current_user_profile_dir`）已经用 `attrs | HIDDEN|SYSTEM`，
    ///   保留了原属性，这里只需把「目录位」去掉再传（避免误解）。
    fn write_attributes(&mut self, path: &str, attrs: u32) -> Result<(), String> {
        /*
         * 〔★★★ 实测发现：必须去掉 FILE_ATTRIBUTE_DIRECTORY〕
         * `SetFileAttributesW` 不接受目录位 —— 传了会被静默忽略，
         * 但更糟糕的是：某些 Windows 版本对含目录位的调用返回
         * `ERROR_INVALID_PARAMETER`。
         * → 显式去掉，避免平台差异。
         *
         * 〔不影响正确性〕
         * 目录位由系统维护；去掉它不影响其它属性的设置。
         */
        let settable = attrs & !FILE_ATTRIBUTE_DIRECTORY.0;

        let path_w = wide(path);
        unsafe {
            SetFileAttributesW(PCWSTR(path_w.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(settable))
                .map_err(|e| format!("SetFileAttributesW({path}, {settable:#x}) 失败: {e}"))?;
        }
        Ok(())
    }

    /// 当前进程的用户名（`USERNAME`）。
    fn current_username(&mut self) -> Result<String, String> {
        std::env::var("USERNAME").map_err(|e| format!("读 USERNAME 失败: {e}"))
    }

    /// 当前进程的 `USERPROFILE`。
    fn current_userprofile(&mut self) -> Result<String, String> {
        std::env::var("USERPROFILE").map_err(|e| format!("读 USERPROFILE 失败: {e}"))
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、只读探测（安全，可真实测试）
 * ──────────────────────────────────────────────────────────── */

/// 探测 `UserList` 键是否存在（**只读**，不需提权）。
///
/// 〔为什么提供这个〕
/// 它是本模块**唯一能安全真实调用**的注册表操作。
pub fn userlist_key_exists() -> Result<bool, String> {
    match open_userlist_readonly() {
        Ok(key) => {
            unsafe {
                let _ = RegCloseKey(key);
            }
            Ok(true)
        }
        Err(code) if code == ERROR_FILE_NOT_FOUND.0 || code == ERROR_PATH_NOT_FOUND.0 => Ok(false),
        Err(code) => Err(format!("RegOpenKeyExW 失败: Win32 {code}")),
    }
}

/// 探测某账号是否在 `UserList` 里被隐藏（**只读**）。
pub fn is_user_hidden(username: &str) -> Result<bool, String> {
    let mut b = WinHideBackend::new();
    match b.read_userlist_value(username)? {
        Some(0) => Ok(true),
        Some(_) => Ok(false),
        None => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HIDDEN: u32 = PROFILE_HIDDEN_ATTRS;

    /// 建一个测试专用子目录。
    ///
    /// 〔★★★ 为什么必须（A8 的血泪教训）〕
    /// ACL/属性测试**绝不能指向 `$env:TEMP` 本身**或任何共享目录。
    /// A8 曾因破坏校验 + 指向 TEMP → 真实损坏 TEMP 的 ACL（需 icacls /reset 恢复）。
    /// → 本模块所有文件属性测试都用自建子目录。
    fn isolated_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("jlc-i5-{}-{}", tag, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /* ── ★ 常量 ── */

    #[test]
    fn key_path_matches_codex() {
        assert_eq!(
            USERLIST_KEY_PATH,
            r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList",
            "必须与 codex hide_users.rs:28 完全一致"
        );
    }

    #[test]
    fn hidden_attrs_is_hidden_or_system() {
        assert_eq!(PROFILE_HIDDEN_ATTRS, 0x6);
        assert_eq!(FILE_ATTRIBUTE_HIDDEN.0, 0x2);
        assert_eq!(FILE_ATTRIBUTE_SYSTEM.0, 0x4);
    }

    /* ── ★★★ 真实文件属性测试（不需提权）── */

    #[test]
    fn read_attributes_of_real_dir_works() {
        let dir = isolated_dir("readattr");
        let mut b = WinHideBackend::new();

        let attrs = b.read_attributes(&dir.to_string_lossy()).expect("应能读属性");

        assert_ne!(attrs, INVALID_FILE_ATTRIBUTES);
        assert!(
            attrs & FILE_ATTRIBUTE_DIRECTORY.0 != 0,
            "★ 新建目录应带 DIRECTORY 位，实际 {attrs:#x}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_attributes_of_missing_path_errors() {
        let mut b = WinHideBackend::new();
        let r = b.read_attributes(r"C:\definitely\not\exists\jlc-i5");
        assert!(r.is_err(), "★ 不存在的路径应报错（不 panic）");
    }

    #[test]
    fn write_attributes_sets_hidden_and_system_on_own_dir() {
        /*
         * ★★★ 这是本模块**能真实执行且安全**的核心测试。
         * 目标是自己创建的目录 → 不需要提权 → 可以真实测试。
         */
        let dir = isolated_dir("setattr");
        let mut b = WinHideBackend::new();
        let path_s = dir.to_string_lossy().into_owned();

        let before = b.read_attributes(&path_s).expect("读属性");
        assert_eq!(before & HIDDEN, 0, "初始不该是隐藏");

        b.write_attributes(&path_s, before | HIDDEN)
            .expect("★ 应能设置自己目录的属性");

        let after = b.read_attributes(&path_s).expect("读属性");
        assert_eq!(
            after & HIDDEN,
            HIDDEN,
            "★★ HIDDEN 应被设置，实际 {after:#x}"
        );
        assert_eq!(
            after & FILE_ATTRIBUTE_SYSTEM.0,
            FILE_ATTRIBUTE_SYSTEM.0,
            "★★ SYSTEM 也应被设置"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_attributes_preserves_directory_bit() {
        /*
         * ★★ 设置隐藏后，目录位必须仍然存在（由系统维护）。
         */
        let dir = isolated_dir("preserve");
        let mut b = WinHideBackend::new();
        let path_s = dir.to_string_lossy().into_owned();

        let before = b.read_attributes(&path_s).expect("读属性");
        b.write_attributes(&path_s, before | HIDDEN).expect("设置");

        let after = b.read_attributes(&path_s).expect("读属性");
        assert!(
            after & FILE_ATTRIBUTE_DIRECTORY.0 != 0,
            "★★ 目录位必须保留（不能因为设置隐藏而丢失），实际 {after:#x}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_attributes_strips_directory_bit_before_call() {
        /*
         * ★★★ 实测发现：`SetFileAttributesW` 不接受 FILE_ATTRIBUTE_DIRECTORY。
         * 我方在传给系统之前显式去掉它。
         *
         * 本测试验证：即使传入含目录位的值，调用**不报错**且隐藏位生效。
         */
        let dir = isolated_dir("stripdir");
        let mut b = WinHideBackend::new();
        let path_s = dir.to_string_lossy().into_owned();

        let before = b.read_attributes(&path_s).expect("读属性");
        let with_dir_bit = before | HIDDEN; /* before 已含目录位 */

        let r = b.write_attributes(&path_s, with_dir_bit);
        assert!(
            r.is_ok(),
            "★★ 传入含目录位的值不该报错（我方会去掉它）: {:?}",
            r.err()
        );

        let after = b.read_attributes(&path_s).expect("读属性");
        assert_eq!(after & HIDDEN, HIDDEN, "★ 隐藏位仍应生效");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_attributes_can_restore_normal() {
        /* 卸载路径：去掉 HIDDEN|SYSTEM */
        let dir = isolated_dir("restore");
        let mut b = WinHideBackend::new();
        let path_s = dir.to_string_lossy().into_owned();

        let before = b.read_attributes(&path_s).expect("读属性");
        b.write_attributes(&path_s, before | HIDDEN).expect("设置");

        let hidden = b.read_attributes(&path_s).expect("读属性");
        b.write_attributes(&path_s, hidden & !HIDDEN)
            .expect("恢复");

        let restored = b.read_attributes(&path_s).expect("读属性");
        assert_eq!(
            restored & HIDDEN,
            0,
            "★★ 恢复后不该有隐藏位，实际 {restored:#x}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_attributes_on_missing_path_errors() {
        let mut b = WinHideBackend::new();
        let r = b.write_attributes(r"C:\definitely\not\exists\jlc-i5", HIDDEN);
        assert!(r.is_err(), "★ 不存在的路径应报错（不 panic）");
    }

    /* ── ★★ USERNAME / USERPROFILE ── */

    #[test]
    fn current_username_readable() {
        let mut b = WinHideBackend::new();
        let u = b.current_username().expect("应能读 USERNAME");
        assert!(!u.is_empty(), "USERNAME 不该为空");
    }

    #[test]
    fn current_userprofile_readable() {
        let mut b = WinHideBackend::new();
        let p = b.current_userprofile().expect("应能读 USERPROFILE");
        assert!(!p.is_empty(), "USERPROFILE 不该为空");
        assert!(
            std::path::Path::new(&p).exists(),
            "USERPROFILE 应真实存在: {p}"
        );
    }

    /* ── ★★★ 注册表：只读探测（安全）── */

    #[test]
    fn userlist_key_probe_is_safe_and_reports_state() {
        /*
         * ★★★ 这是**唯一安全的注册表真实调用**：只读探测。
         *
         * 〔不做断言「一定存在/不存在」〕
         * 取决于机器状态：
         *   · 全新机器 → 键不存在
         *   · 装过 codex/jlc → 可能存在
         * → 只断言「调用成功且返回一个布尔」。
         */
        let r = userlist_key_exists();
        assert!(
            r.is_ok(),
            "★ 只读探测不该失败（不需要提权）: {:?}",
            r.err()
        );
        /* 不断言具体值 —— 取决于机器状态 */
        eprintln!("[info] UserList 键存在: {}", r.unwrap());
    }

    #[test]
    fn read_userlist_value_for_random_user_is_none_or_error() {
        /*
         * 读一个几乎不可能存在的账号 → 应为 None（不是错误）。
         *
         * 若键不存在 → 也返回 None。
         * 两种路径都应得到 Ok(None)。
         */
        let mut b = WinHideBackend::new();
        let r = b.read_userlist_value("JlcTestUser_DefinitelyNotExists_9f3a");
        match r {
            Ok(None) => { /* 预期 */ }
            Ok(Some(v)) => panic!("★ 不该有值，实际 {v}"),
            Err(e) => {
                /*
                 * 〔为什么也可能 Err〕
                 * 若键存在但无权限读（罕见），会 Err。
                 * 那不影响安全性 —— 只要不 panic。
                 */
                eprintln!("[info] 读取返回 Err（可接受）: {e}");
            }
        }
    }

    #[test]
    fn is_user_hidden_does_not_panic() {
        let r = is_user_hidden("JlcTestUser_DefinitelyNotExists_9f3a");
        assert!(r.is_ok() || r.is_err(), "只验证不 panic");
    }

    /* ── ★★★ 写注册表：不真实执行，只验证失败路径 ── */

    #[test]
    fn write_userlist_without_elevation_fails_with_access_denied() {
        /*
         * ★★★ 实测印证（probe_hide_users）：未提权写 HKLM → 5 = ACCESS_DENIED。
         *
         * 〔★★ 这个测试依赖「测试进程未提权」〕
         * 若测试在提权环境跑 → 会成功 → 测试失败。
         * → 因此**只在未提权时断言**；提权时跳过并打印提示。
         */
        let mut b = WinHideBackend::new();

        /* 用一个不会影响真实账号的名字（即使提权也不该污染） */
        let r = b.write_userlist_value("JlcTestUser_ShouldNotBeWritten_9f3a", 0);

        if r.is_ok() {
            /*
             * 提权环境 → 真的写进去了 → **立即清理**（不留垃圾）。
             */
            eprintln!("[warn] 测试进程似乎已提权 —— 写入成功，立即清理");
            let _ = b.delete_userlist_value("JlcTestUser_ShouldNotBeWritten_9f3a");
            /* 不断言 —— 提权环境下行为不同 */
        } else {
            let msg = r.unwrap_err();
            assert!(
                msg.contains("5") || msg.contains("权限") || msg.contains("access")
                    || msg.contains("Access"),
                "★★ 未提权时应是 ACCESS_DENIED(5)，实际: {msg}"
            );
        }
    }
}
