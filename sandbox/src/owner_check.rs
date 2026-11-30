//! A11：ACL 变更前的所有者校验。
//!
//! 〔为什么需要〕
//! 给一个目录授 ACE 是**修改它的访问控制**。
//! 若目录的所有者不是我们、也不是可信主体，
//! 那可能是别人有意设置的安全边界 —— 我们不该擅自改。
//!
//! 〔源码依据〕
//! codex-rs/windows-sandbox-rs/src/acl.rs:300 `path_has_trusted_system_owner`
//!   → 检「所有者 ∈ {Administrators, SYSTEM, TrustedInstaller}」
//!
//! 〔★★★ 我方对 codex 的关键修正〕
//! codex 的判据**只认三个系统主体**。
//! 但**正常用户自己建的目录，所有者就是自己** —— 不是这三个。
//! 若照抄，`can_safely_mutate` 会对**所有正常场景返回 false** → 沙箱完全不能用。
//!
//! codex 的 `path_has_trusted_system_owner` 是给 **shadow check** 用的
//! （检查「系统目录是否被可信主体拥有」），不是给「能不能改」用的。
//!
//! → 我方判据：**所有者 == 当前用户** *或* **所有者 ∈ 可信主体**。
//!
//! 〔实测依据〕
//! probe_sid 证实：
//!   · LookupAccountNameW("Administrators") → S-1-5-32-544（成功）
//!   · LookupAccountNameW("SYSTEM") → S-1-5-18（成功）
//!   · LookupAccountNameW("TrustedInstaller") → **失败**（它是服务 SID，不是账号）
//!     → 必须硬编码 S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    ConvertStringSidToSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows::Win32::Security::{
    ACL, DACL_SECURITY_INFORMATION, EqualSid, GetLengthSid, OWNER_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR, PSID,
};

/// TrustedInstaller 的 SID。
///
/// 〔为什么硬编码而不是 LookupAccountNameW〕
/// 实测（probe_sid）：`LookupAccountNameW("TrustedInstaller")` **失败** ——
/// 它是服务 SID（`S-1-5-80-...`），不是本地账号。
/// → 只能硬编码。
///
/// 来源：codex-rs/windows-sandbox-rs/src/acl.rs（`TRUSTED_INSTALLER_SID`）
pub const TRUSTED_INSTALLER_SID: &str =
    "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

/// 判定结果。
///
/// 〔为什么用枚举而不是 bool〕
/// 「所有者不可信」与「读不到所有者」需要**不同处置**：
///   - `NotTrusted` → grant 拒绝（`Ok(false)` 语义），但诊断只是警告
///   - `ReadFailed` → 阻断（无法判断就不能操作）
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OwnerVerdict {
    /// 所有者是**当前用户** —— 我们自己的目录，可以改。
    SelfOwned,
    /// 所有者是**可信系统主体**（SYSTEM / Administrators / TrustedInstaller）。
    TrustedSystem,
    /// 所有者是**别的用户或组** —— 不该改。
    NotTrusted { owner_sid: String },
}

impl OwnerVerdict {
    /// 是否可以安全地修改这个目录的 DACL？
    pub fn can_mutate(&self) -> bool {
        matches!(self, Self::SelfOwned | Self::TrustedSystem)
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

/// 把 SID 字符串转成字节缓冲。
fn sid_from_string(s: &str) -> Result<Vec<u8>, String> {
    let w: Vec<u16> = s.encode_utf16().chain(std::iter::once(0)).collect();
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

/// 把当前进程用户令牌里的 SID 取出来。
fn current_user_sid() -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Security::{
        GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
            .map_err(|e| format!("OpenProcessToken 失败: {e}"))?;

        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 {
            let _ = windows::Win32::Foundation::CloseHandle(token);
            return Err("GetTokenInformation(TokenUser) 返回 0 长度".to_string());
        }

        let mut buf = vec![0u8; size as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            size,
            &mut size,
        );
        let _ = windows::Win32::Foundation::CloseHandle(token);
        ok.map_err(|e| format!("GetTokenInformation(TokenUser) 失败: {e}"))?;

        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let len = GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), len);
        Ok(sid)
    }
}

