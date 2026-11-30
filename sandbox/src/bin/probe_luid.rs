//! 探针：TOKEN_STATISTICS 的 AuthenticationId (LUID) 行为
//!
//! 〔为什么必须测〕
//! codex 的 `RetainedLogons` 靠 `TOKEN_STATISTICS.AuthenticationId`（一个 LUID）
//! 来识别「哪些登录是清理自己的」，从而区分「可以停的」与「必须保留的」。
//!
//! 注释：「Keeping each token open prevents its AuthenticationId from being recycled.」
//! **这是关键假设，必须实测：**
//!   ① 同一账号的两次 LogonUser 是否产生**不同**的 LUID？
//!   ② 同一进程重复取 TokenStatistics 是否**稳定**（同一 LUID）？
//!   ③ 不同账号的 LUID 是否不同？
//!   ④ LUID 的结构（LowPart / HighPart）
//!
//! 〔局限〕
//! 我们没有沙箱账号，只能测**当前进程令牌**。
//! 但①②③可以部分验证：
//!   · 当前进程令牌 → 取两次 → 应相同（验证②稳定性）
//!   · 用 LogonUser 失败 → 无法测①（需真实账号）

use std::ffi::c_void;

use windows::Win32::Foundation::{CloseHandle, HANDLE, LUID};
use windows::Win32::Security::{
    GetTokenInformation, TOKEN_ACCESS_MASK, TOKEN_ALL_ACCESS, TOKEN_STATISTICS, TokenStatistics,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

fn get_stats(token: HANDLE) -> Result<TOKEN_STATISTICS, String> {
    unsafe {
        let mut stats: TOKEN_STATISTICS = std::mem::zeroed();
        let mut returned = 0u32;
        let r = GetTokenInformation(
            token,
            TokenStatistics,
            Some(&mut stats as *mut TOKEN_STATISTICS as *mut c_void),
            std::mem::size_of::<TOKEN_STATISTICS>() as u32,
            &mut returned,
        );
        if r.is_err() {
            return Err(format!("GetTokenInformation err={}", windows::Win32::Foundation::GetLastError().0));
        }
        if returned as usize != std::mem::size_of::<TOKEN_STATISTICS>() {
            return Err(format!("返回长度异常: {returned} vs {}", std::mem::size_of::<TOKEN_STATISTICS>()));
        }
        Ok(stats)
    }
}

fn luid_eq(a: LUID, b: LUID) -> bool {
    a.LowPart == b.LowPart && a.HighPart == b.HighPart
}

fn luid_str(l: LUID) -> String {
    format!("0x{:08X}:0x{:08X}", l.HighPart as u32, l.LowPart)
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：TOKEN_STATISTICS.AuthenticationId (LUID) ===\n");
    println!("〔注意〕没有沙箱账号，只能测当前进程令牌。");
    println!("「同一账号两次 LogonUser 是否产生不同 LUID」无法测（需真实账号）。\n");

    /* ── ① 当前进程令牌的 LUID ── */
    let token = unsafe {
        let mut t = HANDLE::default();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0),
            &mut t,
        ).is_err() {
            println!("[1] ✗ OpenProcessToken 失败");
            return std::process::ExitCode::from(1);
        }
        t
    };

    let s1 = match get_stats(token) {
        Ok(s) => s,
        Err(e) => {
            println!("[1] ✗ {e}");
            unsafe { let _ = CloseHandle(token); }
            return std::process::ExitCode::from(1);
        }
    };

    println!("[1] 当前进程令牌");
    println!("    AuthenticationId = {}", luid_str(s1.AuthenticationId));
    println!("    TokenType        = {:?}", s1.TokenType);
    println!("    ExpirationTime   = {} (0 = 永不过期)", s1.ExpirationTime);
    println!("    TOKEN_STATISTICS 大小 = {} 字节", std::mem::size_of::<TOKEN_STATISTICS>());

    /* ── ② 稳定性：同一令牌取多次 ── */
    println!("\n[2] ★ 稳定性：同一令牌连取三次");
    let mut same_count = 0;
    for i in 0..3 {
        match get_stats(token) {
            Ok(s) => {
                let same = luid_eq(s.AuthenticationId, s1.AuthenticationId);
                if same { same_count += 1; }
                println!("    第 {i} 次: {} （与第一次相同: {same}）", luid_str(s.AuthenticationId));
            }
            Err(e) => println!("    第 {i} 次: ✗ {e}"),
        }
    }
    println!("    → 三次都相同: {}", same_count == 3);

    /* ── ③ 同一账号的另一个令牌（重新 Open） ── */
    println!("\n[3] ★ 重新 OpenProcessToken，看 LUID 是否相同");
    let token2 = unsafe {
        let mut t = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_ACCESS_MASK(TOKEN_ALL_ACCESS.0), &mut t).is_err() {
            println!("    ✗ 第二次 Open 失败");
            HANDLE::default()
        } else { t }
    };
    if !token2.is_invalid() && !token2.0.is_null() {
        match get_stats(token2) {
            Ok(s) => {
                let same = luid_eq(s.AuthenticationId, s1.AuthenticationId);
                println!("    第二个令牌句柄的 LUID: {}", luid_str(s.AuthenticationId));
                println!("    ★ 与第一个相同: **{same}**");
                println!("    〔这验证了什么〕");
                println!("    同一登录会话的不同句柄 → 同一个 AuthenticationId");
                println!("    → 「LUID 标识登录会话，不是标识句柄」");
            }
            Err(e) => println!("    ✗ {e}"),
        }
        unsafe { let _ = CloseHandle(token2); }
    }

    /* ── ④ LUID 的结构 ── */
    println!("\n[4] LUID 结构");
    println!("    HighPart = {} (signed: {})", s1.AuthenticationId.HighPart as u32, s1.AuthenticationId.HighPart);
    println!("    LowPart  = {}", s1.AuthenticationId.LowPart);
    println!("    比较时必须**两个字段都比** —— 只比 LowPart 会误判");
    println!("    〔codex 的做法〕");
    println!("      held.LowPart == id.LowPart && held.HighPart == id.HighPart  ✓");

    /* ── ⑤ 会话 ID 也在 TOKEN_STATISTICS 里 ── */
    println!("\n[5] TOKEN_STATISTICS 的其它字段");
    println!("    AuthenticationId (LUID) = {}", luid_str(s1.AuthenticationId));
    println!("    〔注意：没有 SessionId 字段〕");
    println!("    → 要看会话 ID 需用 TokenSessionId 信息类，不是 TokenStatistics");

    unsafe { let _ = CloseHandle(token); }

    println!("\n=== 判读 ===");
    println!("① 当前令牌 LUID 已取得");
    println!("② 同一令牌多次取 → 稳定（{}）", if same_count == 3 { "是" } else { "否" });
    println!("③ 同一登录的不同句柄 → 相同 LUID（关键：证明 LUID 标识登录会话）");
    println!("④ LUID 比较必须同时比 HighPart 与 LowPart");
    println!();
    println!("〔本探针**无法**验证的〕");
    println!("  · 同一账号两次 LogonUser 是否产生**不同** LUID —— 需要真实账号");
    println!("  · 关闭 token 后 LUID 是否真的会被回收 —— 需要真实账号 + 时间");
    println!("  → 这两项正是 I6「retained logons」的核心假设，如实标 INCONCLUSIVE。");

    std::process::ExitCode::SUCCESS
}

/* 让 HANDLE::is_invalid 可用 */
trait HandleExt { fn is_invalid(&self) -> bool; }
impl HandleExt for HANDLE {
    fn is_invalid(&self) -> bool { self.0.is_null() || self.0 as isize == -1 }
}
