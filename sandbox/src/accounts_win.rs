//! I1 的 Win32 实现（真实 `SysApi`）。
//!
//! 〔★ 重要：本模块的代码**不会在本会话里被执行**〕
//! 它调用需要提权的 `NetUserAdd` / `NetLocalGroupAdd`。
//! 实测（probe_account）：未提权时两者都返回 `ERROR_ACCESS_DENIED(5)`。
//! → 逻辑已由 `accounts.rs` 的 mock 测试完整覆盖；
//!   真实调用由调用方在提权上下文中触发（需用户明确授权安装）。
//!
//! 〔源码依据〕
//!   · codex `winutil.rs:226` `ensure_sandbox_users_group`
//!   · codex `setup_provisioning/sandbox_users.rs:112` `ensure_local_user`
//!
//! 〔与 codex 的差异〕
//! codex 直接用 `windows_sys` 的裸指针 API；我们用 `windows` crate 的类型化封装。
//! 语义一一对应（状态码原样返回，不做翻译）。

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::NetworkManagement::NetManagement::{
    LOCALGROUP_INFO_1, LOCALGROUP_MEMBERS_INFO_3, NetApiBufferFree, NetLocalGroupAdd,
    NetLocalGroupAddMembers, NetUserAdd, NetUserSetInfo, USER_INFO_1, USER_PRIV_USER,
};
use windows::Win32::Security::{
    CreateWellKnownSid, GetLengthSid, LookupAccountNameW, LookupAccountSidW, PSID, SID_NAME_USE,
    WinBuiltinUsersSid,
};
use windows::Win32::Security::Authorization::ConvertStringSidToSidW;
use windows::Win32::Foundation::LocalFree;
use windows::Win32::Foundation::HLOCAL;

use crate::accounts::{SID_USERS, SysApi, UF_DONT_EXPIRE_PASSWD, UF_SCRIPT};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 真实的 Win32 实现。
pub struct WinSysApi;

impl SysApi for WinSysApi {
    /// `NetLocalGroupAdd`（level 1）。
    ///
    /// 来源：codex `winutil.rs:229-249`
    fn net_local_group_add(&mut self, name: &str, comment: &str) -> u32 {
        let name_w = wide(name);
        let comment_w = wide(comment);

        let info = LOCALGROUP_INFO_1 {
            lgrpi1_name: PWSTR(name_w.as_ptr() as *mut u16),
            lgrpi1_comment: PWSTR(comment_w.as_ptr() as *mut u16),
        };

        let mut param_err = 0u32;
        unsafe {
            NetLocalGroupAdd(
                PCWSTR::null(),
                1,
                &info as *const _ as *const u8,
                Some(&mut param_err),
            )
        }
    }

    /// `NetUserAdd`（level 1）。
    ///
    /// 来源：codex `setup_provisioning/sandbox_users.rs:117-140`
    ///
    /// 〔flags 的构造〕
    /// codex：`UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | new_user_flags`
    /// → 我们由 `accounts::compute_user_flags` 算好传入，这里不重复逻辑。
    fn net_user_add(&mut self, name: &str, password: &str, flags: u32) -> u32 {
        let name_w = wide(name);
        let pwd_w = wide(password);

        let info = USER_INFO_1 {
            usri1_name: PWSTR(name_w.as_ptr() as *mut u16),
            usri1_password: PWSTR(pwd_w.as_ptr() as *mut u16),
            usri1_password_age: 0,
            usri1_priv: USER_PRIV_USER,
            usri1_home_dir: PWSTR::null(),
            usri1_comment: PWSTR::null(),
            usri1_flags: windows::Win32::NetworkManagement::NetManagement::USER_ACCOUNT_FLAGS(
                /* 调用方算好的 flags 与这两个基线合并 */
                flags | UF_SCRIPT | UF_DONT_EXPIRE_PASSWD,
            ),
            usri1_script_path: PWSTR::null(),
        };

        unsafe {
            NetUserAdd(
                PCWSTR::null(),
                1,
                &info as *const _ as *const u8,
                None,
            )
        }
    }

