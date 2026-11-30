//! 诊断：为什么受限令牌 + CreateProcessAsUserW 失败（err=5）？
//!
//! 〔背景〕
//! 上面的 probe_desktop 测出：
//!   [5] 私有桌面 + 受限令牌 → err=5
//!   [6] default + 受限令牌  → err=5
//!
//! **两者都失败 —— 而我们生产代码里 default + 受限令牌是能跑的。**
//! 所以问题在**探针构造**，不是私有桌面。
//!
//! 三个可疑点：
//!   ① restricting SID 里用了「当前用户 SID」—— 那是**别人**的 SID？
//!      不，是我们自己的。但 WRITE_RESTRICTED 要求 restricting SID 是
//!      「可写的 SID」—— 提供当前用户 SID 不等于给写权限。
//!   ② 缺 logonSid —— 生产代码里有，探针里没有
//!   ③ 缺 workspaceSid —— 生产代码里有
//!
//! 〔生产代码的 restricting SID 是三个〕
//!   logonSid + Everyone + workspaceSid
//! 探针只给了两个（当前用户 + Everyone）→ 缺 logonSid。
//! **logonSid 是「能访问桌面/窗口站」的关键** → 缺它 CreateProcessAsUserW 会 err=5。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Security::{
    CREATE_RESTRICTED_TOKEN_FLAGS, DISABLE_MAX_PRIVILEGE, GetTokenInformation, PSID,
    SID_AND_ATTRIBUTES, TOKEN_DUPLICATE, TOKEN_QUERY, TOKEN_USER, TokenGroups, TokenUser,
    WRITE_RESTRICTED,
};
use windows::Win32::System::Threading::{
    CreateProcessAsUserW, GetCurrentProcess, GetExitCodeProcess, OpenProcessToken,
    PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTUPINFOW, WaitForSingleObject,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn token_of(kind: windows::Win32::Security::TOKEN_INFORMATION_CLASS, token: HANDLE) -> Option<Vec<u8>> {
    unsafe {
        let mut size = 0u32;
        let _ = GetTokenInformation(token, kind, None, 0, &mut size);
        if size == 0 { return None; }
        let mut buf = vec![0u8; size as usize];
        let ok = GetTokenInformation(token, kind, Some(buf.as_mut_ptr() as *mut c_void), size, &mut size);
        if ok.is_err() { return None; }
        Some(buf)
    }
}

fn user_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() { return None; }
        let buf = token_of(TokenUser, token)?;
        let tuple = &*(buf.as_ptr() as *const TOKEN_USER);
        let len = windows::Win32::Security::GetLengthSid(tuple.User.Sid) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(tuple.User.Sid.0 as *const u8, sid.as_mut_ptr(), len);
        let _ = CloseHandle(token);
        Some(sid)
    }
}

/// 从 TokenGroups 里取 logonSid（SE_GROUP_LOGON_ID = 0xC0000000）
fn logon_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() { return None; }
        let buf = token_of(TokenGroups, token)?;
        let count = *(buf.as_ptr() as *const u32);
        let base = buf.as_ptr() as usize + 8; /* 4 字节 count + 4 字节对齐 */
        /*
         * SID_AND_ATTRIBUTES { PSID Sid; u32 Attributes; }
         * 在 64 位上 size_of = 16（8 对齐）
         */
        let stride = std::mem::size_of::<SID_AND_ATTRIBUTES>();
        for i in 0..count as usize {
            let entry = base + i * stride;
            let sid_ptr = *(entry as *const *mut c_void);
            let attrs = *((entry + std::mem::size_of::<usize>()) as *const u32);
            if attrs & 0xC000_0000 == 0xC000_0000 && !sid_ptr.is_null() {
                let len = windows::Win32::Security::GetLengthSid(PSID(sid_ptr)) as usize;
                let mut out = vec![0u8; len];
                std::ptr::copy_nonoverlapping(sid_ptr as *const u8, out.as_mut_ptr(), len);
                let _ = CloseHandle(token);
                return Some(out);
            }
        }
        let _ = CloseHandle(token);
        None
    }
}

fn make_token(sids: &mut [Vec<u8>]) -> Result<HANDLE, String> {
    unsafe {
        let mut token = HANDLE::default();
        /* ★ 生产代码用 TOKEN_ALL_ACCESS，不是 TOKEN_QUERY|TOKEN_DUPLICATE */
        if OpenProcessToken(
            GetCurrentProcess(),
            windows::Win32::Security::TOKEN_ACCESS_MASK(
                windows::Win32::Security::TOKEN_ALL_ACCESS.0,
            ),
            &mut token,
        )
        .is_err()
        {
            return Err(format!("OpenProcessToken err={}", GetLastError().0));
        }
        let mut raw: Vec<SID_AND_ATTRIBUTES> = sids
            .iter_mut()
            .map(|s| SID_AND_ATTRIBUTES {
                Sid: PSID(s.as_mut_ptr() as *mut c_void),
                Attributes: 0,
            })
            .collect();
        let mut out = HANDLE::default();
        let flags = CREATE_RESTRICTED_TOKEN_FLAGS(DISABLE_MAX_PRIVILEGE.0 | WRITE_RESTRICTED.0);
        let r = windows::Win32::Security::CreateRestrictedToken(
            token, flags, None, None, Some(&raw), &mut out,
        );
        let _ = CloseHandle(token);
        if r.is_err() { return Err(format!("CreateRestrictedToken err={}", GetLastError().0)); }
        let _ = &mut raw;
        Ok(out)
    }
}

