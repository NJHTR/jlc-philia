//! 探针：桌面对象的生命周期 —— 句柄关闭后桌面还在吗？
//!
//! 〔为什么必须测〕
//! P3 测试 `create_then_open_by_name` 失败：CreateDesktopW → CloseDesktop → OpenDesktopW
//! 返回 ERROR_FILE_NOT_FOUND(0x80070002)。
//!
//! 这有两种解释：
//!   ① 桌面对象在最后句柄关闭时**被销毁** → 必须先建后开（缓存必须持有句柄）
//!   ② 我的 open 有 bug（如权限不足、名字错）
//!
//! **必须实测区分。**
//!
//! 〔为什么这决定设计〕
//! 我在 P3 设计里写了「缓存只存名字，句柄由调用方按需 open」——
//! 若①成立，这个设计**是错的**：桌面会在缓存写入后立刻消失。
//! codex 的 `SHARED_PRIVATE_DESKTOPS` 存的是 `PrivateDesktop`（**持有句柄**），
//! 正是为了保活。

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, HLOCAL, LocalFree};
use windows::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_WINDOW_OBJECT, SetEntriesInAclW, SetSecurityInfo,
    TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACE_FLAGS, ACL, DACL_SECURITY_INFORMATION, GetLengthSid, GetTokenInformation, PSID,
    TOKEN_ACCESS_MASK, TOKEN_ALL_ACCESS, TokenGroups,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, CreateDesktopW, DESKTOP_CONTROL_FLAGS, HDESK, OpenDesktopW,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;
const DESKTOP_PARTICIPANT_ACCESS: u32 = DESKTOP_ALL_ACCESS & !(0x0004_0000 | 0x0008_0000 | 0x0001_0000);

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn find_logon_sid() -> Result<Vec<u8>, String> {
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut token,
        )
        .map_err(|e| format!("OpenProcessToken: {e}"))?;

        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, TokenGroups, None, 0, &mut needed);
        if needed == 0 {
            let _ = CloseHandle(token);
            return Err("TokenGroups 长度 0".into());
        }
        let mut buf = vec![0u8; needed as usize];
        let ok = GetTokenInformation(
            token,
            TokenGroups,
            Some(buf.as_mut_ptr() as *mut c_void),
            needed,
            &mut needed,
        );
        let _ = CloseHandle(token);
        ok.map_err(|e| format!("GetTokenInformation: {e}"))?;

        let count = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        for i in 0..count {
            let base = 8 + i * 16;
            if base + 16 > buf.len() {
                break;
            }
            let sid_ptr = usize::from_le_bytes([
                buf[base], buf[base + 1], buf[base + 2], buf[base + 3],
                buf[base + 4], buf[base + 5], buf[base + 6], buf[base + 7],
            ]) as *mut c_void;
            let attrs = u32::from_le_bytes([
                buf[base + 8], buf[base + 9], buf[base + 10], buf[base + 11],
            ]);
            if attrs & 0xC000_0000 == 0xC000_0000 && !sid_ptr.is_null() {
                let len = GetLengthSid(PSID(sid_ptr)) as usize;
                let mut out = vec![0u8; len];
                std::ptr::copy_nonoverlapping(sid_ptr as *const u8, out.as_mut_ptr(), len);
                return Ok(out);
            }
        }
        Err("找不到 logonSid".into())
    }
}

fn create_desktop(name: &str, set_dacl: bool) -> Result<HDESK, String> {
    let n = wide(name);
    let h = unsafe {
        CreateDesktopW(
            PCWSTR(n.as_ptr()),
            PCWSTR::null(),
            None,
            DESKTOP_CONTROL_FLAGS(0),
            DESKTOP_ALL_ACCESS,
            None,
        )
    }
    .map_err(|e| format!("CreateDesktopW: {e} (err={})", unsafe { GetLastError().0 }))?;

    if h.is_invalid() {
        return Err(format!("CreateDesktopW 空句柄 err={}", unsafe { GetLastError().0 }));
    }

    if set_dacl {
        if let Err(e) = unsafe { grant(h) } {
            unsafe { let _ = CloseDesktop(h); }
            return Err(e);
        }
    }

    Ok(h)
}

