//! 探针：私有桌面 + 受限令牌能否正常运行？
//!
//! 〔为什么必须测〕
//! codex 的私有桌面只在 elevated 路径用。我们不知道：
//!   ① 私有桌面本身能否建、能否授 SID
//!   ② 用私有桌面起进程能否成功
//!   ③ ★ 私有桌面 + **受限令牌** 组合能否成功（P3 可行性的核心）
//!
//! 若 ③ 失败 → 私有桌面与我们的 restricted token 架构不兼容 → P3 要做不同设计。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{
    CloseHandle, GetLastError, HANDLE, HLOCAL, LocalFree, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_WINDOW_OBJECT, SetEntriesInAclW, SetSecurityInfo,
    TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACE_FLAGS, ACL, CREATE_RESTRICTED_TOKEN_FLAGS, DISABLE_MAX_PRIVILEGE,
    DACL_SECURITY_INFORMATION, GetTokenInformation, PSID, SID_AND_ATTRIBUTES, TOKEN_DUPLICATE,
    TOKEN_QUERY, TOKEN_USER, TokenUser, WRITE_RESTRICTED,
};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, CreateDesktopW, DESKTOP_CONTROL_FLAGS, HDESK,
};

/*
 * 〔为什么自己定义〕
 * windows-0.58 的 StationsAndDesktops 里没有 DESKTOP_ALL_ACCESS 常量
 * （只有各个 DESKTOP_* 单独的位）。codex 用的是自己拼的常量
 * （desktop.rs:69-81）—— 我们同样自己拼。
 */
const DESKTOP_ALL_ACCESS: u32 = 0x000F_01FF;
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken,
    PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTUPINFOW, WaitForSingleObject,
};

const WAIT_MS: u32 = 8000;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn explain(c: u32) -> &'static str {
    match c {
        0 => "OK",
        5 => "ERROR_ACCESS_DENIED",
        87 => "ERROR_INVALID_PARAMETER",
        1314 => "ERROR_PRIVILEGE_NOT_HELD",
        _ => "(其它)",
    }
}


/// 从 TokenGroups 里取 logonSid。
///
/// 〔为什么必须要〕
/// 受限令牌访问 WinSta0/桌面需要 logonSid。
/// 生产代码（main.rs 的 find_logon_sid）同样取它。
///
/// 〔offset 是 8 不是 4〕
/// TOKEN_GROUPS { ULONG GroupCount; SID_AND_ATTRIBUTES Groups[] }
/// 4 字节 count + 4 字节对齐 = 8。用 4 会读到错误的位置。
fn find_logon_sid(token: HANDLE) -> Option<Vec<u8>> {
    unsafe {
        let mut needed: u32 = 0;
        let _ = GetTokenInformation(token, windows::Win32::Security::TokenGroups, None, 0, &mut needed);
        if needed == 0 { return None; }
        let mut buf = vec![0u8; needed as usize];
        if GetTokenInformation(
            token,
            windows::Win32::Security::TokenGroups,
            Some(buf.as_mut_ptr() as *mut c_void),
            needed,
            &mut needed,
        ).is_err() { return None; }

        let count = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        const OFFSET: usize = 8;
        const STRIDE: usize = 16;      // sizeof(SID_AND_ATTRIBUTES) on x64
        for i in 0..count {
            let base = OFFSET + i * STRIDE;
            if base + STRIDE > buf.len() { break; }
            let sid_ptr = usize::from_le_bytes([
                buf[base], buf[base+1], buf[base+2], buf[base+3],
                buf[base+4], buf[base+5], buf[base+6], buf[base+7],
            ]) as *mut c_void;
            let attrs = u32::from_le_bytes([buf[base+8], buf[base+9], buf[base+10], buf[base+11]]);
            if attrs & 0xC000_0000 == 0xC000_0000 && !sid_ptr.is_null() {
                let len = windows::Win32::Security::GetLengthSid(PSID(sid_ptr)) as usize;
                let mut out = vec![0u8; len];
                std::ptr::copy_nonoverlapping(sid_ptr as *const u8, out.as_mut_ptr(), len);
                return Some(out);
            }
        }
        None
    }
}