/// 读路径的所有者 SID（字节）。
fn read_owner_sid(path: &Path) -> Result<Vec<u8>, String> {
    let w = wide(path);
    unsafe {
        let mut owner: PSID = PSID::default();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();

        let code: WIN32_ERROR = GetNamedSecurityInfoW(
            PCWSTR(w.as_ptr()),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            None,
            None,
            &mut descriptor,
        );

        if code.0 != 0 {
            if !descriptor.0.is_null() {
                let _ = LocalFree(HLOCAL(descriptor.0));
            }
            return Err(format!(
                "GetNamedSecurityInfoW(OWNER) 失败，路径 {}，错误码 {}",
                path.display(),
                code.0
            ));
        }

        if owner.0.is_null() {
            if !descriptor.0.is_null() {
                let _ = LocalFree(HLOCAL(descriptor.0));
            }
            return Err(format!("路径 {} 没有所有者", path.display()));
        }

        let len = GetLengthSid(owner) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(owner.0 as *const u8, sid.as_mut_ptr(), len);

        if !descriptor.0.is_null() {
            let _ = LocalFree(HLOCAL(descriptor.0));
        }
        Ok(sid)
    }
}

/// 把 SID 转成可读字符串（诊断用）。
///
/// 失败时返回十六进制，保证总能显示点东西。
pub fn sid_to_string(sid: &[u8]) -> String {
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::core::PWSTR;

    unsafe {
        let mut s = PWSTR::null();
        if ConvertSidToStringSidW(PSID(sid.as_ptr() as *mut c_void), &mut s).is_err() {
            return format!("<sid {} bytes>", sid.len());
        }
        let len = (0..).take_while(|&i| *s.0.add(i) != 0).count();
        let out = String::from_utf16_lossy(std::slice::from_raw_parts(s.0, len));
        let _ = LocalFree(HLOCAL(s.0 as *mut c_void));
        out
    }
}

/// 两个 SID 是否相等。
fn sid_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    /* EqualSid 返回 Result<()>：Ok = 相等，Err = 不等 */
    unsafe {
        EqualSid(
            PSID(a.as_ptr() as *mut c_void),
            PSID(b.as_ptr() as *mut c_void),
        )
        .is_ok()
    }
}

/// 判定路径的所有者是否允许我们修改它的 DACL。
///
/// 〔判据（我方修正）〕
/// `所有者 == 当前用户` **或** `所有者 ∈ {SYSTEM, Administrators, TrustedInstaller}`
///
/// 来源：codex acl.rs:300（三个可信主体）+ 我方修正（加「自己」）
pub fn check_owner(path: &Path) -> Result<OwnerVerdict, String> {
    let owner = read_owner_sid(path)?;

    /* ① 自己拥有 → 可以改 */
    let me = current_user_sid()?;
    if sid_eq(&owner, &me) {
        return Ok(OwnerVerdict::SelfOwned);
    }

    /* ② 可信系统主体 → 可以改 */
    let mut trusted: Vec<Vec<u8>> = Vec::new();
    /* SYSTEM = S-1-5-18，Administrators = S-1-5-32-544（实测可查） */
    for name in ["SYSTEM", "Administrators"] {
        if let Ok(s) = resolve_sid(name) {
            trusted.push(s);
        }
    }
    /* TrustedInstaller 必须硬编码（实测 LookupAccountNameW 失败） */
    if let Ok(s) = sid_from_string(TRUSTED_INSTALLER_SID) {
        trusted.push(s);
    }

    if trusted.iter().any(|t| sid_eq(&owner, t)) {
        return Ok(OwnerVerdict::TrustedSystem);
    }

    /* ③ 其它 → 不可信 */
    Ok(OwnerVerdict::NotTrusted {
        owner_sid: sid_to_string(&owner),
    })
}

/// `check_owner` 的布尔版本：是否可以安全修改。
pub fn can_mutate_acl(path: &Path) -> Result<bool, String> {
    Ok(check_owner(path)?.can_mutate())
}

