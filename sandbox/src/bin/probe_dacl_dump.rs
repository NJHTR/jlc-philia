//! 探针：逐条 dump DACL 的 ACE —— 看看我的解析读到的到底是什么。
//!
//! 〔为什么需要〕
//! 强验证说"当前用户有完全控制"，但 icacls 显示当前用户 SID **不在** ACE 列表里。
//! 两者矛盾 —— 必须查清是我的解析错了，还是 icacls 的输出不全。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    ConvertSidToStringSidW, GetNamedSecurityInfoW, SE_FILE_OBJECT,
};
use windows::Win32::Security::{
    DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetTokenInformation, PSECURITY_DESCRIPTOR, PSID,
    TOKEN_QUERY, TOKEN_USER, TokenUser, ACL,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const FILE_ALL_ACCESS: u32 = 0x001F_01FF;

fn wide(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

fn sid_to_string(sid: PSID) -> String {
    unsafe {
        let mut p: PWSTR = PWSTR::null();
        if ConvertSidToStringSidW(sid, &mut p).is_err() {
            return "<转换失败>".to_string();
        }
        let mut n = 0usize;
        while *p.0.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n));
        let _ = LocalFree(HLOCAL(p.0 as *mut c_void));
        s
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

fn main() -> std::process::ExitCode {
    let path = std::env::args().nth(1).unwrap_or_else(|| {
        std::env::temp_dir().to_string_lossy().to_string()
    });

    println!("=== 逐条 dump DACL 的 ACE ===\n");
    println!("目标: {path}");

    let my_sid = current_user_sid();
    println!(
        "\n当前用户 SID: {}",
        my_sid
            .as_ref()
            .map(|s| sid_to_string(PSID(s.as_ptr() as *mut c_void)))
            .unwrap_or_else(|| "<拿不到>".to_string())
    );

    unsafe {
        let w = wide(&path);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let code: WIN32_ERROR = GetNamedSecurityInfoW(
            PCWSTR(w.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut dacl),
            None,
            &mut sd,
        );
        if code.0 != 0 {
            println!("GetNamedSecurityInfoW 失败: {}", code.0);
            return std::process::ExitCode::SUCCESS;
        }
        if dacl.is_null() {
            println!("DACL 是 NULL（表示所有人完全控制）");
            let _ = LocalFree(HLOCAL(sd.0));
            return std::process::ExitCode::SUCCESS;
        }

        let p = dacl as *const u8;
        let ace_count = u16::from_le_bytes([*p.add(4), *p.add(5)]);
        println!("\nAceCount = {ace_count}\n");

        let mut matched = 0usize;
        for i in 0..ace_count {
            let mut ace_ptr: *mut c_void = std::ptr::null_mut();
            if GetAce(dacl, i as u32, &mut ace_ptr).is_err() || ace_ptr.is_null() {
                println!("  [{i}] GetAce 失败");
                continue;
            }
            let b = ace_ptr as *const u8;
            let ace_type = *b;
            let ace_flags = *b.add(1);
            let ace_size = u16::from_le_bytes([*b.add(2), *b.add(3)]);
            let mask = u32::from_le_bytes([*b.add(4), *b.add(5), *b.add(6), *b.add(7)]);
            let ace_sid = PSID(b.add(8) as *mut c_void);

            let sid_str = sid_to_string(ace_sid);
            let is_mine = match &my_sid {
                Some(s) => EqualSid(ace_sid, PSID(s.as_ptr() as *mut c_void)).is_ok(),
                None => false,
            };
            if is_mine {
                matched += 1;
            }

            let has_full = (mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS;
            println!(
                "  [{i}] type=0x{ace_type:02X} flags=0x{ace_flags:02X} size={ace_size} mask=0x{mask:08X} full={has_full} mine={is_mine}  {sid_str}"
            );
        }

        println!("\n[结论]");
        println!("  匹配当前用户 SID 的 ACE 数: {matched}");
        println!("  → 若 matched > 0，强验证返回 true 是**正确的**");
        println!("  → 若 matched == 0，强验证返回 true 是 **bug**");

        let _ = LocalFree(HLOCAL(sd.0));
    }

    std::process::ExitCode::SUCCESS
}