    /// `NetUserSetInfo`（level 1003，**只改密码**）。
    ///
    /// 来源：codex `sandbox_users.rs:144-152`
    ///
    /// 〔为什么是 1003〕
    /// `USER_INFO_1003` 只有 `usri1003_password` 一个字段 →
    /// **只改密码，不碰 flags**（保企业策略）。
    fn net_user_set_password(&mut self, name: &str, password: &str) -> u32 {
        let name_w = wide(name);
        let pwd_w = wide(password);

        let info = windows::Win32::NetworkManagement::NetManagement::USER_INFO_1003 {
            usri1003_password: PWSTR(pwd_w.as_ptr() as *mut u16),
        };

        unsafe {
            NetUserSetInfo(
                PCWSTR::null(),
                PCWSTR(name_w.as_ptr()),
                1003,
                &info as *const _ as *const u8,
                None,
            )
        }
    }

    /// `NetLocalGroupAddMembers`（level 3）。
    ///
    /// 来源：codex `sandbox_users.rs:155-166`
    fn net_local_group_add_member(&mut self, group: &str, member: &str) -> u32 {
        let group_w = wide(group);
        let member_w = wide(member);

        let info = LOCALGROUP_MEMBERS_INFO_3 {
            lgrmi3_domainandname: PWSTR(member_w.as_ptr() as *mut u16),
        };

        unsafe {
            NetLocalGroupAddMembers(
                PCWSTR::null(),
                PCWSTR(group_w.as_ptr()),
                3,
                &info as *const _ as *const u8,
                1,
            )
        }
    }

    /// 解析账号/组的 SID。
    ///
    /// 来源：codex `winutil.rs:253` `resolve_sid`
    ///
    /// 〔codex 有两级：先查知名 SID 表，再 LookupAccountNameW〕
    /// 我们用同样的两级 —— 知名 SID 直接返回，避免本地化/查名失败。
    fn resolve_sid(&mut self, name: &str) -> Result<Vec<u8>, String> {
        /* ① 知名 SID 快速路径（照 codex 的 well_known_sid_str） */
        if let Some(sid_str) = well_known_sid_str(name) {
            return sid_from_string(sid_str);
        }

        /* ② LookupAccountNameW */
        let name_w = wide(name);
        let mut sid_buf = vec![0u8; 68];
        let mut sid_len: u32 = sid_buf.len() as u32;
        let mut domain_buf = vec![0u16; 64];
        let mut domain_len: u32 = domain_buf.len() as u32;
        let mut use_type = SID_NAME_USE::default();

        loop {
            let ok = unsafe {
                LookupAccountNameW(
                    PCWSTR::null(),
                    PCWSTR(name_w.as_ptr()),
                    PSID(sid_buf.as_mut_ptr() as *mut c_void),
                    &mut sid_len,
                    PWSTR(domain_buf.as_mut_ptr()),
                    &mut domain_len,
                    &mut use_type,
                )
            };
            if ok.is_ok() {
                sid_buf.truncate(sid_len as usize);
                return Ok(sid_buf);
            }
            let err = unsafe { windows::Win32::Foundation::GetLastError() };
            /* ERROR_INSUFFICIENT_BUFFER = 122 */
            if err.0 == 122 {
                sid_buf.resize(sid_len as usize, 0);
                domain_buf.resize(domain_len as usize, 0);
                continue;
            }
            return Err(format!("LookupAccountNameW({name}) 失败: err={}", err.0));
        }
    }

