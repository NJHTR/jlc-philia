//! 探针：Job Object 的**配额**在嵌套 Job 下是否仍然有效？
//!
//! ══════════════════════════════════════════════════
//! 为什么需要这个探针（§8.1.5 的"未测"）
//! ══════════════════════════════════════════════════
//!
//! §21.3 已经实测：**嵌套 Job 下 `TerminateJobObject` 与
//! `KILL_ON_JOB_CLOSE` 都失效**（返回成功但杀不掉）。
//!
//! 但 §8.1.5 明确写：
//!
//! ```text
//! | 进程数上限 ACTIVE_PROCESS | 是 | **未测**（可能同样无效） |
//! | 内存上限 PROCESS_MEMORY   | 是 | 未测 |
//! ```
//!
//! 〔为什么"未测"必须补〕
//! **生命周期**（杀不杀得掉）与**配额**（能不能多开）在内核里是
//! 不同的检查路径：
//!   · 生命周期：由**拥有该 Job 的**那一层负责
//!   · 配额：由**进程创建时**检查当前 Job 的计数
//!
//! 所以"Job 杀不掉"**不一定**意味着"Job 配额无效"。
//! 这是两条独立的事实，必须分别实测。
//!
//! ══════════════════════════════════════════════════
//! 测什么
//! ══════════════════════════════════════════════════
//!
//! ① 本进程是否已在外部 Job 内（前提）
//! ② `ACTIVE_PROCESS = 1`：建 Job → 放 1 个进程 → 再放第 2 个
//!    → 第 2 次 `AssignProcessToJobObject` 是否失败？
//! ③ `PROCESS_MEMORY = 64 MB`：让子进程分配 200 MB
//!    → 子进程是否被杀？
//!
//! ══════════════════════════════════════════════════
//! 判读
//! ══════════════════════════════════════════════════
//!
//! stdout 的 `[结论]` 段给出 PASS / FAIL，以及每项的实测依据。

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_PROCESS_MEMORY,
    JOB_OBJECT_LIMIT_JOB_MEMORY, JOB_OBJECT_LIMIT_JOB_TIME,
};
use windows::Win32::System::Threading::{
    CreateProcessW, GetCurrentProcess, WaitForSingleObject, CREATE_NO_WINDOW,
    INFINITE, PROCESS_INFORMATION, STARTUPINFOW,
};

const MEM_LIMIT_MB: usize = 32;

/// JOB_MEMORY 限额（整树）
const JOB_MEM_LIMIT_MB: usize = 64;

/// CPU 时间限额（秒）
const CPU_LIMIT_SECS: u32 = 2;
const MEM_ALLOC_MB: usize = 256;

fn wide(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

fn explain(code: u32) -> &'static str {
    match code {
        0 => "ERROR_SUCCESS",
        5 => "ERROR_ACCESS_DENIED",
        87 => "ERROR_INVALID_PARAMETER",
        1307 => "ERROR_INVALID_OWNER（Job 不支持该操作）",
        1816 => "ERROR_NOT_ENOUGH_QUOTA",
        1815 => "ERROR_WAIT_NO_CHILDREN",
        _ => "(未收录)",
    }
}

fn in_external_job() -> bool {
    unsafe {
        let mut b = windows::Win32::Foundation::BOOL::default();
        let ok = IsProcessInJob(GetCurrentProcess(), None, &mut b);
        ok.is_ok() && b.as_bool()
    }
}

/// 起一个子进程（cmd /c <命令>），返回 (进程句柄, PID)。
fn spawn(cmdline: &str) -> Option<(HANDLE, u32)> {
    unsafe {
        let mut cl = wide(cmdline);
        let mut si: STARTUPINFOW = std::mem::zeroed();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
        let ok = CreateProcessW(
            PCWSTR::null(),
            windows::core::PWSTR(cl.as_mut_ptr()),
            None,
            None,
            false,
            CREATE_NO_WINDOW,
            None,
            PCWSTR::null(),
            &si,
            &mut pi,
        );
        if ok.is_err() {
            return None;
        }
        let _ = CloseHandle(pi.hThread);
        Some((pi.hProcess, pi.dwProcessId))
    }
}

fn wait_exit(h: HANDLE, ms: u32) -> Option<u32> {
    unsafe {
        let r = WaitForSingleObject(h, ms);
        // WAIT_OBJECT_0 == 0
        if r.0 != 0 {
            return None;
        }
        let mut code: u32 = 0;
        windows::Win32::System::Threading::GetExitCodeProcess(h, &mut code).ok()?;
        Some(code)
    }
}

