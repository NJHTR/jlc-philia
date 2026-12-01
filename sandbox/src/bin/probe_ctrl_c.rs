//! 探针：`SetConsoleCtrlHandler(NULL, TRUE)` 是否真的阻止进程被 Ctrl+C 杀死？
//!
//! 〔为什么必须实测〕
//! P4 的整个价值就是「让沙箱 exe 活下来」。
//! 单元测试只能证明 `SetConsoleCtrlHandler` 返回成功 ——
//! **那不证明进程真的不会被杀。**
//!
//! 〔怎么测〕
//! 这个 exe 支持两个模式：
//!   · `child-ignore` —— 安装忽略 handler，然后等待 Ctrl+C
//!   · `child-default` —— 不安装，等待 Ctrl+C
//!
//! 父流程：用 `CREATE_NEW_PROCESS_GROUP` 启动子进程，
//! 然后 `GenerateConsoleCtrlEvent(CTRL_C_EVENT, pid)` 只发给它，
//! 观察子进程是否退出。
//!
//! 〔注意〕`GenerateConsoleCtrlEvent` 发到进程组时，本进程若在同一组也会收到 ——
//! 所以要先把本进程设为忽略，或让子进程在新组里。

use std::ffi::c_void;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::BOOL;
use windows::Win32::System::Console::{
    CTRL_C_EVENT, GenerateConsoleCtrlEvent, PHANDLER_ROUTINE, SetConsoleCtrlHandler,
};
use windows::Win32::System::Threading::{
    CREATE_NEW_PROCESS_GROUP, PROCESS_INFORMATION, STARTUPINFOW, CreateProcessW,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 子进程模式：睡 N 秒后正常退出。被 Ctrl+C 杀掉则不会打印 DONE。
fn child_main(ignore: bool, sleep_secs: u64) -> i32 {
    unsafe {
        if ignore {
            if let Err(e) = SetConsoleCtrlHandler(None, BOOL(1)) {
                println!("CHILD_SETUP_FAILED: {e}");
                return 2;
            }
            println!("CHILD_IGNORING");
        } else {
            println!("CHILD_DEFAULT");
        }
    }

    /* 分段睡，便于被 Ctrl+C 中断（Windows 的 sleep 可被信号中断） */
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(sleep_secs) {
        std::thread::sleep(Duration::from_millis(100));
    }

    println!("CHILD_DONE");
    0
}

fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() >= 2 && args[0] == "child" {
        let ignore = args.get(1).map(|s| s == "ignore").unwrap_or(false);
        let secs = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(3);
        return std::process::ExitCode::from(child_main(ignore, secs) as u8);
    }

    println!("=== 探针：Ctrl+C 忽略是否真的生效 ===\n");

    /* 本进程也忽略，避免父收到自己发的 Ctrl+C */
    unsafe {
        if let Err(e) = SetConsoleCtrlHandler(None, BOOL(1)) {
            println!("父进程安装忽略失败: {e}");
            return std::process::ExitCode::from(1);
        }
    }

    let exe = std::env::current_exe().expect("当前 exe");

    for (ignore, label) in [(false, "不安装 handler（默认）"), (true, "安装忽略 handler")] {
        println!("[{}]", label);

        let mut cmd = wide(&format!(
            "\"{}\" child {} 3",
            exe.display(),
            if ignore { "ignore" } else { "default" }
        ));

        let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;

        let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe {
            CreateProcessW(
                PCWSTR_NULL,
                windows::core::PWSTR(cmd.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NEW_PROCESS_GROUP,
                None,
                PCWSTR_NULL,
                &si,
                &mut pi,
            )
        };
        if ok.is_err() {
            println!("    CreateProcessW 失败: {:?}", ok);
            continue;
        }

        /* 等子进程启动 */
        std::thread::sleep(Duration::from_millis(400));

        /* 发 Ctrl+C 给子进程组 */
        let send = unsafe { GenerateConsoleCtrlEvent(CTRL_C_EVENT, pi.dwProcessId) };
        println!("    发送 Ctrl+C → 成功={}", send.is_ok());

        /* 等：若子进程活到 3 秒会打印 CHILD_DONE 并退出 */
        let wait = unsafe {
            windows::Win32::System::Threading::WaitForSingleObject(pi.hProcess, 6000)
        };
        let mut code = 0u32;
        unsafe { let _ = windows::Win32::System::Threading::GetExitCodeProcess(pi.hProcess, &mut code); }
        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(pi.hProcess);
            let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        }

        let waited = wait == windows::Win32::Foundation::WAIT_OBJECT_0;
        println!("    子进程是否退出: {waited}, 退出码: {code}");
        if waited && code == 0 {
            println!("    → ✓ 活到自然结束（exit=0）");
        } else if waited {
            println!("    → 被终止（exit={code}）");
        } else {
            println!("    → 超时未退出");
        }
        println!();
    }

    println!("=== 判读 ===");
    println!("若「安装忽略 handler」组 exit=0 且活到自然结束，");
    println!("而「不安装」组被提前终止 → **忽略 Ctrl+C 确实生效**。");
    println!();
    println!("〔局限〕");
    println!("若两组都活到自然结束 → 可能是 GenerateConsoleCtrlEvent 没送达");
    println!("（子进程在新进程组但可能不共享控制台）→ 需另想办法验证。");

    std::process::ExitCode::SUCCESS
}

/* PCWSTR 常量（避免引入额外 import） */
use windows::core::PCWSTR;
const PCWSTR_NULL: PCWSTR = PCWSTR(std::ptr::null());

/* 让 PHANDLER_ROUTINE 不报未使用 */
#[allow(dead_code)]
fn _unused(_: PHANDLER_ROUTINE, _: *mut c_void) {}