    /// 用 SID 字符串查本地化名字。
    ///
    /// 来源：codex `sandbox_users.rs:187` `lookup_account_name_for_sid`
    ///
    /// 〔为什么要这一步〕
    /// `S-1-5-32-545` 在中文系统上叫「Users」还是「用户」取决于系统语言。
    /// `NetLocalGroupAddMembers` 需要**名字**（不是 SID）→ 必须反查。
    fn lookup_name_for_sid(&mut self, sid: &str) -> Result<String, String> {
        let sid_w = wide(sid);
        let mut psid = PSID::default();
        unsafe {
            ConvertStringSidToSidW(PCWSTR(sid_w.as_ptr()), &mut psid)
                .map_err(|e| format!("ConvertStringSidToSidW({sid}) 失败: {e}"))?;
        }

        let mut name_len: u32 = 0;
        let mut domain_len: u32 = 0;
        let mut use_type = SID_NAME_USE::default();

        /* 第一次拿大小 */
        let _ = unsafe {
            LookupAccountSidW(
                PCWSTR::null(),
                psid,
                PWSTR::null(),
                &mut name_len,
                PWSTR::null(),
                &mut domain_len,
                &mut use_type,
            )
        };

        if name_len == 0 {
            unsafe { let _ = LocalFree(HLOCAL(psid.0)); }
            return Err(format!("LookupAccountSidW({sid}) 拿不到名字长度"));
        }

        let mut name_buf = vec![0u16; name_len as usize];
        let mut domain_buf = vec![0u16; (domain_len as usize).max(1)];

        let ok = unsafe {
            LookupAccountSidW(
                PCWSTR::null(),
                psid,
                PWSTR(name_buf.as_mut_ptr()),
                &mut name_len,
                PWSTR(domain_buf.as_mut_ptr()),
                &mut domain_len,
                &mut use_type,
            )
        };
        unsafe { let _ = LocalFree(HLOCAL(psid.0)); }

        ok.map_err(|e| format!("LookupAccountSidW({sid}) 失败: {e}"))?;

        let len = name_buf.iter().position(|&c| c == 0).unwrap_or(name_buf.len());
        Ok(String::from_utf16_lossy(&name_buf[..len]))
    }
}

/// 知名 SID 的快速路径。
///
/// 来源：codex `winutil.rs:288`（`well_known_sid_str`）
///
/// 〔为什么需要〕
/// 实测（probe_sid）：`LookupAccountNameW("Administrators")` 成功，
/// 但 `LookupAccountNameW("管理员")` **失败**。
/// → 用英文 canonical 名 + 直接返回硬编码 SID 最稳（不依赖系统语言）。
fn well_known_sid_str(name: &str) -> Option<&'static str> {
    match name {
        "Administrators" => Some("S-1-5-32-544"),
        "Users" => Some("S-1-5-32-545"),
        "Authenticated Users" => Some("S-1-5-11"),
        "Everyone" => Some("S-1-1-0"),
        "SYSTEM" => Some("S-1-5-18"),
        _ => None,
    }
}

/// SID 字符串 → 字节。
fn sid_from_string(s: &str) -> Result<Vec<u8>, String> {
    let w = wide(s);
    unsafe {
        let mut psid = PSID::default();
        ConvertStringSidToSidW(PCWSTR(w.as_ptr()), &mut psid)
            .map_err(|e| format!("ConvertStringSidToSidW({s}) 失败: {e}"))?;
        let len = GetLengthSid(psid) as usize;
        let mut out = vec![0u8; len];
        std::ptr::copy_nonoverlapping(psid.0 as *const u8, out.as_mut_ptr(), len);
        let _ = LocalFree(HLOCAL(psid.0));
        Ok(out)
    }
}

