// 探针：实测 CreateProcessWithLogonW 是否支持 CREATE_SUSPENDED。
//
// 〔为什么要实测〕MSDN 对 dwCreationFlags 的可接受值没有明确排除 CREATE_SUSPENDED，
// 但"没有明确排除"不等于"支持" -> 必须实测。
//
// 〔判定标准〕
// 1. 调用成功（不报 ERROR_INVALID_PARAMETER）
// 2. 进程确实处于挂起状态 -> ResumeThread 返回 > 0（挂起计数从 1 减到 0）
// 3. NtResumeProcess 也能恢复

use std::ffi::c_void;

#[link(name = "ntdll")]
unsafe extern "system" {
    fn NtResumeProcess(process_handle: *mut c_void) -> i32;
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn main() {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::GetLastError;
    use windows::Win32::System::Threading::{
        CreateProcessWithLogonW, ResumeThread, PROCESS_INFORMATION, STARTUPINFOW,
        CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, CREATE_SUSPENDED,
        CREATE_PROCESS_LOGON_FLAGS,
    };

    let user = std::env::var("USERNAME").unwrap_or_default();
    let domain = ".";
    let password = std::env::var("JLC_PROBE_PASSWORD").unwrap_or_default();

    if password.is_empty() {
        println!("SKIP: JLC_PROBE_PASSWORD 未设置 —— 无法调用 CreateProcessWithLogonW");
        println!("（注：CreateProcessWithLogonW 需要明文密码）");
        return;
    }

    let exe = "cmd.exe";
    let cmdline = "cmd.exe /c ping -n 30 127.0.0.1 >nul";

    let mut cmdline_vec = to_wide(cmdline);
    let exe_wide = to_wide(exe);
    let cwd_wide = to_wide("C:\\Windows");
    let user_wide = to_wide(&user);
    let domain_wide = to_wide(domain);
    let password_wide = to_wide(&password);

    let mut si = STARTUPINFOW::default();
    si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;

    let mut pi = PROCESS_INFORMATION::default();

    println!("=== 测试 1：CREATE_SUSPENDED ===");
    let r = unsafe {
        CreateProcessWithLogonW(
            PCWSTR(user_wide.as_ptr()),
            PCWSTR(domain_wide.as_ptr()),
            PCWSTR(password_wide.as_ptr()),
            CREATE_PROCESS_LOGON_FLAGS(0),
            PCWSTR(exe_wide.as_ptr()),
            PWSTR(cmdline_vec.as_mut_ptr()),
            CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
            None,
            PCWSTR(cwd_wide.as_ptr()),
            &si,
            &mut pi,
        )
    };

    if r.is_err() {
        let e = unsafe { GetLastError() };
        println!("FAIL: CreateProcessWithLogonW + CREATE_SUSPENDED 失败: Win32 {}", e.0);
        println!("  结论：**不支持** CREATE_SUSPENDED");
        return;
    }

    println!("OK: 调用成功，PID={}", pi.dwProcessId);

    /* ★ 关键判定：进程真的挂起了吗？
     * ResumeThread 返回**之前的挂起计数**：
     * - 若 CREATE_SUSPENDED 生效 -> 计数为 1 -> 返回 1
     * - 若没生效 -> 计数为 0 -> 返回 0（或 u32::MAX 表示失败）
     */
    let prev = unsafe { ResumeThread(pi.hThread) };
    println!("ResumeThread 返回 {}", prev);
    if prev == 1 {
        println!("PASS: 进程确实处于挂起状态（挂起计数=1）");
        println!("  结论：**支持** CREATE_SUSPENDED");
    } else if prev == 0 {
        println!("FAIL: 挂起计数=0 -> 进程**没有**被挂起");
        println!("  结论：CREATE_SUSPENDED 被**忽略**");
    } else {
        println!("UNKNOWN: ResumeThread 返回 {prev}（0x{prev:X}）");
    }

    /* 清理 */
    unsafe {
        let _ = windows::Win32::System::Threading::TerminateProcess(pi.hProcess, 1);
        let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        let _ = windows::Win32::Foundation::CloseHandle(pi.hProcess);
    }

    println!("");
    println!("=== 测试 2：NtResumeProcess 可用性 ===");
    println!("（已在测试 1 里用 ResumeThread 恢复，NtResumeProcess 的用法在 Job 测试里已验证）");
}
