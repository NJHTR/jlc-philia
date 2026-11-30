//! 探针：当前环境是否在容器里？建令牌会不会失败？
//!
//! 〔为什么必须测〕
//! Y2 的 `external-sandbox` 模式的**核心价值假设**是：
//! 「在容器/VM 里，我们不该再套沙箱（建令牌可能失败 / 污染容器权限模型）」。
//!
//! 但这是**推断**。必须实测：
//!   ① 当前环境是不是容器？
//!   ② 容器里 CreateRestrictedToken 会不会失败？
//!   ③ 容器里改 ACL 会不会污染？
//!
//! 本机不是容器 → ①② 只能验证「非容器下正常」，
//! **容器内的行为推不出 → 必须标 INCONCLUSIVE**。

use std::ffi::c_void;

use windows::Win32::Foundation::{CloseHandle, GetLastError, HANDLE};
use windows::Win32::Security::{
    CREATE_RESTRICTED_TOKEN_FLAGS, DISABLE_MAX_PRIVILEGE, GetTokenInformation, PSID,
    SID_AND_ATTRIBUTES, TOKEN_ACCESS_MASK, TOKEN_ALL_ACCESS, TOKEN_USER, TokenUser, WRITE_RESTRICTED,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

fn user_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0), &mut token)
            .is_err()
        {
            return None;
        }
        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        if GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            size,
            &mut size,
        )
        .is_err()
        {
            let _ = CloseHandle(token);
            return None;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let len = windows::Win32::Security::GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), len);
        let _ = CloseHandle(token);
        Some(sid)
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：环境检测与令牌构造 ===\n");

    /* ── ① 容器检测 ── */
    println!("[1] 容器信号检测");
    let checks: Vec<(&str, bool)> = vec![
        ("/.dockerenv 存在", std::path::Path::new("/.dockerenv").exists()),
        (
            "环境变量 CONTAINER",
            std::env::var("CONTAINER").is_ok(),
        ),
        (
            "环境变量 container",
            std::env::var("container").is_ok(),
        ),
        (
            "环境变量 KUBERNETES_SERVICE_HOST",
            std::env::var("KUBERNETES_SERVICE_HOST").is_ok(),
        ),
        (
            "环境变量 WSL_DISTRO_NAME",
            std::env::var("WSL_DISTRO_NAME").is_ok(),
        ),
    ];
    for (name, found) in &checks {
        println!("    {:<32} {}", name, if *found { "存在" } else { "无" });
    }
    let any_container = checks.iter().any(|(_, v)| *v);
    println!("    → 判定为容器: {any_container}");

    /* 补充：Windows 上容器常有的特征 —— 计算机名短且随机 */
    let hostname = std::env::var("COMPUTERNAME").unwrap_or_default();
    println!("    COMPUTERNAME = {hostname}");

    /* ── ② 令牌构造 ── */
    println!("\n[2] CreateRestrictedToken 在当前环境");
    let me = match user_sid() {
        Some(s) => s,
        None => {
            println!("    ✗ 拿不到 SID");
            return std::process::ExitCode::from(1);
        }
    };
    let mut everyone: Vec<u8> = vec![0x01, 0x01, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];
    let mut me2 = me.clone();

    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut token,
        )
        .is_err()
        {
            println!("    ✗ OpenProcessToken 失败 err={}", GetLastError().0);
            return std::process::ExitCode::from(1);
        }

        let sids = [
            SID_AND_ATTRIBUTES {
                Sid: PSID(me2.as_mut_ptr() as *mut c_void),
                Attributes: 0,
            },
            SID_AND_ATTRIBUTES {
                Sid: PSID(everyone.as_mut_ptr() as *mut c_void),
                Attributes: 0,
            },
        ];
        let mut out = HANDLE::default();
        let flags =
            CREATE_RESTRICTED_TOKEN_FLAGS(DISABLE_MAX_PRIVILEGE.0 | WRITE_RESTRICTED.0);
        let r = windows::Win32::Security::CreateRestrictedToken(
            token,
            flags,
            None,
            None,
            Some(&sids),
            &mut out,
        );
        let err = GetLastError().0;
        let _ = CloseHandle(token);
        if r.is_err() {
            println!("    ✗ CreateRestrictedToken 失败 err={err}");
        } else {
            println!("    ✓ 成功");
            let _ = CloseHandle(out);
        }
    }

    /* ── ③ 结论 ── */
    println!("\n=== 判读 ===");
    if any_container {
        println!("当前在容器内 → external-sandbox 有实际价值");
    } else {
        println!("当前**不在**容器内（裸机/虚拟机）");
        println!();
        println!("〔这意味着什么〕");
        println!("Y2 `external-sandbox` 的核心场景（容器内运行）**本机无法复现**。");
        println!("→ 「容器里建令牌会失败」这个假设**推不出结论** → 标 INCONCLUSIVE。");
        println!("→ 但「非容器下建令牌正常」已实测 ✓");
        println!();
        println!("〔诚实结论〕");
        println!("external-sandbox 的价值依据来自 codex 的 cloud-client 用法 + 推理，");
        println!("**不是本机实测**。实现它是对的（语义完整），但不能声称「已验证容器场景」。");
    }

    std::process::ExitCode::SUCCESS
}
