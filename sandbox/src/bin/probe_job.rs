//! 可行性探针 v2：把 Job Object 的三件事分开验证。
//!
//! 上一版（v1）结论是 U4 FAIL，但那个 FAIL 可能是三种原因之一：
//!   A. 进程根本没进 Job（Assign 表面成功但无效）
//!   B. 进了 Job，但 KILL_ON_JOB_CLOSE 没触发
//!   C. 触发了，但我的"还活着"判定有误
//!
//! 本版逐项验证：
//!   ① IsProcessInJob —— 确认真的在 Job 里
//!   ② TerminateJobObject —— 确认 Job 能杀掉成员（分离 A/C）
//!   ③ KILL_ON_JOB_CLOSE —— 单独测（分离 B）
//!   ④ 嵌套 Job —— 当前进程是否已在某个 Job 里（影响语义）
//!
//! 用法：`cargo run --release --bin probe_job`

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows::Win32::System::Threading::{
    CreateProcessW, OpenProcess, ResumeThread, CREATE_SUSPENDED, PROCESS_INFORMATION,
    PROCESS_QUERY_LIMITED_INFORMATION, STARTUPINFOW,
};

fn wide(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

fn alive(pid: u32) -> bool {
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(h) => {
                if h.is_invalid() {
                    false
                } else {
                    let _ = CloseHandle(h);
                    true
                }
            }
            Err(_) => false,
        }
    }
}

/// 起一个被挂起的子进程，返回 (pid, hProcess, hThread)。
fn spawn_suspended() -> Option<(u32, HANDLE, HANDLE)> {
    let mut cmd = wide("cmd.exe /c ping -n 120 127.0.0.1");
    let mut si: STARTUPINFOW = unsafe { std::mem::zeroed() };
    si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    let mut pi: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };

    let r = unsafe {
        CreateProcessW(
            PCWSTR::null(),
            PWSTR(cmd.as_mut_ptr()),
            None,
            None,
            false,
            CREATE_SUSPENDED,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        )
    };
    if r.is_err() {
        println!("    CreateProcessW 失败: {:?}", r.err());
        return None;
    }
    Some((pi.dwProcessId, pi.hProcess, pi.hThread))
}

fn new_job(kill_on_close: bool) -> Option<HANDLE> {
    let job = unsafe { CreateJobObjectW(None, PCWSTR::null()) }.ok()?;
    let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    if kill_on_close {
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    }
    let r = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    if r.is_err() {
        println!("    SetInformationJobObject 失败: {:?}", r.err());
        unsafe { let _ = CloseHandle(job); };
        return None;
    }
    Some(job)
}