fn current_user_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            size,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let len = windows::Win32::Security::GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), len);
        Some(sid)
    }
}

fn create_private_desktop(grant_sid: &[u8]) -> Result<(HDESK, String), String> {
    unsafe {
        let name = format!("JlcProbeDesktop-{:032x}", std::process::id() as u128);
        let name_w = wide(&name);

        let h = match CreateDesktopW(
            PCWSTR(name_w.as_ptr()),
            PCWSTR::null(),
            None,
            DESKTOP_CONTROL_FLAGS(0),
            DESKTOP_ALL_ACCESS,
            None,
        ) {
            Ok(h) => h,
            Err(e) => return Err(format!("CreateDesktopW 失败: {e}")),
        };

        let trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(grant_sid.as_ptr() as *mut u16),
        };
        let mut ea: EXPLICIT_ACCESS_W = std::mem::zeroed();
        ea.grfAccessPermissions = DESKTOP_ALL_ACCESS;
        ea.grfAccessMode = GRANT_ACCESS;
        ea.grfInheritance = ACE_FLAGS(0);
        ea.Trustee = trustee;

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code = SetEntriesInAclW(Some(std::slice::from_ref(&ea)), None, &mut new_dacl);
        if code.0 != 0 {
            let _ = CloseDesktop(h);
            return Err(format!("SetEntriesInAclW 失败 err={}", code.0));
        }

        /* ★ SE_WINDOW_OBJECT 而非 SE_FILE_OBJECT */
        let sc = SetSecurityInfo(
            HANDLE(h.0),
            SE_WINDOW_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(new_dacl),
            None,
        );
        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
        if sc.0 != 0 {
            let _ = CloseDesktop(h);
            return Err(format!("SetSecurityInfo 失败 err={}", sc.0));
        }

        Ok((h, name))
    }
}

fn make_restricted_token() -> Result<HANDLE, String> {
    unsafe {
        let mut token = HANDLE::default();
        /* ★ 必须 TOKEN_ALL_ACCESS（诊断确认；TOKEN_QUERY|TOKEN_DUPLICATE 会让后续 CreateProcess 失败） */
        if OpenProcessToken(
            GetCurrentProcess(),
            windows::Win32::Security::TOKEN_ACCESS_MASK(
                windows::Win32::Security::TOKEN_ALL_ACCESS.0,
            ),
            &mut token,
        )
        .is_err()
        {
            return Err(format!("OpenProcessToken 失败 err={}", GetLastError().0));
        }

        let mut me = match current_user_sid() {
            Some(s) => s,
            None => {
                let _ = CloseHandle(token);
                return Err("拿不到当前用户 SID".into());
            }
        };
        /* Everyone = S-1-1-0 */
        let mut everyone: Vec<u8> = vec![0x01, 0x01, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];

        /*
         * 〔restricting SID 的组合〕
         * 生产代码用 [logonSid, Everyone, workspaceSid]。
         * 探针没有 workspaceSid（那是工作区派生的），
         * 但 **logonSid 必须有** —— 缺它受限令牌访问不了 WinSta0。
         */
        let mut logon = match find_logon_sid(token) {
            Some(s) => s,
            None => {
                let _ = CloseHandle(token);
                return Err("拿不到 logonSid".into());
            }
        };

        let sids = [
            SID_AND_ATTRIBUTES {
                Sid: PSID(logon.as_mut_ptr() as *mut c_void),
                Attributes: 0,
            },
            SID_AND_ATTRIBUTES {
                Sid: PSID(everyone.as_mut_ptr() as *mut c_void),
                Attributes: 0,
            },
        ];
        let _ = &mut me;

        let mut restricted = HANDLE::default();
        let flags =
            CREATE_RESTRICTED_TOKEN_FLAGS(DISABLE_MAX_PRIVILEGE.0 | WRITE_RESTRICTED.0);
        let r = windows::Win32::Security::CreateRestrictedToken(
            token,
            flags,
            None,
            None,
            Some(&sids),
            &mut restricted,
        );
        let _ = CloseHandle(token);
        if r.is_err() {
            return Err(format!("CreateRestrictedToken 失败 err={}", GetLastError().0));
        }
        Ok(restricted)
    }
}