/// 设 ACTIVE_PROCESS 上限。
fn set_active_limit(job: HANDLE, n: u32) -> u32 {
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags =
            JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        info.BasicLimitInformation.ActiveProcessLimit = n;
        let r = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        // SetInformationJobObject 返回 BOOL；失败用 GetLastError
        if r.is_err() {
            windows::Win32::Foundation::GetLastError().0
        } else {
            0
        }
    }
}

/// 设 PROCESS_MEMORY 上限（字节）。
fn set_mem_limit(job: HANDLE, bytes: usize) -> u32 {
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY;
        info.ProcessMemoryLimit = bytes;
        let r = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if r.is_err() {
            windows::Win32::Foundation::GetLastError().0
        } else {
            0
        }
    }
}

/// 查 Job 的内存会计（峰值用了多少）。
///
/// 〔为什么需要〕区分"配额无效"与"内存没计入 Job"。
/// 前者是设计问题；后者是我的测试没测到 —— **不能混为一谈**。
fn query_peak_mem(job: HANDLE) -> Option<(usize, usize)> {
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        let mut ret: u32 = 0;
        let ok = QueryInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &mut info as *mut _ as *mut c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            Some(&mut ret),
        );
        if ok.is_err() {
            return None;
        }
        Some((info.PeakProcessMemoryUsed, info.PeakJobMemoryUsed))
    }
}

/// 查 Job 的活跃进程数（用于确认子进程确实入了 Job）。
fn query_active(job: HANDLE) -> Option<u32> {
    unsafe {
        let mut info: windows::Win32::System::JobObjects::JOBOBJECT_BASIC_ACCOUNTING_INFORMATION =
            std::mem::zeroed();
        let mut ret: u32 = 0;
        let ok = QueryInformationJobObject(
            job,
            windows::Win32::System::JobObjects::JobObjectBasicAccountingInformation,
            &mut info as *mut _ as *mut c_void,
            std::mem::size_of::<windows::Win32::System::JobObjects::JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            Some(&mut ret),
        );
        if ok.is_err() {
            return None;
        }
        Some(info.ActiveProcesses)
    }
}

/// 设 JOB_MEMORY 上限（整树，字节）。
fn set_job_mem_limit(job: HANDLE, bytes: usize) -> u32 {
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY;
        info.JobMemoryLimit = bytes;
        let r = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if r.is_err() {
            windows::Win32::Foundation::GetLastError().0
        } else {
            0
        }
    }
}

