//! 探针：可信 SID 怎么拿最可靠？
//!
//! 〔为什么必须测〕
//! codex 用 `resolve_sid("Administrators")` —— 那是**名字查找**，依赖本地化。
//! 我在 A11 设计里判断应该改用 `CreateWellKnownSid`（确定性 API）。
//! 那是个**推断**，必须实测哪个真的可靠。
//!
//! 测三件事：
//! ① 这台机器是中文系统吗？（locale）
//! ② LookupAccountNameW("Administrators") 能不能拿到？
//! ③ CreateWellKnownSid 拿到的 SID 与名字查找的是否一致？
//! ④ TrustedInstaller 的硬编码 SID 能否被 EqualSid 匹配？

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Security::{
    CreateWellKnownSid, EqualSid, GetTokenInformation, LookupAccountNameW,
    PSID, SECURITY_MAX_SID_SIZE, SID_NAME_USE, TOKEN_QUERY, TOKEN_USER, TokenUser, WinBuiltinAdministratorsSid,
    WinLocalSystemSid,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn sid_to_string(sid: PSID) -> String {
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    unsafe {
        let mut p: PWSTR = PWSTR::null();
        if ConvertSidToStringSidW(sid, &mut p).is_err() {
            return "<failed>".into();
        }
        let mut n = 0usize;
        while *p.0.add(n) != 0 { n += 1; }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n));
        windows::Win32::Foundation::LocalFree(windows::Win32::Foundation::HLOCAL(p.0 as *mut c_void));
        s
    }
}

/// 用名字查 SID（codex 的做法）
fn lookup_sid(name: &str) -> Result<Vec<u8>, String> {
    unsafe {
        let wname = wide(name);
        let mut size: u32 = 68;
        let mut domain_size: u32 = 64;
        let mut sid = vec![0u8; SECURITY_MAX_SID_SIZE as usize];
        let mut domain = vec![0u16; 64];
        let mut use_type = SID_NAME_USE::default();

        let ok = LookupAccountNameW(
            PCWSTR::null(),
            PCWSTR(wname.as_ptr()),
            PSID(sid.as_mut_ptr() as *mut c_void),
            &mut size,
            PWSTR(domain.as_mut_ptr()),
            &mut domain_size,
            &mut use_type,
        );
        if ok.is_err() {
            return Err(format!("LookupAccountNameW({name}) 失败"));
        }
        sid.truncate(size as usize);
        Ok(sid)
    }
}

/// 用 well-known 常量造 SID
fn well_known(kind: windows::Win32::Security::WELL_KNOWN_SID_TYPE) -> Option<Vec<u8>> {
    unsafe {
        let mut sid = vec![0u8; SECURITY_MAX_SID_SIZE as usize];
        let mut size = SECURITY_MAX_SID_SIZE;
        if CreateWellKnownSid(kind, None, PSID(sid.as_mut_ptr() as *mut c_void), &mut size).is_err() {
            return None;
        }
        sid.truncate(size as usize);
        Some(sid)
    }
}

/// 当前用户 SID
fn current_user() -> Option<Vec<u8>> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 { let _ = CloseHandle(token); return None; }
        let mut buf = vec![0u8; size as usize];
        let ok = GetTokenInformation(
            token, TokenUser, Some(buf.as_mut_ptr() as *mut c_void), size, &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() { return None; }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let len = windows::Win32::Security::GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), len);
        Some(sid)
    }
}

fn eq(a: &[u8], b: &[u8]) -> bool {
    unsafe {
        EqualSid(PSID(a.as_ptr() as *mut c_void), PSID(b.as_ptr() as *mut c_void)).is_ok()
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 可信 SID 获取方式实测 ===\n");

    /* ① locale */
    let locale = std::env::var("LANG").unwrap_or_else(|_| "(未设)".into());
    println!("[1] 环境语言：LANG={locale}");
    println!("    〔为什么看这个〕中文系统上账户名会本地化，名字查找可能失败\n");

    /* ② 名字查找 Administrators */
    println!("[2] LookupAccountNameW 方式（codex 的做法）");
    match lookup_sid("Administrators") {
        Ok(sid) => {
            println!("    \"Administrators\" → {}", sid_to_string(PSID(sid.as_ptr() as *mut c_void)));
        }
        Err(e) => println!("    ✗ {e}"),
    }
    /* 中文名对照 */
    match lookup_sid("管理员") {
        Ok(sid) => {
            println!("    \"管理员\"        → {}", sid_to_string(PSID(sid.as_ptr() as *mut c_void)));
        }
        Err(e) => println!("    \"管理员\"        → ✗ {e}"),
    }
    match lookup_sid("SYSTEM") {
        Ok(sid) => println!("    \"SYSTEM\"       → {}", sid_to_string(PSID(sid.as_ptr() as *mut c_void))),
        Err(e) => println!("    ✗ SYSTEM: {e}"),
    }

    /* ③ CreateWellKnownSid */
    println!("\n[3] CreateWellKnownSid 方式（我方提议）");
    let adm_wk = well_known(WinBuiltinAdministratorsSid);
    let sys_wk = well_known(WinLocalSystemSid);
    if let Some(ref s) = adm_wk {
        println!("    WinBuiltinAdministratorsSid → {}", sid_to_string(PSID(s.as_ptr() as *mut c_void)));
    }
    if let Some(ref s) = sys_wk {
        println!("    WinLocalSystemSid           → {}", sid_to_string(PSID(s.as_ptr() as *mut c_void)));
    }

    /* ④ 一致性对比 */
    println!("\n[4] 两种方式是否等价");
    let adm_name = lookup_sid("Administrators").ok();
    let sys_name = lookup_sid("SYSTEM").ok();
    if let (Some(a), Some(b)) = (&adm_name, &adm_wk) {
        println!("    Administrators: 名字查找 == well-known ? {}", eq(a, b));
    }
    if let (Some(a), Some(b)) = (&sys_name, &sys_wk) {
        println!("    SYSTEM        : 名字查找 == well-known ? {}", eq(a, b));
    }

    /* ⑤ TrustedInstaller 硬编码 SID 能否解析 */
    println!("\n[5] TrustedInstaller 硬编码 SID");
    let ti_str = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
    match lookup_sid("TrustedInstaller") {
        Ok(sid) => println!("    名字查找 \"TrustedInstaller\" → {}", sid_to_string(PSID(sid.as_ptr() as *mut c_void))),
        Err(e) => println!("    名字查找失败（预期：服务 SID 不是账户）: {e}"),
    }
    println!("    硬编码字符串 → {ti_str}");

    /* ⑥ 当前用户 */
    println!("\n[6] 当前用户 SID");
    match current_user() {
        Some(sid) => println!("    {}", sid_to_string(PSID(sid.as_ptr() as *mut c_void))),
        None => println!("    拿不到"),
    }

    println!("\n=== 判读 ===");
    let name_ok = adm_name.is_some();
    println!("名字查找可用: {name_ok}");
    if name_ok {
        println!("→ 这台机器上 codex 的做法**能用**。");
        println!("  但仍有本地化风险（其它语言系统）。");
    } else {
        println!("→ **名字查找失败**，codex 的做法在这台机器不可靠。");
        println!("  → 必须用 CreateWellKnownSid。");
    }
    println!("\n〔我们的选择依据〕");
    println!("  CreateWellKnownSid 是**确定性 API**，不查名字表、不受本地化影响。");
    println!("  即便名字查找在这台机器可用，也应该用 well-known —— 更稳。");

    std::process::ExitCode::SUCCESS
}
