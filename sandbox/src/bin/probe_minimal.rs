//! 最小探针：单独测 `GetConsoleProcessList` 和 `SetConsoleCtrlHandler`。
//!
//! 〔为什么单独测〕
//! probe_ctrl_c_same_proc 一运行就崩溃（无输出、exit=1）。
//! 需要隔离出到底是哪个调用出问题。

fn main() -> std::process::ExitCode {
    println!("step 1: main entered");

    /* ① SetConsoleCtrlHandler */
    let r1 = unsafe {
        windows::Win32::System::Console::SetConsoleCtrlHandler(
            None,
            windows::Win32::Foundation::BOOL(1),
        )
    };
    println!("step 2: SetConsoleCtrlHandler(None, TRUE) -> is_ok={}", r1.is_ok());

    /* ② GetConsoleProcessList */
    let mut buf = vec![0u32; 64];
    let n = unsafe {
        windows::Win32::System::Console::GetConsoleProcessList(&mut buf)
    };
    println!("step 3: GetConsoleProcessList -> {n}");

    println!("step 4: done");
    std::process::ExitCode::SUCCESS
}