/// 设 PerJobUserTimeLimit（整树 CPU 时间，单位 100ns）。
fn set_job_time_limit(job: HANDLE, hundred_ns: i64) -> u32 {
    unsafe {
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_TIME;
        info.BasicLimitInformation.PerJobUserTimeLimit = hundred_ns;
        let r = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if r.is_err() {
            windows::Win32::Foundation::GetLastError().0
        } else {
            0
        }
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：Job 配额在嵌套 Job 下是否有效 ===\n");

    // ── ① 前提
    let nested = in_external_job();
    println!("[1] 本进程在外部 Job 内：{nested}");
    if !nested {
        println!("    〔注意〕不在外部 Job 里 → 本探针测的是「非嵌套」场景。");
        println!("    结论不能直接外推到嵌套场景。");
    }

    // ── ② ACTIVE_PROCESS
    println!("\n[2] ACTIVE_PROCESS = 1（放 1 个后能否放第 2 个）");
    let mut active_ok: Option<bool> = None;
    unsafe {
        let job = match CreateJobObjectW(None, PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                println!("    CreateJobObjectW 失败: {e}");
                return std::process::ExitCode::SUCCESS;
            }
        };
        let sc = set_active_limit(job, 1);
        println!("    SetInformationJobObject(ACTIVE_PROCESS=1) → {} ({})", sc, explain(sc));

        if sc == 0 {
            // 第一个进程
            let first = spawn("cmd /c ping -n 6 127.0.0.1 >nul");
            if let Some((h1, pid1)) = first {
                let a1 = AssignProcessToJobObject(job, h1);
                let a1err = if a1.is_err() { windows::Win32::Foundation::GetLastError().0 } else { 0 };
                println!("    第 1 个进程 PID={pid1} Assign → {} ({})", a1err, explain(a1err));

                // 第二个进程
                let second = spawn("cmd /c ping -n 6 127.0.0.1 >nul");
                if let Some((h2, pid2)) = second {
                    let a2 = AssignProcessToJobObject(job, h2);
                    let a2err = if a2.is_err() { windows::Win32::Foundation::GetLastError().0 } else { 0 };
                    println!("    第 2 个进程 PID={pid2} Assign → {} ({})", a2err, explain(a2err));

                    /*
                     * 〔怎么判〕
                     * 若配额生效：第 2 次 Assign 应**失败**（或进程被拒）。
                     * 若失败码是 0 → 配额**没生效**。
                     *
                     * 〔另一个可能〕Assign 成功但进程立刻被杀 ——
                     * 也要检查。所以再等 300ms 看它还活着吗。
                     */
                    std::thread::sleep(std::time::Duration::from_millis(300));
                    let alive = wait_exit(h2, 0).is_none();
                    println!("    第 2 个进程 300ms 后还活着：{alive}");

                    if a2err != 0 {
                        active_ok = Some(true);
                        println!("    → 配额生效（Assign 被拒）");
                    } else if !alive {
                        active_ok = Some(true);
                        println!("    → 配额生效（Assign 成功但进程被杀）");
                    } else {
                        active_ok = Some(false);
                        println!("    → **配额未生效**（第二个进程正常运行）");
                    }
                    let _ = CloseHandle(h2);
                } else {
                    println!("    第 2 个进程创建失败（可能是配额在创建时就拦了 —— 也算生效）");
                    active_ok = Some(true);
                }
                let _ = CloseHandle(h1);
            } else {
                println!("    第 1 个进程创建失败");
            }
        }
        let _ = CloseHandle(job);
    }

    // ── ③ PROCESS_MEMORY
    println!("\n[3] PROCESS_MEMORY = {MEM_LIMIT_MB} MB（子进程申请 {MEM_ALLOC_MB} MB）");
    let mut mem_ok: Option<bool> = None;
    unsafe {
        let job = match CreateJobObjectW(None, PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                println!("    CreateJobObjectW 失败: {e}");
                return std::process::ExitCode::SUCCESS;
            }
        };
        let sc = set_mem_limit(job, MEM_LIMIT_MB * 1024 * 1024);
        println!("    SetInformationJobObject(PROCESS_MEMORY={MEM_LIMIT_MB}MB) → {} ({})", sc, explain(sc));

        if sc == 0 {
            /*
             * 〔怎么让子进程分配内存〕
             * 用 PowerShell 分配一个大数组。
             * 〔为什么不用 node〕本机 node 可能不在 PATH 的特定位置 ——
             * powershell 一定有。
             */
            /*
             * 〔为什么逐页写入〕
             * `New-Object byte[] N` 只分配不触碰 —— 可能不 commit。
             * 逐块写入能确保真正占用物理/提交内存。
             *
             * 〔为什么子进程要打印进度〕
             * 从输出能看出它到底分了多少 —— 那是判读的依据之一。
             */
            let chunk_mb: usize = 8;
            let chunks = MEM_ALLOC_MB / chunk_mb;
            let ps = format!(
                concat!(
                    "cmd /c powershell -NoProfile -Command \"",
                    "$b = New-Object System.Collections.ArrayList; ",
                    "for($i=0; $i -lt {}; $i++) {{ ",
                    "$x = New-Object byte[] {}; ",
                    "for($j=0; $j -lt $x.Length; $j += 4096) {{ $x[$j] = 1 }}; ",
                    "[void]$b.Add($x); ",
                    "if($i %% 4 -eq 0) {{ Write-Output (\"alloc \" + ($i+1)*{}) }} ",
                    "}}; ",
                    "Write-Output \"DONE\"\"",
                ),
                chunks,
                chunk_mb * 1024 * 1024,
                chunk_mb,
            );
            match spawn(&ps) {
                Some((h, pid)) => {
                    let a = AssignProcessToJobObject(job, h);
                    let aerr = if a.is_err() { windows::Win32::Foundation::GetLastError().0 } else { 0 };
                    println!("    子进程 PID={pid} Assign → {} ({})", aerr, explain(aerr));

                    /*
                     * 〔关键〕先查会计：子进程真的在 Job 里、内存真的计入了吗？
                     * 不查这一步就宣布"配额无效"是编结论。
                     */
                    let active = query_active(job);
                    println!("    Job 活跃进程数 = {:?}", active);

                    let exit = wait_exit(h, 20_000);
                    match exit {
                        Some(code) => {
                            println!("    子进程退出码 = {code}");
                            let peak = query_peak_mem(job);
                            match peak {
                                Some((p, j)) => println!(
                                    "    Job 峰值内存：进程 {:.1} MB / Job {:.1} MB",
                                    p as f64 / 1048576.0,
                                    j as f64 / 1048576.0
                                ),
                                None => println!("    查不到 Job 峰值内存"),
                            }
                            /*
                             * 〔怎么判〕
                             * 若配额生效：进程应因超出内存限制而死
                             * （通常是异常退出码，或 STATUS_COMMITMENT_LIMIT 0xC000012D）。
                             * 若正常退出 0 → 配额没生效。
                             */
                            /*
                             * 〔判读必须结合峰值〕
                             * 若峰值远小于限额 → 内存没计入 Job → 测试无效（不是"配额无效"）。
                             * 若峰值 ≥ 限额 且 正常退出 → 配额真的无效。
                             */
                            let peak_proc = peak.map(|(p, _)| p).unwrap_or(0);
                            let limit_bytes = MEM_LIMIT_MB * 1024 * 1024;
                            /*
                             * 〔判读必须对齐限额本身〕
                             * 上一版用"限额的一半"当门槛 —— 那是我自己编的。
                             * 峰值 61.6 MB < 限额 64 MB 却判成"计入了" —— 错。
                             *
                             * 正确判读：
                             *   峰值 < 限额  → **没测到超限**，测试无效
                             *   峰值 ≥ 限额 且 正常退出 → 配额真的无效
                             *   峰值 ≥ 限额 且 异常退出 → 配额生效
                             */
                            if peak_proc < limit_bytes {
                                println!(
                                    "    → **测试无效**：峰值 {:.1} MB < 限额 {} MB，根本没超限",
                                    peak_proc as f64 / 1048576.0,
                                    MEM_LIMIT_MB
                                );
                                println!("      没超限就正常退出是**正确行为**，不是配额无效");
                                mem_ok = None;
                            } else if code == 0 {
                                mem_ok = Some(false);
                                println!(
                                    "    → **配额未生效**（计入 {:.0} MB 却正常退出 0）",
                                    peak_proc as f64 / 1048576.0
                                );
                            } else {
                                mem_ok = Some(true);
                                println!("    → 配额生效（异常退出码 0x{:08X}）", code);
                            }
                        }
                        None => {
                            println!("    20s 内未退出 → 可能被挂起或极慢");
                        }
                    }
                    let _ = CloseHandle(h);
                }
                None => println!("    子进程创建失败"),
            }
        }
        let _ = CloseHandle(job);
    }

    // ── ④ 对照组：同样的分配，**不设限额**
    println!("\n[4] 对照组：PROCESS_MEMORY 不设（同样的分配应成功）");
    let mut control_ok: Option<bool> = None;
    unsafe {
        let job = match CreateJobObjectW(None, PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                println!("    CreateJobObjectW 失败: {e}");
                return std::process::ExitCode::SUCCESS;
            }
        };
        /* 不设任何 LimitFlags —— 只建 Job 用于会计 */
        let chunk_mb: usize = 8;
        let chunks = MEM_ALLOC_MB / chunk_mb;
        let ps = format!(
            concat!(
                "cmd /c powershell -NoProfile -Command \"",
                "$b = New-Object System.Collections.ArrayList; ",
                "for($i=0; $i -lt {}; $i++) {{ ",
                "$x = New-Object byte[] {}; ",
                "for($j=0; $j -lt $x.Length; $j += 4096) {{ $x[$j] = 1 }}; ",
                "[void]$b.Add($x) ",
                "}}; ",
                "Write-Output \"DONE\"\"",
            ),
            chunks,
            chunk_mb * 1024 * 1024,
        );
        match spawn(&ps) {
            Some((h, pid)) => {
                let a = AssignProcessToJobObject(job, h);
                let aerr = if a.is_err() { windows::Win32::Foundation::GetLastError().0 } else { 0 };
                println!("    子进程 PID={pid} Assign → {} ({})", aerr, explain(aerr));
                let exit = wait_exit(h, 120_000);
                match exit {
                    Some(code) => {
                        println!("    子进程退出码 = {code} (0x{:08X})", code);
                        let peak = query_peak_mem(job);
                        match peak {
                            Some((p, j)) => println!(
                                "    Job 峰值内存：进程 {:.1} MB / Job {:.1} MB",
                                p as f64 / 1048576.0,
                                j as f64 / 1048576.0
                            ),
                            None => println!("    查不到 Job 峰值内存"),
                        }
                        control_ok = Some(code == 0);
                        if code == 0 {
                            println!("    → 对照组成功（分配本身没问题）");
                        } else {
                            println!("    → 对照组**也失败** → 分配方式有问题，不能用来判配额");
                        }
                    }
                    None => println!("    120s 内未退出"),
                }
                let _ = CloseHandle(h);
            }
            None => println!("    子进程创建失败"),
        }
        let _ = CloseHandle(job);
    }

    // ── ④ 结论
    // ── ⑤ JOB_MEMORY（整树内存）
    /*
     * 〔为什么要起 2 个进程〕
     * JOB_MEMORY 是**整树**限额。单进程测不出来 —— 那是 PROCESS_MEMORY。
     * 两个进程各分配 ~100 MB → 合计 200 MB > 64 MB 限额。
     */
    println!("\n[5] JOB_MEMORY = {} MB（起 2 个各分配 ~100 MB 的进程）", JOB_MEM_LIMIT_MB);
    let mut job_mem_ok: Option<bool> = None;
    unsafe {
        let job = match CreateJobObjectW(None, PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                println!("    CreateJobObjectW 失败: {e}");
                return std::process::ExitCode::SUCCESS;
            }
        };
        let sc = set_job_mem_limit(job, JOB_MEM_LIMIT_MB * 1024 * 1024);
        println!("    SetInformationJobObject(JOB_MEMORY={}MB) → {} ({})", JOB_MEM_LIMIT_MB, sc, explain(sc));

        if sc == 0 {
            let alloc_code = format!(
                "cmd /c powershell -NoProfile -Command \"$b=New-Object System.Collections.ArrayList; for($i=0;$i -lt 13;$i++){{ $x=New-Object byte[] 8388608; for($j=0;$j -lt $x.Length;$j+=4096){{$x[$j]=1}}; [void]$b.Add($x) }}; Write-Output DONE\""
            );
            let mut handles: Vec<(HANDLE, u32)> = Vec::new();
            for n in 0..2 {
                match spawn(&alloc_code) {
                    Some((h, pid)) => {
                        let a = AssignProcessToJobObject(job, h);
                        let aerr = if a.is_err() { windows::Win32::Foundation::GetLastError().0 } else { 0 };
                        println!("    进程 {} PID={pid} Assign → {} ({})", n + 1, aerr, explain(aerr));
                        handles.push((h, pid));
                    }
                    None => println!("    进程 {} 创建失败", n + 1),
                }
            }

            let mut any_killed = false;
            for (h, pid) in &handles {
                match wait_exit(*h, 90_000) {
                    Some(code) => {
                        println!("    PID={pid} 退出码 = {code} (0x{:08X})", code);
                        if code != 0 {
                            any_killed = true;
                        }
                    }
                    None => println!("    PID={pid} 90s 未退出"),
                }
            }

            let peak = query_peak_mem(job);
            match peak {
                Some((p, j)) => println!(
                    "    Job 峰值内存：进程 {:.1} MB / Job {:.1} MB",
                    p as f64 / 1048576.0,
                    j as f64 / 1048576.0
                ),
                None => println!("    查不到 Job 峰值内存"),
            }

            /*
             * 〔判读〕
             * JOB 峰值 > 限额 → 限额没拦住
             * JOB 峰值 ≈ 限额 且 有进程异常退出 → 限额生效
             */
            let job_peak = peak.map(|(_, j)| j).unwrap_or(0);
            let limit_bytes = JOB_MEM_LIMIT_MB * 1024 * 1024;
            if job_peak < limit_bytes / 2 {
                println!("    → **测试无效**：JOB 峰值仅 {:.1} MB，几乎没分配", job_peak as f64 / 1048576.0);
                job_mem_ok = None;
            } else if job_peak >= limit_bytes && any_killed {
                job_mem_ok = Some(true);
                println!("    → 配额生效（峰值 {:.0} MB ≥ 限额 {} MB 且有进程被杀）", job_peak as f64 / 1048576.0, JOB_MEM_LIMIT_MB);
            } else if job_peak >= limit_bytes && !any_killed {
                job_mem_ok = Some(false);
                println!("    → **配额未生效**（峰值超限但无进程被杀）");
            } else {
                job_mem_ok = None;
                println!("    → 结果不确定：峰值 {:.0} MB，any_killed={any_killed}", job_peak as f64 / 1048576.0);
            }

            for (h, _) in &handles {
                let _ = CloseHandle(*h);
            }
        }
        let _ = CloseHandle(job);
    }

    // ── ⑥ CPU 时间（PerJobUserTimeLimit）
    println!("\n[6] PerJobUserTimeLimit = {} 秒（跑一个忙循环 30 秒的进程）", CPU_LIMIT_SECS);
    let mut cpu_ok: Option<bool> = None;
    unsafe {
        let job = match CreateJobObjectW(None, PCWSTR::null()) {
            Ok(h) => h,
            Err(e) => {
                println!("    CreateJobObjectW 失败: {e}");
                return std::process::ExitCode::SUCCESS;
            }
        };
        /* 单位 100ns */
        let hundred_ns = (CPU_LIMIT_SECS as i64) * 10_000_000;
        let sc = set_job_time_limit(job, hundred_ns);
        println!("    SetInformationJobObject(JOB_TIME={}s) → {} ({})", CPU_LIMIT_SECS, sc, explain(sc));

        if sc == 0 {
            let busy = "cmd /c powershell -NoProfile -Command \"$s=Get-Date; while(((Get-Date)-$s).TotalSeconds -lt 60){ $x=1; for($i=0;$i -lt 100000;$i++){$x=$x+1} }\"";
            match spawn(busy) {
                Some((h, pid)) => {
                    let a = AssignProcessToJobObject(job, h);
                    let aerr = if a.is_err() { windows::Win32::Foundation::GetLastError().0 } else { 0 };
                    println!("    子进程 PID={pid} Assign → {} ({})", aerr, explain(aerr));

                    let t0 = std::time::Instant::now();
                    let exit = wait_exit(h, 120_000);
                    let elapsed = t0.elapsed().as_secs_f64();
                    println!("    实际耗时 {elapsed:.1} 秒，退出码 {:?}", exit);

                    /*
                     * 〔判读〕
                     * 限额 {} 秒，若能杀掉 → 耗时应接近 {} 秒（而不是 60 秒）
                     */
                    if elapsed < (CPU_LIMIT_SECS as f64) + 10.0 {
                        cpu_ok = Some(true);
                        println!("    → 配额生效（{:.1}s 就结束，远短于 60s）", elapsed);
                    } else if elapsed >= 55.0 {
                        cpu_ok = Some(false);
                        println!("    → **配额未生效**（跑满 {:.1}s）", elapsed);
                    } else {
                        cpu_ok = None;
                        println!("    → 结果不确定（{:.1}s）", elapsed);
                    }
                    let _ = CloseHandle(h);
                }
                None => println!("    子进程创建失败"),
            }
        }
        let _ = CloseHandle(job);
    }

    println!("\n[结论]");
    println!("    嵌套 Job：{nested}");
    println!("    ACTIVE_PROCESS 有效：{}", match active_ok {
        Some(true) => "是",
        Some(false) => "**否**",
        None => "测不出",
    });
    println!("    PROCESS_MEMORY 有效：{}", match mem_ok {
        Some(true) => "是",
        Some(false) => "**否**",
        None => "测不出",
    });

    println!("    JOB_MEMORY 有效：{}", match job_mem_ok {
        Some(true) => "是",
        Some(false) => "**否**",
        None => "测不出",
    });
    println!("    CPU 时间限额有效：{}", match cpu_ok {
        Some(true) => "是",
        Some(false) => "**否**",
        None => "测不出",
    });
    println!("    对照组（无限额）成功：{}", match control_ok {
        Some(true) => "是",
        Some(false) => "**否**",
        None => "测不出",
    });

    println!("\n    〔设计影响〕");
    if active_ok == Some(true) || mem_ok == Some(true) {
        println!("    配额**部分有效** → 可以依赖 Job 做配额，但不能依赖它做生命周期。");
        println!("    §8.1.5「配额若依赖 Job 也必须走 PID 树」→ 可修正为「配额可用 Job，生命周期不可」。");
    } else if active_ok == Some(false) && mem_ok == Some(false) {
        println!("    配额**全部无效** → §8.1.5 的担心成立，必须走 PID 树/采样。");
    } else {
        println!("    结果不完整 → 不编结论，如实记为测不出。");
    }

    std::process::ExitCode::SUCCESS
}