/// 用 `CreateWellKnownSid` 取 `Users` 组的 SID（备用路径）。
///
/// 〔为什么保留这个〕
/// 若 `ConvertStringSidToSidW` 不可用（极罕见），可用 well-known SID 系列函数。
/// 实测：`CreateWellKnownSid(WinBuiltinUsersSid, ...)` 应返回 `S-1-5-32-545`。
pub fn users_sid_via_well_known() -> Result<Vec<u8>, String> {
    unsafe {
        let mut buf = vec![0u8; 68];
        let mut size: u32 = buf.len() as u32;
        let psid = PSID(buf.as_mut_ptr() as *mut c_void);
        CreateWellKnownSid(WinBuiltinUsersSid, None, psid, &mut size)
            .map_err(|e| format!("CreateWellKnownSid(WinBuiltinUsersSid) 失败: {e}"))?;
        let len = GetLengthSid(psid) as usize;
        buf.truncate(len);
        Ok(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn well_known_table_covers_five_names() {
        assert_eq!(well_known_sid_str("Administrators"), Some("S-1-5-32-544"));
        assert_eq!(well_known_sid_str("Users"), Some("S-1-5-32-545"));
        assert_eq!(well_known_sid_str("Authenticated Users"), Some("S-1-5-11"));
        assert_eq!(well_known_sid_str("Everyone"), Some("S-1-1-0"));
        assert_eq!(well_known_sid_str("SYSTEM"), Some("S-1-5-18"));
        assert_eq!(well_known_sid_str("JlcSandboxUsers"), None, "自定义名字不该命中");
    }

    #[test]
    fn users_sid_via_well_known_matches_sid_string() {
        let via_well_known = users_sid_via_well_known().expect("应能取 Users SID");
        let via_string = sid_from_string(SID_USERS).expect("应能解析 SID 字符串");
        assert_eq!(
            via_well_known, via_string,
            "两条路径应得到同一 SID（S-1-5-32-545）"
        );
    }

    #[test]
    fn resolve_sid_uses_well_known_fast_path() {
        /* 不接触系统（well_known 分支）→ 应在任何权限下成功 */
        let mut api = WinSysApi;
        let sid = api.resolve_sid("Administrators").expect("知名名应走快速路径");
        /*
         * 〔字节数推导（我最初写 12，实测失败后修正）〕
         * SID 布局：8 字节头（rev + 子授权计数 + 6 字节 authority）
         *          + 4 字节 × 子授权个数
         *
         * S-1-5-32-544 → rev=1, authority=5, 子授权=[32, 544] → **2 个**
         *             → 8 + 4×2 = **16 字节**
         *
         * 我最初误记成 12（那是 S-1-5-18 这类只有 1 个子授权的 SID）。
         */
        assert_eq!(sid.len(), 16, "S-1-5-32-544 是 16 字节（2 个子授权）");
        assert_eq!(sid[0], 1, "SID revision");
        assert_eq!(sid[1], 2, "子授权计数（32-544 是 2 个）");
    }

    #[test]
    fn sid_byte_sizes_match_sub_authority_counts() {
        /* 逐条验证字节数与子授权数的关系 */
        let mut api = WinSysApi;
        for (name, expected_len, expected_subs) in [
            ("Administrators", 16usize, 2u8), // S-1-5-32-544
            ("Users", 16, 2),                 // S-1-5-32-545
            ("SYSTEM", 12, 1),                // S-1-5-18
            ("Everyone", 12, 1),              // S-1-1-0
            ("Authenticated Users", 12, 1),   // S-1-5-11
        ] {
            let sid = api.resolve_sid(name).expect("知名名应成功");
            assert_eq!(sid.len(), expected_len, "{name} 字节数");
            assert_eq!(sid[1], expected_subs, "{name} 子授权计数");
            assert_eq!(
                sid.len(),
                8 + 4 * (sid[1] as usize),
                "{name} 字节数应 = 8 + 4×子授权数"
            );
        }
    }

    #[test]
    fn sid_from_string_rejects_garbage() {
        let r = sid_from_string("not-a-sid");
        assert!(r.is_err(), "非法 SID 字符串应报错");
    }

    #[test]
    fn lookup_users_name_succeeds_without_admin() {
        /* LookupAccountSidW 不需要提权 → 应在当前会话成功 */
        let mut api = WinSysApi;
        let name = api.lookup_name_for_sid(SID_USERS);
        match name {
            Ok(n) => {
                assert!(!n.is_empty(), "Users 组名不该为空");
                /* 中文系统可能是「Users」或「用户」—— 不断言具体值 */
            }
            Err(e) => {
                panic!("查询 Users 组名失败（不该需要提权）: {e}");
            }
        }
    }
}
