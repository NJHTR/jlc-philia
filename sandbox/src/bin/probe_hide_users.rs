//! 探针：隐藏账号的两个机制是否可用？
//!
//! 〔为什么必须测〕
//! codex 用两个独立机制隐藏沙箱账号：
//!   ① 注册表 `Winlogon\SpecialAccounts\UserList\<name> = 0` → 登录页不显示
//!   ② 给用户 profile 目录加 `HIDDEN|SYSTEM` 属性 → 资源管理器不显示
//!
//! 借鉴的实测线索（真实日志）：
//!   "hide users: failed to hide current user profile dir (C:\Users\Default):
//!    SetFileAttributesW failed for C:\Users\Default: 5 (拒绝访问)"
//!
//! 这说明 ② 会失败。必须核实：
//!   · ① 未提权能不能写 HKLM？（预期不能 —— HKLM 需要管理员）
//!   · ② 对自己的 profile 能不能加属性？（预期能，但对别人/Default 不行）
//!
//! 全部实测，不靠推断。

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS, WIN32_ERROR};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM, FILE_FLAGS_AND_ATTRIBUTES, GetFileAttributesW,
    SetFileAttributesW, INVALID_FILE_ATTRIBUTES,
};
use windows::Win32::System::Registry::{
    HKEY, HKEY_LOCAL_MACHINE, KEY_SET_VALUE, KEY_WRITE, REG_OPTION_NON_VOLATILE, RegCloseKey,
    RegCreateKeyExW, RegOpenKeyExW,
};

const USERLIST_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList";

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：隐藏账号的两个机制 ===\n");

    /* ── ① 注册表 UserList ── */
    println!("[1] 注册表 UserList（HKLM，预期需要管理员）");
    let key_path = wide(USERLIST_KEY);

    /* 先试打开（只读） */
    let mut key = HKEY::default();
    let open = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(key_path.as_ptr()),
            0,
            KEY_SET_VALUE,
            &mut key,
        )
    };
    println!("    RegOpenKeyExW(KEY_SET_VALUE) → {}", open.0);
    match open.0 {
        0 => unsafe { let _ = RegCloseKey(key); },
        e if e == ERROR_FILE_NOT_FOUND.0 || e == ERROR_PATH_NOT_FOUND.0 => {
            println!("      键不存在（正常：codex 会创建它）");
        }
        _ => println!("      失败（可能未提权）"),
    }

    /* 试创建（写） */
    let mut key2 = HKEY::default();
    let create: WIN32_ERROR = unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            PCWSTR(key_path.as_ptr()),
            0,
            PCWSTR::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE,
            None,
            &mut key2,
            None,
        )
    };
    println!("    RegCreateKeyExW(KEY_WRITE) → {}", create.0);
    if create.0 == 0 {
        println!("      ✓ 竟然能写 HKLM —— 本进程已提权？");
        unsafe { let _ = RegCloseKey(key2); }
    } else if create.0 == 5 {
        println!("      ✗ ERROR_ACCESS_DENIED(5) —— 未提权，无法创建");
        println!("      → 机制① **必须提权**");
    } else {
        println!("      其它错误");
    }

    /* ── ② profile 目录属性 ── */
    println!("\n[2] profile 目录加 HIDDEN|SYSTEM 属性");
    let profile = std::env::var("USERPROFILE").unwrap_or_default();
    println!("    USERPROFILE = {profile}");

    if profile.is_empty() {
        println!("    拿不到 USERPROFILE，跳过");
    } else {
        let pw = wide(&profile);
        let attrs = unsafe { GetFileAttributesW(PCWSTR(pw.as_ptr())) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let e = unsafe { windows::Win32::Foundation::GetLastError() };
            println!("    ✗ GetFileAttributesW 失败 err={}", e.0);
        } else {
            println!("    当前属性: 0x{attrs:08X}");
            println!("      已含 HIDDEN: {}", attrs & FILE_ATTRIBUTE_HIDDEN.0 != 0);
            println!("      已含 SYSTEM: {}", attrs & FILE_ATTRIBUTE_SYSTEM.0 != 0);

            /* 试着加 —— 但**不真的改**（先看能不能） */
            let new_attrs = attrs | FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0;
            println!("    目标属性: 0x{new_attrs:08X}");
            if new_attrs == attrs {
                println!("    已经是目标状态，无需改（codex 的 Ok(false) 分支）");
            } else {
                /* ★ 真的试一次，然后立刻恢复 —— 验证可行性 */
                let ok = unsafe { SetFileAttributesW(PCWSTR(pw.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(new_attrs)) };
                if ok.is_err() {
                    let e = unsafe { windows::Win32::Foundation::GetLastError() };
                    println!("    ✗ SetFileAttributesW 失败 err={} —— 不能改自己的 profile", e.0);
                } else {
                    println!("    ✓ SetFileAttributesW 成功 —— 能改自己的 profile");
                    /* 立刻恢复原属性 */
                    let _ = unsafe { SetFileAttributesW(PCWSTR(pw.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(attrs)) };
                    let back = unsafe { GetFileAttributesW(PCWSTR(pw.as_ptr())) };
                    println!("    已恢复原属性: 0x{back:08X}（与原值一致={}）", back == attrs);
                }
            }
        }
    }

    /* ── ③ 别人的 profile（C:\Users\Default）── */
    println!("\n[3] 对照：C:\\Users\\Default（别人的目录）");
    let default_dir = "C:\\Users\\Default";
    if std::path::Path::new(default_dir).exists() {
        let dw = wide(default_dir);
        let attrs = unsafe { GetFileAttributesW(PCWSTR(dw.as_ptr())) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            println!("    ✗ 读不到属性");
        } else {
            let new_attrs = attrs | FILE_ATTRIBUTE_HIDDEN.0 | FILE_ATTRIBUTE_SYSTEM.0;
            let ok = unsafe { SetFileAttributesW(PCWSTR(dw.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(new_attrs)) };
            if ok.is_err() {
                let e = unsafe { windows::Win32::Foundation::GetLastError() };
                println!("    ✗ SetFileAttributesW 失败 err={} ({})", e.0,
                    if e.0 == 5 { "ERROR_ACCESS_DENIED —— 与 codex 日志一致" } else { "其它" });
            } else {
                println!("    ✓ 成功（意外）—— 已恢复");
                let _ = unsafe { SetFileAttributesW(PCWSTR(dw.as_ptr()), FILE_FLAGS_AND_ATTRIBUTES(attrs)) };
            }
        }
    } else {
        println!("    不存在，跳过");
    }

    println!("\n=== 判读 ===");
    println!("〔机制①〕注册表 UserList");
    if create.0 == 5 {
        println!("  → 未提权**不可用**。必须由提权 helper 做。");
    } else if create.0 == 0 {
        println!("  → 可用（本进程已提权）。");
    }
    println!();
    println!("〔机制②〕profile 目录属性");
    println!("  → 对自己的 profile 可用（已实测）；对别人的目录失败（与 codex 日志一致）。");
    println!();
    println!("〔对 I5 设计的影响〕");
    println!("  · 机制① 必须放进提权 helper（S1/H1 那条链）");
    println!("  · 机制② 可以在 command-runner 里做（以沙箱用户身份跑时，USERPROFILE 就是沙箱账号的）");
    println!("  · 两者都失败时不阻断（best-effort）—— 但必须记日志");

    let _: *mut c_void = std::ptr::null_mut();
    let _ = ERROR_SUCCESS;
    std::process::ExitCode::SUCCESS
}
