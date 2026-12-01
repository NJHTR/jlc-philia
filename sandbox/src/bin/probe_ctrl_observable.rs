//! 探针：`SetConsoleCtrlHandler(NULL, TRUE/FALSE)` 的可观测差异。
//!
//! 〔背景〕
//! P4 破坏验证中，①（静默失败）和 ②（传 BOOL(0)）**都没被测试抓到**。
//! 根因：测试只断言「返回 Ok」，而 `SetConsoleCtrlHandler(None, BOOL(0))`
//! 也返回 Ok —— 两者不可区分。
//!
//! 〔本探针要回答〕
//! 在不发 Ctrl+C 的前提下，有没有**可观测的差异**能区分 TRUE 与 FALSE？

use windows::Win32::Foundation::BOOL;
use windows::Win32::System::Console::{PHANDLER_ROUTINE, SetConsoleCtrlHandler};

unsafe extern "system" fn dummy_handler(_e: u32) -> BOOL {
    BOOL(1)
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：SetConsoleCtrlHandler 可观测性 ===\n");

    /* ── ① 返回值：TRUE vs FALSE 有差异吗 ── */
    println!("[1] 返回值对比");
    let cases: [(i32, &str); 4] = [
        (1, "BOOL(1) = 忽略"),
        (0, "BOOL(0) = 不忽略"),
        (1, "BOOL(1) 重复"),
        (0, "BOOL(0) 重复"),
    ];
    for (flag, label) in cases {
        let r = unsafe { SetConsoleCtrlHandler(None, BOOL(flag)) };
        println!("    SetConsoleCtrlHandler(None, {label}) -> is_ok={}", r.is_ok());
    }

    /* ── ② 注册/移除自定义 handler ── */
    println!("\n[2] 注册/移除自定义 handler");
    let handler: PHANDLER_ROUTINE = Some(dummy_handler);
    let hcases: [(i32, &str); 4] = [
        (1, "注册 handler"),
        (1, "重复注册同一 handler"),
        (0, "移除 handler"),
        (0, "重复移除"),
    ];
    for (flag, label) in hcases {
        let r = unsafe { SetConsoleCtrlHandler(handler, BOOL(flag)) };
        println!("    {label} -> is_ok={}", r.is_ok());
    }

    /* ── ③ 有没有查询 API ── */
    println!("\n[3] 是否有查询当前忽略状态的 API");
    println!("    Win32::System::Console 里与 Ctrl 相关的可查函数：");
    for name in [
        "SetConsoleCtrlHandler（只设不查）",
        "GenerateConsoleCtrlEvent（发事件）",
        "GetConsoleProcessList（列出控制台上的进程）",
        "GetConsoleMode（控制台模式，与 Ctrl+C 无关）",
    ] {
        println!("      · {name}");
    }
    println!("    → **没有 GetConsoleCtrlHandler / 查询忽略状态的 API**");

    /* ── ④ 关键：能否用「自己发 Ctrl+C」验证 ── */
    println!("\n[4] 能否用「向自己发 Ctrl+C」验证");
    let mut proc_buf = vec![0u32; 64];
    let n = unsafe { windows::Win32::System::Console::GetConsoleProcessList(&mut proc_buf) };
    println!("    GetConsoleProcessList -> {n} 个进程");
    println!("    〔注意〕这 {n} 个进程**共享本控制台** ——");
    println!("    向进程组 0 发 Ctrl+C 会打到**所有**这些进程（包括发起者所在的 shell）。");
    println!("    → 在自动化环境里这样做会**打断调用方的 shell**（实测已踩到）。");
    println!("    → **不可用**。");

    /* ── 判读 ── */
    println!("\n=== 判读 ===");
    println!("① 返回值：TRUE 与 FALSE 都返回 Ok —— **不可区分**");
    println!("② 注册/移除：都返回 Ok —— 不可区分");
    println!("③ 无查询 API");
    println!("④ 「向自己发 Ctrl+C」会连带打断 shell —— 不可用");
    println!();
    println!("→ **结论：在无控制台交互的自动化环境里，");
    println!("   「忽略是否真的生效」无法被断言。**");
    println!();
    println!("〔测试能钉住什么〕");
    println!("   · 调用成功（不返回 Err）");
    println!("   · 失败时不静默（map_err 保留）");
    println!("   · guard.installed 的语义");
    println!("   · stdio 策略常量");
    println!("   · send_ctrl_c 不 panic");
    println!();
    println!("〔必须如实标注 INCONCLUSIVE 的〕");
    println!("   **『安装了忽略后，进程不再被 Ctrl+C 杀死』这个行为本身。**");
    println!("   唯一验证方式：真实交互式控制台 + 人工按 Ctrl+C。");

    std::process::ExitCode::SUCCESS
}