/// 用账号名解析 SID。
///
/// 〔为什么用英文 canonical 名〕
/// 实测（probe_sid）：`LookupAccountNameW("Administrators")` 在中文系统上也成功 ——
/// Windows 内置账号有语言无关的 canonical 名。
/// 而 `LookupAccountNameW("管理员")` **失败**。
fn resolve_sid(name: &str) -> Result<Vec<u8>, String> {
    use windows::Win32::Security::LookupAccountNameW;
    use windows::Win32::Security::{SID_NAME_USE, SID};

    let w: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let mut sid_size = 0u32;
        let mut domain_size = 0u32;
        let mut sid_use = SID_NAME_USE::default();

        /* 第一次调用拿大小 */
        let _ = LookupAccountNameW(
            PCWSTR::null(),
            PCWSTR(w.as_ptr()),
            PSID::default(),
            &mut sid_size,
            windows::core::PWSTR::null(),
            &mut domain_size,
            &mut sid_use,
        );

        if sid_size == 0 {
            return Err(format!("LookupAccountNameW({name}) 拿不到 SID 大小"));
        }

        let mut sid_buf = vec![0u8; sid_size as usize];
        let mut domain_buf = vec![0u16; domain_size as usize];

        LookupAccountNameW(
            PCWSTR::null(),
            PCWSTR(w.as_ptr()),
            PSID(sid_buf.as_mut_ptr() as *mut c_void),
            &mut sid_size,
            windows::core::PWSTR(domain_buf.as_mut_ptr()),
            &mut domain_size,
            &mut sid_use,
        )
        .map_err(|e| format!("LookupAccountNameW({name}) 失败: {e}"))?;

        sid_buf.truncate(sid_size as usize);
        Ok(sid_buf)
    }
}

/* 让未使用的 import 不报警 */
#[allow(dead_code)]
fn _unused(_: *mut ACL, _: u32, _: u32) {}
const _: u32 = DACL_SECURITY_INFORMATION.0;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusted_installer_sid_parses() {
        let s = sid_from_string(TRUSTED_INSTALLER_SID).expect("TrustedInstaller SID 应能解析");
        assert!(s.len() > 8, "SID 至少 8 字节，实际 {}", s.len());
        assert_eq!(s[0], 1, "SID revision 应为 1");
        /*
         * 〔为什么是 6 不是 5〕
         * S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464
         * 分解：rev=1, authority=5, 子授权 = [80, 956008885, 3418522649,
         *       1831038044, 1853292631, 2271478464] 共 **6** 个。
         *
         * 我最初凭印象写成 5，实测失败。
         * → 改成实测值（这是「不猜测」的应用）。
         */
        assert_eq!(s[1], 6, "子授权计数应为 6（实测值）");
        /* 字节数 = 8 头 + 4 × 6 = 32 */
        assert_eq!(s.len(), 8 + 4 * 6, "SID 字节数应为 32");
    }

    #[test]
    fn resolve_system_sid() {
        let s = resolve_sid("SYSTEM").expect("SYSTEM 应能解析");
        assert_eq!(sid_to_string(&s), "S-1-5-18");
    }

    #[test]
    fn resolve_administrators_sid() {
        let s = resolve_sid("Administrators").expect("Administrators 应能解析");
        assert_eq!(sid_to_string(&s), "S-1-5-32-544");
    }

    #[test]
    fn sid_string_roundtrip() {
        let s = sid_from_string("S-1-5-18").unwrap();
        assert_eq!(sid_to_string(&s), "S-1-5-18");
    }

    #[test]
    fn current_user_sid_is_readable() {
        let me = current_user_sid().expect("应能读到当前用户 SID");
        let s = sid_to_string(&me);
        assert!(s.starts_with("S-1-"), "SID 字符串应以 S-1- 开头，实际 {s}");
    }

    #[test]
    fn self_owned_directory_is_mutable() {
        /* 临时目录是我们自己建的 → 所有者是当前用户 */
        let dir = std::env::temp_dir().join(format!("jlc-owner-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let v = check_owner(&dir).expect("应能判定");
        assert!(
            matches!(v, OwnerVerdict::SelfOwned),
            "自己建的目录应判定为 SelfOwned，实际 {v:?}"
        );
        assert!(v.can_mutate());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn system_directory_is_trusted() {
        /* C:\Windows 的所有者是 SYSTEM 或 TrustedInstaller */
        let v = check_owner(Path::new(r"C:\Windows")).expect("应能判定 C:\\Windows");
        assert!(
            matches!(v, OwnerVerdict::TrustedSystem),
            "C:\\Windows 应判定为 TrustedSystem，实际 {v:?}"
        );
        assert!(v.can_mutate());
    }

    #[test]
    fn missing_path_returns_err() {
        let r = check_owner(Path::new(r"C:\definitely\not\here\xyz"));
        assert!(r.is_err(), "不存在的路径应返回 Err（读不到 ≠ 不可信）");
    }

    #[test]
    fn owner_verdict_can_mutate_semantics() {
        assert!(OwnerVerdict::SelfOwned.can_mutate());
        assert!(OwnerVerdict::TrustedSystem.can_mutate());
        assert!(!OwnerVerdict::NotTrusted {
            owner_sid: "S-1-5-21-1".into()
        }
        .can_mutate());
    }
}
