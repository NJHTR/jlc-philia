//! 探针：ShellExecuteExW + runas 的实际行为
//!
//! 〔为什么必须测〕
//! codex 的注释说：
//!   "Sandbox setup runs on a Tokio worker without a Windows message loop.
//!    ShellExecuteEx requires **synchronous activation on such threads**."
//! 所以它用了 `SEE_MASK_NOASYNC`。
//!
//! **这是推断，必须实测：**
//!   ① 无消息循环的线程上，不带 NOASYNC 的 ShellExecuteExW 是什么行为？
//!   ② 带 NOASYNC 呢？
//!   ③ ERROR_CANCELLED 的确切值？
//!
//! 〔注意：这会触发 UAC 弹窗〕
//! 没人点 → 会一直等。所以探针要设超时，且**用一个无害的命令**（cmd /c exit）。
//! 若 UAC 被自动拒绝（有些环境配了"不弹直接拒"），会立即返回 ERROR_CANCELLED。

use std::ffi::c_void;
use std::time::{Duration, Instant};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_CANCELLED, GetLastError, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows::Win32::System::Threading::{
    GetExitCodeProcess, TerminateProcess, WaitForSingleObject,
};
use windows::Win32::UI::Shell::{
    SEE_MASK_NOCLOSEPROCESS, SEE_MASK_NOASYNC, SHELLEXECUTEINFOW, ShellExecuteExW,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 在一个**没有消息循环**的线程上跑一次 ShellExecuteExW
fn try_shellexecute(use_noasync: bool, label: String) {
    std::thread::spawn(move || {
        unsafe {
            /* 用 cmd.exe 作为目标，参数是 /c exit 0 —— 无害、立即退出 */
            let file_w = wide("cmd.exe");
            let params_w = wide("/c exit 0");
            let verb_w = wide("runas");

            let mut sei: SHELLEXECUTEINFOW = std::mem::zeroed();
            sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
            sei.fMask = SEE_MASK_NOCLOSEPROCESS;
            if use_noasync {
                sei.fMask |= SEE_MASK_NOASYNC;
            }
            sei.lpVerb = PCWSTR(verb_w.as_ptr());
            sei.lpFile = PCWSTR(file_w.as_ptr());
            sei.lpParameters = PCWSTR(params_w.as_ptr());
            sei.nShow = 0; /* SW_HIDE */

            let t0 = Instant::now();
            let ok = ShellExecuteExW(&mut sei);
            let elapsed = t0.elapsed();
            let err = GetLastError();

            println!(
                "  [{label}] NOASYNC={use_noasync}: ShellExecuteExW → {} ({} 毫秒)",
                if ok.is_err() { "失败" } else { "成功" },
                elapsed.as_millis()
            );

            if ok.is_err() {
                println!("      GetLastError = {} ({})",
                    err.0,
                    if err == ERROR_CANCELLED { "ERROR_CANCELLED —— 用户拒绝 UAC" }
                    else if err.0 == 5 { "ERROR_ACCESS_DENIED" }
                    else { "其它" });
                println!("      hProcess 为空: {}", sei.hProcess.is_invalid() || sei.hProcess.0.is_null());
                return;
            }

            if sei.hProcess.is_invalid() || sei.hProcess.0.is_null() {
                println!("      ⚠️ 返回成功但 hProcess 为空 —— 无法等待退出码");
                return;
            }

            /* 等最多 3 秒（没人点 UAC 就会超时） */
            let wait = WaitForSingleObject(sei.hProcess, 3000);
            if wait == WAIT_TIMEOUT {
                println!("      ⏱ 3 秒超时（UAC 无人点击）→ 终止");
                let _ = TerminateProcess(sei.hProcess, 1);
            } else if wait == WAIT_OBJECT_0 {
                let mut code = 0u32;
                let _ = GetExitCodeProcess(sei.hProcess, &mut code);
                println!("      ✓ 进程已退出，exitCode = {code}");
            }
            let _ = CloseHandle(sei.hProcess);
        }
    })
    .join()
    .ok();
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：ShellExecuteExW + runas 的实测行为 ===\n");
    println!("〔注意〕这会触发 UAC 弹窗。若无人点击会超时（3 秒）。");
    println!("若环境配置为「自动拒绝」，会立即返回 ERROR_CANCELLED。\n");

    println!("[1] 不带 SEE_MASK_NOASYNC");
    try_shellexecute(false, "无NOASYNC".to_string());

    println!("\n[2] 带 SEE_MASK_NOASYNC（codex 的做法）");
    try_shellexecute(true, "有NOASYNC".to_string());

    println!("\n[3] ERROR_CANCELLED 常量值");
    println!("  ERROR_CANCELLED = {}", ERROR_CANCELLED.0);
    println!("  〔codex 用它区分「用户拒绝 UAC」与「启动失败」〕");

    println!("\n=== 判读 ===");
    println!("〔关于 SEE_MASK_NOASYNC〕");
    println!("若两次行为相同 → 在该线程上不需要 NOASYNC（或本机 UAC 配置导致都是立即拒绝）");
    println!("若不带 NOASYNC 时返回「成功但 hProcess 为空」→ **确实需要 NOASYNC**");
    println!();
    println!("〔本探针的局限〕");
    println!("若 UAC 弹窗无人点击，两次都会超时 —— 那**测不出差异**。");
    println!("→ 若如此，标 INCONCLUSIVE，不虚构结论。");

    let _: *mut c_void = std::ptr::null_mut();
    std::process::ExitCode::SUCCESS
}