fn run_on_desktop(token: Option<HANDLE>, desktop: &str) -> String {
    unsafe {
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut d = wide(desktop);
        si.lpDesktop = PWSTR(d.as_mut_ptr());

        let mut cmd = wide("cmd.exe /c echo PROBE_OK");
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();

        let tok = token.unwrap_or(HANDLE::default());
        let r = CreateProcessAsUserW(
            tok,
            PCWSTR::null(),
            PWSTR(cmd.as_mut_ptr()),
            None,
            None,
            false,
            PROCESS_CREATION_FLAGS(0),
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        );
        if r.is_err() {
            let e = GetLastError().0;
            return format!("CreateProcessAsUserW 失败 err={e} ({})", explain(e));
        }

        let wait = WaitForSingleObject(pi.hProcess, WAIT_MS);
        let mut code = 0u32;
        let _ = GetExitCodeProcess(pi.hProcess, &mut code);
        let _ = CloseHandle(pi.hProcess);
        let _ = CloseHandle(pi.hThread);

        if wait != WAIT_OBJECT_0 {
            return format!("超时未退出（{WAIT_MS}ms）");
        }
        if code == 0 {
            "OK（exit=0）".to_string()
        } else {
            format!("跑起来但 exit={code}")
        }
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 私有桌面可行性探针 ===\n");

    let me = match current_user_sid() {
        Some(s) => {
            println!("[1] 当前用户 SID 拿到（{} 字节）", s.len());
            s
        }
        None => {
            println!("[1] ✗ 拿不到当前用户 SID");
            return std::process::ExitCode::from(1);
        }
    };

    println!("\n[2] 建私有桌面 + 授当前用户 SID");
    let (hdesk, name) = match create_private_desktop(&me) {
        Ok(v) => {
            println!("    ✓ 成功，桌面名: {}", v.1);
            v
        }
        Err(e) => {
            println!("    ✗ {}", e);
            return std::process::ExitCode::from(1);
        }
    };
    let priv_desktop = format!("winsta0\\{}", name);

    println!("\n[3] 当前令牌 + 私有桌面");
    let r3 = run_on_desktop(None, &priv_desktop);
    println!("    {r3}");

    println!("\n[4] 当前令牌 + winsta0\\default（对照）");
    let r4 = run_on_desktop(None, "winsta0\\default");
    println!("    {r4}");

    println!("\n[5] ★ 受限令牌 + 私有桌面");
    let r5 = match make_restricted_token() {
        Ok(tok) => {
            let r = run_on_desktop(Some(tok), &priv_desktop);
            unsafe { let _ = CloseHandle(tok); }
            r
        }
        Err(e) => format!("受限令牌构造失败: {e}"),
    };
    println!("    {r5}");

    println!("\n[6] 受限令牌 + winsta0\\default（对照）");
    let r6 = match make_restricted_token() {
        Ok(tok) => {
            let r = run_on_desktop(Some(tok), "winsta0\\default");
            unsafe { let _ = CloseHandle(tok); }
            r
        }
        Err(e) => format!("受限令牌构造失败: {e}"),
    };
    println!("    {r6}");

    let _ = unsafe { CloseDesktop(hdesk) };

    println!("\n=== 判读 ===");
    let ok = |s: &str| s.contains("OK");
    println!("[3] 私有桌面 + 当前令牌 : {}", if ok(&r3) { "PASS" } else { "FAIL" });
    println!("[4] default  + 当前令牌 : {}", if ok(&r4) { "PASS" } else { "FAIL" });
    println!("[5] 私有桌面 + 受限令牌 : {}", if ok(&r5) { "PASS" } else { "FAIL" });
    println!("[6] default  + 受限令牌 : {}", if ok(&r6) { "PASS" } else { "FAIL" });
    println!();
    if ok(&r3) && ok(&r5) {
        println!("**私有桌面可用，且与受限令牌兼容。** → P3 照 codex 设计实现。");
    } else if ok(&r3) && !ok(&r5) {
        println!("**私有桌面与受限令牌不兼容。** → P3 只能在 non-restricted/elevated 用。");
    } else if !ok(&r3) {
        println!("**私有桌面本身起不来进程。** → P3 暂不可行。");
    }

    std::process::ExitCode::SUCCESS
}
