//! 探针：LogonUserW 的参数选择与错误码
//!
//! 〔为什么必须测〕
//! codex 的 LogonUserW 用了：
//!   · 域名 = "."（本地机器）
//!   · LOGON32_LOGON_INTERACTIVE（不是 BATCH / NETWORK）
//!   · LOGON32_PROVIDER_DEFAULT
//!   · 把 ERROR_LOGON_FAILURE / ERROR_PASSWORD_EXPIRED / ERROR_PASSWORD_MUST_CHANGE
//!     三类归为「凭据不匹配」
//!
//! 必须实测：
//!   ① 域名的三种写法（"." / NULL / 机器名）哪个能用
//!   ② 不对的密码返回什么错误码（是否为 ERROR_LOGON_FAILURE）
//!   ③ 不存在的用户返回什么（ERROR_LOGON_FAILURE 还是别的）
//!   ④ INTERACTIVE 与 NETWORK 的差别
//!
//! 〔注意：不创建账号，只测失败路径〕
//! 我们没有沙箱账号，所以只能测**失败场景**。
//! 成功场景必须等 I1 实现后。

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, GetLastError, HANDLE, WIN32_ERROR};
use windows::Win32::Security::{
    LOGON32_LOGON, LOGON32_LOGON_BATCH, LOGON32_LOGON_INTERACTIVE, LOGON32_LOGON_NETWORK,
    LOGON32_PROVIDER_DEFAULT, LogonUserW,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn explain(code: u32) -> &'static str {
    match code {
        0 => "ERROR_SUCCESS",
        1326 => "ERROR_LOGON_FAILURE（用户名或密码错）",
        1327 => "ERROR_ACCOUNT_RESTRICTION（账号限制，如空密码不允许）",
        1330 => "ERROR_PASSWORD_EXPIRED",
        1331 => "ERROR_ACCOUNT_DISABLED",
        1907 => "ERROR_PASSWORD_MUST_CHANGE",
        1385 => "ERROR_LOGON_TYPE_NOT_GRANTED（该账号不允许此登录类型）",
        1380 => "ERROR_TRUSTED_RELATIONSHIP_FAILURE",
        87 => "ERROR_INVALID_PARAMETER",
        5 => "ERROR_ACCESS_DENIED",
        _ => "（其它）",
    }
}