fn in_job(h: HANDLE, job: HANDLE) -> String {
    let mut result = windows::Win32::Foundation::BOOL(0);
    match unsafe { IsProcessInJob(h, job, &mut result) } {
        Ok(()) => format!("{}", result.as_bool()),
        Err(e) => format!("查询失败 {e:?}"),
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针 v2：Job Object 分项验证 ===\n");

    // ── ④ 先看当前进程是否已在某个 Job 里 ──────────
    //
    // 〔为什么这条重要〕如果宿主（终端/IDE/服务）已经把我们放进一个 Job，
    // 我们的 Job 就是**嵌套 Job**。Win8+ 允许嵌套，但 KILL_ON_JOB_CLOSE
    // 在嵌套场景下的行为与顶层不同（外层 Job 才是生命周期的所有者）。
    println!("[0] 当前进程是否在某个 Job 里（job=nullptr 表示任意 Job）：");
    {
        /*
         * 〔为什么不用 process::id() as HANDLE〕
         * Rust 不允许 u32 → HANDLE 的直接转换（E0605）。
         * 而且 HANDLE 不是"进程 id 的包装"，它是一个内核句柄值 ——
         * 拿 id 强转成句柄是**语义错误**，不是类型错误。
         * 正确做法：OpenProcess 拿真实句柄。
         */
        let mut result = windows::Win32::Foundation::BOOL(0);
        let self_h = unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, std::process::id())
        };
        match self_h {
            Ok(h) => {
                match unsafe { IsProcessInJob(h, None, &mut result) } {
                    Ok(()) => println!("    在 Job 内 = {}", result.as_bool()),
                    Err(e) => println!("    查询失败 {e:?}"),
                }
                unsafe { let _ = CloseHandle(h); }
            }
            Err(e) => println!("    OpenProcess(self) 失败 {e:?}"),
        }
    }

    // ── ① IsProcessInJob：确认 Assign 真的生效 ─────
    println!("\n[1] Assign 后确认进程真的在 Job 里：");
    {
        let Some(job) = new_job(false) else {
            return std::process::ExitCode::from(2);
        };
        let Some((pid, hp, ht)) = spawn_suspended() else {
            unsafe { let _ = CloseHandle(job); };
            return std::process::ExitCode::from(2);
        };
        let assign = unsafe { AssignProcessToJobObject(job, hp) };
        println!("    pid={pid} Assign={:?}", assign.is_ok());
        println!("    IsProcessInJob = {}", in_job(hp, job));
        unsafe {
            let _ = CloseHandle(hp);
            let _ = CloseHandle(ht);
            let _ = CloseHandle(job);
        }
        // 上面关了 job 但没设 kill_on_close → 子进程应该还活着
        std::thread::sleep(std::time::Duration::from_millis(300));
        println!("    关掉无 KILL_ON_CLOSE 的 Job 后仍存活 = {}（预期 true）", alive(pid));
        let _ = std::process::Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/F"])
            .output();
    }

    // ── ② TerminateJobObject：确认 Job 能杀成员 ────
    println!("\n[2] TerminateJobObject 能否杀掉成员：");
    {
        let Some(job) = new_job(false) else {
            return std::process::ExitCode::from(2);
        };
        let Some((pid, hp, ht)) = spawn_suspended() else {
            unsafe { let _ = CloseHandle(job); };
            return std::process::ExitCode::from(2);
        };
        let _ = unsafe { AssignProcessToJobObject(job, hp) };
        unsafe { ResumeThread(ht) };
        std::thread::sleep(std::time::Duration::from_millis(500));
        println!("    pid={pid} 终止前存活 = {}", alive(pid));
        let t = unsafe { TerminateJobObject(job, 1) };
        println!("    TerminateJobObject ok={:?}", t.is_ok());
        std::thread::sleep(std::time::Duration::from_millis(800));
        let still = alive(pid);
        println!("    终止后存活 = {still}（预期 false）");
        unsafe {
            let _ = CloseHandle(hp);
            let _ = CloseHandle(ht);
            let _ = CloseHandle(job);
        }
        if still {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .output();
        }
    }

    // ── ③ KILL_ON_JOB_CLOSE：单独测 ────────────────
    println!("\n[3] KILL_ON_JOB_CLOSE：关最后一个句柄是否杀成员：");
    let mut kill_ok = false;
    {
        let Some(job) = new_job(true) else {
            return std::process::ExitCode::from(2);
        };
        let Some((pid, hp, ht)) = spawn_suspended() else {
            unsafe { let _ = CloseHandle(job); };
            return std::process::ExitCode::from(2);
        };
        let _ = unsafe { AssignProcessToJobObject(job, hp) };
        println!("    pid={pid} IsProcessInJob = {}", in_job(hp, job));
        unsafe { ResumeThread(ht) };
        std::thread::sleep(std::time::Duration::from_millis(700));
        println!("    关句柄前存活 = {}", alive(pid));
        unsafe { let _ = CloseHandle(job); };
        std::thread::sleep(std::time::Duration::from_millis(1200));
        let still = alive(pid);
        println!("    关句柄后存活 = {still}（预期 false）");
        kill_ok = !still;
        unsafe { let _ = CloseHandle(hp); let _ = CloseHandle(ht); }
        if still {
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/F"])
                .output();
        }
    }

    println!("\n=== 结论 ===");
    if kill_ok {
        println!("U4 PASS —— KILL_ON_JOB_CLOSE 生效。");
        println!("U3 —— Job 由创建进程的一方持有；对我们的架构：");
        println!("      沙箱 exe 创建被包命令 → Job 建在沙箱里；");
        println!("      Node 创建沙箱 exe → Node 侧再用一个 Job 管沙箱进程树。");
    } else {
        println!("U4 FAIL —— KILL_ON_JOB_CLOSE 未生效。");
        println!("  若 [2] TerminateJobObject 成功而 [3] 失败，说明 Job 能控制成员，");
        println!("  只是「关句柄触发」这条语义在本机/本用法下不成立 ——");
        println!("  此时应改用「显式 TerminateJobObject + 让 Node 负责调用」的设计。");
        println!("  若当前进程本身已在外部 Job 内（见 [0]），嵌套可能是原因。");
    }

    std::process::ExitCode::from(if kill_ok { 0u8 } else { 1u8 })
}
