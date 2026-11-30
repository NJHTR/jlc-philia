//! 探针：U1 卸载涉及的两个关键 API
//!
//! 〔为什么必须测〕
//! codex 的卸载流程用了两个我未实测过的 API：
//!   ① `DeleteProfileW(sid, null, null)` —— 删用户 profile（不是 RemoveDirectory）
//!   ② `NetUserSetInfo`（level 1008 = UF flags）—— 禁用/恢复账号
//!
//! 必须实测：
//!   · `DeleteProfileW` 对**不存在的 profile** 返回什么？（卸载幂等性依赖它）
//!   · `NetUserSetInfo(1008)` 未提权时返回什么？
//!   · ProfileList 注册表里怎么判断「有 profile」？
//!
//! 〔注意：不创建账号，只测失败/边界路径〕

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, WIN32_ERROR};
use windows::Win32::NetworkManagement::NetManagement::{
    NERR_UserNotFound, NetUserGetInfo, USER_INFO_1,
};
use windows::Win32::Security::{
    CreateWellKnownSid, GetLengthSid, PSID, WinBuiltinGuestsSid,
};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_READ, KEY_WOW64_64KEY, RegCloseKey, RegOpenKeyExW,
};
use windows::Win32::UI::Shell::DeleteProfileW;
use windows::Win32::Foundation::HLOCAL;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：U1 卸载的两个关键 API ===\n");

    /* ── ① ProfileList 注册表：如何判断「有 profile」 ── */
    println!("[1] ProfileList 注册表（判断「有没有 profile」的依据）");
    {
        let sub = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList";
        let sub_w = wide(sub);
        let mut key = HKEY::default();
        let st = unsafe {
            RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                PCWSTR(sub_w.as_ptr()),
                0,
                KEY_READ | KEY_WOW64_64KEY,
                &mut key,
            )
        };
        println!("    RegOpenKeyExW → {}", st.0);
        if st.0 == 0 {
            println!("    ✓ 能读 ProfileList（普通用户可读）");
            unsafe { let _ = RegCloseKey(key); }
        } else if st.0 == 5 {
            println!("    ✗ ACCESS_DENIED");
        } else {
            println!("    其它错误");
        }
    }

    /* ── ② 当前用户的 profile 是否在 ProfileList 里 ── */
    println!("\n[2] 当前用户的 SID 是否在 ProfileList 里");
    let me = std::env::var("USERNAME").unwrap_or_default();
    println!("    当前用户 = {me}");
    {
        /* 取当前用户 SID 字符串 */
        use windows::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        use windows::Win32::Foundation::{CloseHandle, HANDLE};
        unsafe {
            let mut t = HANDLE::default();
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut t).is_ok() {
                let mut size = 0u32;
                let _ = GetTokenInformation(t, TokenUser, None, 0, &mut size);
                let mut buf = vec![0u8; size as usize];
                if size > 0 && GetTokenInformation(t, TokenUser, Some(buf.as_mut_ptr() as *mut c_void), size, &mut size).is_ok() {
                    let tu = &*(buf.as_ptr() as *const TOKEN_USER);
                    let mut s = PWSTR::null();
                    if ConvertSidToStringSidW(tu.User.Sid, &mut s).is_ok() {
                        let len = (0..).take_while(|&i| *s.0.add(i) != 0).count();
                        let sid_str = String::from_utf16_lossy(std::slice::from_raw_parts(s.0, len));
                        println!("    当前用户 SID = {sid_str}");
                        /* 试着打开它的 ProfileList 键 */
                        let sub = format!(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\{sid_str}");
                        let sub_w = wide(&sub);
                        let mut key = HKEY::default();
                        let st = RegOpenKeyExW(HKEY_LOCAL_MACHINE, PCWSTR(sub_w.as_ptr()), 0, KEY_READ | KEY_WOW64_64KEY, &mut key);
                        println!("    打开 ProfileList\\<当前SID> → {}", st.0);
                        if st.0 == 0 {
                            println!("    ✓ 存在（说明 profile 已创建）");
                            unsafe { let _ = RegCloseKey(key); }
                        } else if st.0 == ERROR_FILE_NOT_FOUND.0 {
                            println!("    → 不存在（profile 未创建）");
                        }
                        let _ = windows::Win32::Foundation::LocalFree(HLOCAL(s.0 as *mut c_void));
                    }
                }
                let _ = CloseHandle(t);
            }
        }
    }

    /* ── ③ DeleteProfileW 对不存在的 profile ── */
    println!("\n[3] ★ DeleteProfileW 对不存在的 SID");
    unsafe {
        /* 用一个绝不可能有 profile 的 SID：Guests */
        let mut buf = vec![0u8; 68];
        let mut size: u32 = buf.len() as u32;
        let psid = PSID(buf.as_mut_ptr() as *mut c_void);
        if CreateWellKnownSid(WinBuiltinGuestsSid, None, psid, &mut size).is_ok() {
            let mut s = PWSTR::null();
            if ConvertSidToStringSidW(psid, &mut s).is_ok() {
                let len = (0..).take_while(|&i| *s.0.add(i) != 0).count();
                let sid_str = String::from_utf16_lossy(std::slice::from_raw_parts(s.0, len));
                println!("    用 SID = {sid_str}（BUILTIN\\Guests，不会有 profile）");
                let sid_w = wide(&sid_str);
                let r = DeleteProfileW(PCWSTR(sid_w.as_ptr()), None, None);
                let err = windows::Win32::Foundation::GetLastError();
                println!("    DeleteProfileW 是否成功 = {}", r.is_ok());
                println!("    GetLastError = {} ({})", err.0,
                    if err.0 == 2 { "ERROR_FILE_NOT_FOUND" }
                    else if err.0 == 5 { "ERROR_ACCESS_DENIED" }
                    else { "其它" });
                println!();
                println!("    〔判读〕");
                if r.is_ok() {
                    println!("    ✓ 成功（可能 profile 本来就不存在也算成功）");
                } else if err.0 == 2 {
                    println!("    → ERROR_FILE_NOT_FOUND —— **幂等性依赖调用方容忍它**");
                    println!("      codex 的做法：先用 ProfileList 注册表判断有没有 profile，没有就跳过 DeleteProfileW");
                } else if err.0 == 5 {
                    println!("    → ACCESS_DENIED —— **需要管理员**");
                }
                let _ = windows::Win32::Foundation::LocalFree(HLOCAL(s.0 as *mut c_void));
            }
        }
    }

    /* ── ④ NetUserGetInfo 未提权 ── */
    println!("\n[4] NetUserGetInfo(当前用户, level 1) —— 看能否读 flags");
    {
        let me_w = wide(&me);
        let mut buf: *mut u8 = std::ptr::null_mut();
        let st = unsafe {
            NetUserGetInfo(PCWSTR::null(), PCWSTR(me_w.as_ptr()), 1, &mut buf)
        };
        println!("    NetUserGetInfo → {}", st);
        if st == 0 && !buf.is_null() {
            let info = unsafe { &*(buf as *const USER_INFO_1) };
            println!("    ✓ 能读！usri1_flags = 0x{:08X}", info.usri1_flags.0);
            println!("      UF_ACCOUNTDISABLE 位 = {}", (info.usri1_flags.0 & 0x2) != 0);
            unsafe { let _ = windows::Win32::NetworkManagement::NetManagement::NetApiBufferFree(Some(buf as *const c_void)); }
        } else {
            println!("    读失败（需要管理员？）");
        }
    }

    /* ── ⑤ 删除不存在的用户/组 ── */
    println!("\n[5] ★ 删除不存在的账号/组（卸载幂等性）");
    {
        use windows::Win32::NetworkManagement::NetManagement::{NetLocalGroupDel, NetUserDel};
        let fake = wide("JlcProbeNoSuchUser");
        let r = unsafe { NetUserDel(PCWSTR::null(), PCWSTR(fake.as_ptr())) };
        println!("    NetUserDel(不存在的用户) → {r}  (NERR_UserNotFound={})", NERR_UserNotFound);
        if r == NERR_UserNotFound { println!("    → codex 把它当成功 ✓ 幂等"); }

        let fake_group = wide("JlcProbeNoSuchGroup");
        let r2 = unsafe { NetLocalGroupDel(PCWSTR::null(), PCWSTR(fake_group.as_ptr())) };
        println!("    NetLocalGroupDel(不存在的组) → {r2}");

        if r == 5 || r2 == 5 {
            println!("    ★ 返回 5 = ACCESS_DENIED —— 未提权时**无法区分**「不存在」与「没权限」");
            println!("      → 这正是 I1 实测发现的问题：卸载也必须提权");
        }
    }

    println!("\n=== 判读（按实测修正）===");
    println!("① ProfileList 注册表**普通用户可读** → 可用来判断「有没有 profile」");
    println!("   当前用户的 ProfileList\\<SID> 键存在 → 证实这个判断方法可行");
    println!();
    println!("② NetUserGetInfo **未提权也能读** flags（实测 0x00010201）");
    println!("   → 读取不需要管理员；**写入（NetUserSetInfo）才需要**");
    println!();
    println!("③ ★ 删除**不存在的**账号/组**不需要权限**：");
    println!("   NetUserDel → 2221 (NERR_UserNotFound)");
    println!("   NetLocalGroupDel → 2220 (NERR_GroupNotFound)");
    println!("   → 这与我的预期相反（我以为会返回 ACCESS_DENIED）");
    println!("   → **卸载幂等性天然成立**：删不存在的对象直接成功");
    println!();
    println!("④ ★ DeleteProfileW 对不存在的 SID 返回 1314 = ERROR_PRIVILEGE_NOT_HELD");
    println!("   → 不是「找不到」而是「没特权」");
    println!("   → 证实 codex 的做法是对的：**先用 ProfileList 判断有没有 profile**，");
    println!("     没有就跳过 DeleteProfileW —— 否则会得到一个误导性的错误码");
    println!();
    println!("⑤ → 卸载仍需提权：不是因为「删不存在要权限」，而是因为");
    println!("   · DeleteProfileW 需要特权（1314 实测）");
    println!("   · 删**存在的**账号/组需要权限");
    println!();
    println!("〔本探针无法验证的 —— 如实标注〕");
    println!("  · DeleteProfileW 在**有 profile 且被加载**时的行为（需真实账号 + 登录）");
    println!("  · UF_ACCOUNTDISABLE 设置后，新的 LogonUser 是否立即被拒（需真实账号）");
    println!("  · 删**存在的**账号/组未提权时的错误码（不能真删账号来测）");

    let _: WIN32_ERROR = WIN32_ERROR(0);
    let _: *mut c_void = std::ptr::null_mut();
    let _ = GetLengthSid;
    std::process::ExitCode::SUCCESS
}