fn run(tok: Option<HANDLE>, desktop: &str, label: &str) {
    unsafe {
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut d = wide(desktop);
        si.lpDesktop = PWSTR(d.as_mut_ptr());
        let mut cmd = wide("cmd.exe /c echo OK");
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let t = tok.unwrap_or(HANDLE::default());
        let r = CreateProcessAsUserW(
            t, PCWSTR::null(), PWSTR(cmd.as_mut_ptr()), None, None, false,
            PROCESS_CREATION_FLAGS(0), None, PCWSTR::null(), &si, &mut pi,
        );
        if r.is_err() {
            println!("    {label}: ✗ err={} ", GetLastError().0);
            return;
        }
        let _ = WaitForSingleObject(pi.hProcess, 8000);
        let mut code = 0u32;
        let _ = GetExitCodeProcess(pi.hProcess, &mut code);
        let _ = CloseHandle(pi.hProcess);
        let _ = CloseHandle(pi.hThread);
        println!("    {label}: ✓ exit={code}");
        let _ = WAIT_OBJECT_0;
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 诊断：受限令牌下 CreateProcessAsUserW err=5 ===\n");

    let me = user_sid().expect("user sid");
    let logon = logon_sid();
    println!("当前用户 SID: {} 字节", me.len());
    println!("logonSid    : {}", logon.as_ref().map(|s| format!("{} 字节", s.len())).unwrap_or_else(|| "✗ 拿不到".into()));

    let mut everyone: Vec<u8> = vec![0x01, 0x01, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];

    /* ① 只用 Everyone */
    println!("\n[1] restricting SID = [Everyone]");
    {
        let mut sids = vec![everyone.clone()];
        match make_token(&mut sids) {
            Ok(t) => { run(Some(t), "winsta0\\default", "default"); unsafe { let _ = CloseHandle(t); } }
            Err(e) => println!("    构造失败: {e}"),
        }
    }

    /* ② Everyone + 当前用户 */
    println!("\n[2] restricting SID = [Everyone, 当前用户]");
    {
        let mut sids = vec![everyone.clone(), me.clone()];
        match make_token(&mut sids) {
            Ok(t) => { run(Some(t), "winsta0\\default", "default"); unsafe { let _ = CloseHandle(t); } }
            Err(e) => println!("    构造失败: {e}"),
        }
    }

    /* ③ ★ Everyone + logonSid（生产代码的做法） */
    println!("\n[3] ★ restricting SID = [Everyone, logonSid]（生产代码的做法）");
    if let Some(ref l) = logon {
        let mut sids = vec![everyone.clone(), l.clone()];
        match make_token(&mut sids) {
            Ok(t) => { run(Some(t), "winsta0\\default", "default"); unsafe { let _ = CloseHandle(t); } }
            Err(e) => println!("    构造失败: {e}"),
        }
    } else {
        println!("    跳过（拿不到 logonSid）");
    }

    /* ④ Everyone + logonSid + 当前用户（三个都放） */
    println!("\n[4] restricting SID = [Everyone, logonSid, 当前用户]");
    if let Some(ref l) = logon {
        let mut sids = vec![everyone.clone(), l.clone(), me.clone()];
        match make_token(&mut sids) {
            Ok(t) => { run(Some(t), "winsta0\\default", "default"); unsafe { let _ = CloseHandle(t); } }
            Err(e) => println!("    构造失败: {e}"),
        }
    }

    /* ⑤ 不放 restricting SID（只 DISABLE_MAX_PRIVILEGE） */
    println!("\n[5] 无 restricting SID（只 DISABLE_MAX_PRIVILEGE）");
    {
        let mut sids: Vec<Vec<u8>> = vec![];
        match make_token(&mut sids) {
            Ok(t) => { run(Some(t), "winsta0\\default", "default"); unsafe { let _ = CloseHandle(t); } }
            Err(e) => println!("    构造失败: {e}"),
        }
    }

    println!("\n=== 判读 ===");
    println!("若 [3] 成功而 [1][2] 失败 → **logonSid 是必需的**（与生产代码一致）");
    println!("若 [5] 成功 → 说明问题只在 restricting SID 的组合");

    std::process::ExitCode::SUCCESS
}