unsafe fn grant(handle: HDESK) -> Result<(), String> {
    let sid = find_logon_sid()?;
    let mut ea: EXPLICIT_ACCESS_W = std::mem::zeroed();
    ea.grfAccessPermissions = DESKTOP_ALL_ACCESS;
    ea.grfAccessMode = GRANT_ACCESS;
    ea.grfInheritance = ACE_FLAGS(0);
    ea.Trustee = TRUSTEE_W {
        pMultipleTrustee: std::ptr::null_mut(),
        MultipleTrusteeOperation:
            windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
        TrusteeForm: TRUSTEE_IS_SID,
        TrusteeType: TRUSTEE_IS_UNKNOWN,
        ptstrName: windows::core::PWSTR(sid.as_ptr() as *mut u16),
    };

    let mut new_dacl: *mut ACL = std::ptr::null_mut();
    let code = SetEntriesInAclW(Some(std::slice::from_ref(&ea)), None, &mut new_dacl);
    if code.0 != 0 {
        return Err(format!("SetEntriesInAclW: err={}", code.0));
    }
    let sc = SetSecurityInfo(
        HANDLE(handle.0),
        SE_WINDOW_OBJECT,
        DACL_SECURITY_INFORMATION,
        None,
        None,
        Some(new_dacl),
        None,
    );
    if !new_dacl.is_null() {
        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
    }
    if sc.0 != 0 {
        return Err(format!("SetSecurityInfo: err={}", sc.0));
    }
    Ok(())
}

fn try_open(name: &str) -> Result<HDESK, String> {
    let n = wide(name);
    unsafe {
        match OpenDesktopW(
            PCWSTR(n.as_ptr()),
            DESKTOP_CONTROL_FLAGS(0),
            false,
            DESKTOP_PARTICIPANT_ACCESS,
        ) {
            Ok(h) if !h.is_invalid() => Ok(h),
            Ok(_) => Err(format!("空句柄 err={}", GetLastError().0)),
            Err(e) => Err(format!("{e} (err={})", GetLastError().0)),
        }
    }
}

fn main() -> std::process::ExitCode {
    let base = format!("JlcProbeLifecycle-{}", std::process::id());

    println!("=== 探针：桌面对象生命周期 ===\n");

    /* ── ① 持有句柄期间能否 open ── */
    println!("[1] 创建后**持有句柄**，再按名字 open");
    {
        let name = format!("{base}-1");
        let h = match create_desktop(&name, true) {
            Ok(h) => h,
            Err(e) => { println!("    创建失败: {e}"); return std::process::ExitCode::from(1); }
        };
        println!("    创建成功");
        match try_open(&name) {
            Ok(h2) => {
                println!("    ✓ open 成功（持有期间可打开）");
                unsafe { let _ = CloseDesktop(h2); }
            }
            Err(e) => println!("    ✗ open 失败: {e}"),
        }
        unsafe { let _ = CloseDesktop(h); }
        println!("    已关闭创建句柄");
    }

    /* ── ② 关闭句柄后再 open ── */
    println!("\n[2] ★ 关闭**最后一个句柄**后再 open");
    {
        let name = format!("{base}-2");
        let h = match create_desktop(&name, true) {
            Ok(h) => h,
            Err(e) => { println!("    创建失败: {e}"); return std::process::ExitCode::from(1); }
        };
        println!("    创建成功，立刻关闭句柄");
        unsafe { let _ = CloseDesktop(h); }

        std::thread::sleep(std::time::Duration::from_millis(50));
        match try_open(&name) {
            Ok(h2) => {
                println!("    ✓ open 仍成功 → 桌面对象**在句柄关闭后存活**");
                println!("      ⇒ 可以「只存名字」");
                unsafe { let _ = CloseDesktop(h2); }
            }
            Err(e) => {
                println!("    ✗ open 失败: {e}");
                println!("      ⇒ ★★★ 桌面对象**随最后句柄关闭而销毁**");
                println!("      ⇒ 缓存**必须持有句柄**，只存名字是错的（codex 正是这样做的）");
            }
        }
    }

    /* ── ③ 不设 DACL 时（对照） ── */
    println!("\n[3] 对照：建桌面但**不设 DACL**，持有句柄后 open");
    {
        let name = format!("{base}-3");
        let h = match create_desktop(&name, false) {
            Ok(h) => h,
            Err(e) => { println!("    创建失败: {e}"); return std::process::ExitCode::from(1); }
        };
        match try_open(&name) {
            Ok(h2) => { println!("    ✓ open 成功（默认 DACL 也允许自己）"); unsafe { let _ = CloseDesktop(h2); } }
            Err(e) => println!("    ✗ open 失败: {e}（说明必须设 DACL 授 logonSid）"),
        }
        unsafe { let _ = CloseDesktop(h); }
    }

    println!("\n=== 判读 ===");
    println!("若 [2] 失败 → 桌面对象随最后句柄关闭而销毁 → **缓存必须持有句柄**");
    println!("若 [2] 成功 → 可以只存名字");

    std::process::ExitCode::SUCCESS
}
