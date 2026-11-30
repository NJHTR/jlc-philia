//! 探针：doctor 的侦察能力（NetUserEnum / FwpmFilterEnum0）。
//!
//! ══════════════════════════════════════════════════
//! 为什么先测
//! ══════════════════════════════════════════════════
//!
//! 第 42 轮实测：`FwpmFilterAdd0` 需要管理员（ERROR_ACCESS_DENIED）。
//! 但**枚举**（`FwpmFilterEnum0`）走另一条权限路径 —— **它可能能读**。
//! 「能写」与「能读」是两种事，必须分开测。
//!
//! `NetUserEnum` 同理：普通用户可以**列出本地用户**，只是不能建。
//!
//! ══════════════════════════════════════════════════
//! 实测结果会决定 doctor 能做到什么
//! ══════════════════════════════════════════════════
//!
//!   · 能枚举 → doctor 能采集真实数据
//!   · 不能枚举 → doctor 只能判定，采集要另想办法（如 `net user` 子进程）

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, WIN32_ERROR};
use windows::Win32::NetworkManagement::NetManagement::{
    NetApiBufferFree, NetLocalGroupEnum, NetUserEnum, LOCALGROUP_INFO_1,
    NET_USER_ENUM_FILTER_FLAGS, USER_INFO_0,
};
use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FwpmEngineClose0, FwpmEngineOpen0, FwpmFilterEnum0, FwpmFreeMemory0, FWPM_FILTER0,
};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Rpc::RPC_C_AUTHN_WINNT;
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

fn explain(code: u32) -> &'static str {
    match code {
        0 => "ERROR_SUCCESS",
        5 => "ERROR_ACCESS_DENIED",
        87 => "ERROR_INVALID_PARAMETER",
        _ => "(未收录)",
    }
}

fn is_elevated() -> Option<bool> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        /*
         * 〔注意〕`TokenElevation` 是 **TOKEN_INFORMATION_CLASS 常量**，
         * 而 `TOKEN_ELEVATION` 才是结构体类型 —— 我第一次写反了。
         */
        let mut e = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            windows::Win32::Security::TokenElevation,
            Some(&mut e as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        Some(e.TokenIsElevated != 0)
    }
}

/// 从 PWSTR 读到第一个 NUL。
fn read_wide(p: windows::core::PWSTR) -> String {
    unsafe {
        if p.is_null() {
            return String::new();
        }
        let mut n = 0usize;
        while *p.0.add(n) != 0 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n))
    }
}

fn enum_users() -> (bool, Vec<String>, u32) {
    unsafe {
        let mut buf: *mut u8 = std::ptr::null_mut();
        let mut read: u32 = 0;
        let mut total: u32 = 0;
        let mut resume: u32 = 0;

        let st: u32 = NetUserEnum(
            PCWSTR::null(),
            0, /* USER_INFO_0：只有名字 */
            NET_USER_ENUM_FILTER_FLAGS(0),
            &mut buf,
            u32::MAX,
            &mut read,
            &mut total,
            Some(&mut resume),
        );
        if st != 0 {
            return (false, Vec::new(), st);
        }

        let mut names = Vec::new();
        let entries = buf as *const USER_INFO_0;
        for i in 0..read {
            let e = &*entries.add(i as usize);
            let s = read_wide(e.usri0_name);
            if !s.is_empty() {
                names.push(s);
            }
        }
        let _ = NetApiBufferFree(Some(buf as *const c_void));
        (true, names, 0)
    }
}