/// 试一次 LogonUser，返回 (是否成功, 错误码)
fn try_logon(
    domain: Option<&str>,
    user: &str,
    pass: &str,
    logon_type: windows::Win32::Security::LOGON32_LOGON,
    label: &str,
) -> (bool, u32) {
    unsafe {
        let user_w = wide(user);
        let pass_w = wide(pass);

        /* 域名：None → 传 null */
        let domain_w = domain.map(wide);
        let domain_ptr = match &domain_w {
            Some(v) => PCWSTR(v.as_ptr()),
            None => PCWSTR::null(),
        };

        let mut token = HANDLE::default();
        let r = LogonUserW(
            PCWSTR(user_w.as_ptr()),
            domain_ptr,
            PCWSTR(pass_w.as_ptr()),
            logon_type,
            LOGON32_PROVIDER_DEFAULT,
            &mut token,
        );
        if r.is_ok() && !token.0.is_null() {
            let _ = CloseHandle(token);
            println!("    [{label}] ✓ 成功");
            (true, 0)
        } else {
            let e = GetLastError().0;
            println!("    [{label}] ✗ err={e} ({})", explain(e));
            (false, e)
        }
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：LogonUserW 的参数与错误码 ===\n");
    println!("〔注意〕本机没有沙箱账号，只能测**失败路径**。");
    println!("成功路径需 I1 实现后才能测。\n");

    /* ── ① 不存在的用户：三种域名写法 ── */
    println!("[1] 不存在的用户 \"JlcProbeNoSuchUser\"，三种 Domain 写法");
    let (_, e_dot) = try_logon(Some("."), "JlcProbeNoSuchUser", "x", LOGON32_LOGON_INTERACTIVE, "Domain=\".\"");
    let (_, e_null) = try_logon(None, "JlcProbeNoSuchUser", "x", LOGON32_LOGON_INTERACTIVE, "Domain=NULL");
    let machine = std::env::var("COMPUTERNAME").unwrap_or_default();
    let (_, e_machine) = try_logon(Some(&machine), "JlcProbeNoSuchUser", "x", LOGON32_LOGON_INTERACTIVE, "Domain=COMPUTERNAME");

    println!();
    println!("    三者错误码相同: {}", e_dot == e_null && e_null == e_machine);

    /* ── ② 存在的用户但密码错 ── */
    println!("\n[2] 存在的用户（当前用户）但密码错误");
    let me = std::env::var("USERNAME").unwrap_or_else(|_| "NJHTR".into());
    println!("    当前用户 = {me}");
    let (ok2, e_wrongpass) = try_logon(Some("."), &me, "DefinitelyWrongPassword!123", LOGON32_LOGON_INTERACTIVE, "密码错");

    /* ── ③ 三种 logon type 对比（同一个不存在的用户） ── */
    println!("\n[3] 三种 LOGON32_LOGON_* 对比（不存在的用户）");
    let (_, e_int) = try_logon(Some("."), "JlcProbeNoSuchUser", "x", LOGON32_LOGON_INTERACTIVE, "INTERACTIVE");
    let (_, e_batch) = try_logon(Some("."), "JlcProbeNoSuchUser", "x", LOGON32_LOGON_BATCH, "BATCH");
    let (_, e_net) = try_logon(Some("."), "JlcProbeNoSuchUser", "x", LOGON32_LOGON_NETWORK, "NETWORK");

    println!();
    println!("    三者错误码相同: {}", e_int == e_batch && e_batch == e_net);

    /* ── ④ 空用户名 / 空密码 ── */
    println!("\n[4] 边界：空用户名 / 空密码");
    let (_, e_empty_user) = try_logon(Some("."), "", "", LOGON32_LOGON_INTERACTIVE, "空用户名+空密码");
    let (_, e_empty_pass) = try_logon(Some("."), &me, "", LOGON32_LOGON_INTERACTIVE, "当前用户+空密码");

    /* ── 判读 ── */
    println!("\n=== 判读 ===");

    println!("〔① 域名写法〕");
    if e_dot == e_null && e_null == e_machine {
        println!("  三种写法错误码相同 → **对不存在的用户无差别**");
        println!("  → codex 用 \".\" 是安全的选择（本地机器，不会误查 AD 域）");
    } else {
        println!("  ★ 三种写法有差异！");
        println!("    \".\"  → {e_dot}");
        println!("    NULL → {e_null}");
        println!("    机器名 → {e_machine}");
        println!("  → 需要考虑用户加入 AD 域的情况");
    }

    println!();
    println!("〔② 密码错误〕");
    if ok2 {
        println!("  ✗ 竟然成功 —— 密码真的错了却登录成功？异常！");
    } else {
        println!("  错误码 = {e_wrongpass} ({})", explain(e_wrongpass));
        if e_wrongpass == 1326 {
            println!("  → ERROR_LOGON_FAILURE，与 codex 的 bad_password 分类一致");
        } else {
            println!("  ★ 不是 1326 → codex 的 bad_password 判定可能漏了这个码");
        }
    }

    println!();
    println!("〔③ logon type〕");
    if e_int == e_batch && e_batch == e_net {
        println!("  三者错误码相同（对不存在的用户）");
        println!("  → 无法从错误码区分类型差异，需在**成功**场景才看得出");
    } else {
        println!("  ★ 有差异：INTERACTIVE={e_int} BATCH={e_batch} NETWORK={e_net}");
    }

    println!();
    println!("〔④ 边界〕");
    println!("  空用户名+空密码 → {e_empty_user} ({})", explain(e_empty_user));
    println!("  当前用户+空密码 → {e_empty_pass} ({})", explain(e_empty_pass));

    println!();
    println!("〔本探针的局限 —— 必须如实记录〕");
    println!("  没有沙箱账号 → 成功登录路径**完全未测**。");
    println!("  logon type 的实际差别（如 INTERACTIVE 会加载 profile）**未测**。");
    println!("  → 这两项标 INCONCLUSIVE，等 I1 实现后再实测。");

    let _: WIN32_ERROR = WIN32_ERROR(0);
    std::process::ExitCode::SUCCESS
}