fn enum_groups() -> (bool, Vec<String>, u32) {
    unsafe {
        let mut buf: *mut u8 = std::ptr::null_mut();
        let mut read: u32 = 0;
        let mut total: u32 = 0;
        /*
         * 〔为什么 resume 是 usize 不是 u32〕
         * NetLocalGroupEnum 的 resumehandle 是 `*mut usize`，
         * 而 NetUserEnum 的是 `*mut u32` —— 两个 API 不一致。
         */
        let mut resume: usize = 0;

        let st: u32 = NetLocalGroupEnum(
            PCWSTR::null(),
            1, /* LOCALGROUP_INFO_1 */
            &mut buf,
            u32::MAX,
            &mut read,
            &mut total,
            Some(&mut resume),
        );
        if st != 0 {
            return (false, Vec::new(), st);
        }

        let mut names = Vec::new();
        let entries = buf as *const LOCALGROUP_INFO_1;
        for i in 0..read {
            let e = &*entries.add(i as usize);
            let s = read_wide(e.lgrpi1_name);
            if !s.is_empty() {
                names.push(s);
            }
        }
        let _ = NetApiBufferFree(Some(buf as *const c_void));
        (true, names, 0)
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：doctor 的侦察能力 ===\n");

    println!("[1] 提权状态：{:?}", is_elevated());

    println!("\n[2] NetUserEnum（本地用户）");
    let (ok, users, code) = enum_users();
    println!("    成功={ok} 数量={} 错误码={code} ({})", users.len(), explain(code));
    for u in users.iter().take(5) {
        println!("      · {u}");
    }
    if users.len() > 5 {
        println!("      …还有 {} 个", users.len() - 5);
    }

    println!("\n[3] NetLocalGroupEnum（本地组）");
    let (ok2, groups, code2) = enum_groups();
    println!("    成功={ok2} 数量={} 错误码={code2} ({})", groups.len(), explain(code2));
    for g in groups.iter().take(5) {
        println!("      · {g}");
    }

    println!("\n[4] FwpmEngineOpen0 + FwpmFilterEnum0（WFP 过滤器）");
    let mut engine = HANDLE::default();
    let open: u32 = unsafe {
        FwpmEngineOpen0(PCWSTR::null(), RPC_C_AUTHN_WINNT, None, None, &mut engine)
    };
    println!("    FwpmEngineOpen0 -> {} ({})", open, explain(open));

    if open == 0 {
        /*
         * 〔签名〕5 个参数：
         *   engine, enumhandle, numentriesrequested(u32), entries, numentriesreturned
         *
         * 〔三个坑（第一次全踩了）〕
         *   ① enumhandle 首次要传 INVALID_HANDLE_VALUE（-1），不是空句柄
         *   ② numentriesrequested 传 0 会触发 INVALID_PARAMETER
         *   ③ entries 是**三级**指针 `*mut *mut *mut FWPM_FILTER0`
         */
        let mut entries: *mut *mut FWPM_FILTER0 = std::ptr::null_mut();
        let mut count: u32 = 0;
        let invalid = HANDLE(u64::MAX as *mut c_void);
        let en: u32 = unsafe {
            FwpmFilterEnum0(engine, invalid, 16, &mut entries, &mut count)
        };
        println!("    FwpmFilterEnum0 -> {} ({}) 数量={}", en, explain(en), count);
        if en == 0 && !entries.is_null() && count > 0 {
            for i in 0..count.min(3) {
                /*
                 * 〔为什么这里要显式 unsafe 块〕
                 * 外层 `unsafe` 只覆盖到 `if open == 0 {` 里的调用；
                 * 这里的裸指针解引用在 Rust 2021 edition 下要单独标。
                 */
                let fp = unsafe { *entries.add(i as usize) };
                if fp.is_null() {
                    continue;
                }
                let f = unsafe { &*fp };
                /*
                 * 〔注意〕`FWP_ACTION_TYPE` 没实现 Display —— 用 Debug 或 .0。
                 */
                println!("      · filter i={i} action=0x{:08X}", f.action.r#type.0);
                let _: WIN32_ERROR;
            }
            unsafe { FwpmFreeMemory0(&mut (entries as *mut c_void)) };
        }
        let _ = unsafe { FwpmEngineClose0(engine) };
    }

    println!("\n[结论]");
    println!("  能读与能写是两回事 —— 第 42 轮证明 WFP **装不了**，");
    println!("  但本探针要看**能不能读**。");

    std::process::ExitCode::SUCCESS
}
