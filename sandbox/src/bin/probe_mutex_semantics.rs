//! 探针：命名互斥量的三个关键语义（A9 的正确性基础）
//!
//! 〔为什么必须实测〕
//! A9 依赖「CreateMutexW + 判 ERROR_ALREADY_EXISTS = 单飞」这个机制。
//! 但有三处语义必须实测，不能靠推断：
//!
//!   ① `CreateMutexW(null, bInitialOwner=1, name)` 真的在**创建时**就获得所有权吗？
//!      若不然 → 「拿到 Some 就等于我持有锁」这个前提不成立。
//!
//!   ② ★ 调用 `ReleaseMutex` 后（**句柄还没关闭**），另一个进程 CreateMutexW
//!      是否仍返回 ERROR_ALREADY_EXISTS？
//!      若是 → 「锁对象存在」与「有人持有锁」被混淆 → 单飞会**误判**（以为别人在做，实际没人做）
//!      codex 的 Drop 里 ReleaseMutex + CloseHandle 是连续的，窗口很窄，
//!      但仍要实测确认这个窗口的真实宽度。
//!
//!   ③ 持有者进程**崩溃**（不调用 ReleaseMutex）→ 互斥量对象是否消失？
//!      若消失 → 下一个进程能正常获取（好）
//!      若不消失 → 会永久卡住（致命）
//!
//! 〔怎么测跨进程〕
//! 这个 exe 支持子命令，主流程用 Command 启动自己作为子进程。

use std::ffi::c_void;
use std::time::Duration;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    CloseHandle, ERROR_ALREADY_EXISTS, GetLastError, HANDLE,
};
use windows::Win32::System::Threading::{
    CreateMutexW, OpenMutexW, ReleaseMutex, MUTEX_ALL_ACCESS,
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 尝试创建/获取互斥量。返回 (是否新创建并持有, 上次错误码)。
fn try_create(name: &str) -> (bool, u32) {
    unsafe {
        let n = wide(name);
        let h = CreateMutexW(None, true, PCWSTR(n.as_ptr()));
        if h.is_err() || h.as_ref().map(|x| x.is_invalid()).unwrap_or(true) {
            return (false, GetLastError().0);
        }
        let handle = h.unwrap();
        let err = GetLastError().0;
        if err == ERROR_ALREADY_EXISTS.0 {
            let _ = CloseHandle(handle);
            return (false, err);
        }
        /* 成功创建 → 应该持有 */
        let _ = CloseHandle(handle);
        (true, err)
    }
}

fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();

    /* ── 子命令模式：hold / hold-and-die ── */
    if args.len() >= 2 && args[0] == "child" {
        let mode = &args[1];
        let name = if args.len() >= 3 { args[2].clone() } else { "probe".to_string() };
        let n = wide(&name);
        unsafe {
            let h = CreateMutexW(None, true, PCWSTR(n.as_ptr()));
            if h.is_err() {
                println!("CHILD_ERR");
                return std::process::ExitCode::from(2);
            }
            let handle = h.unwrap();
            let err = GetLastError().0;
            if err == ERROR_ALREADY_EXISTS.0 {
                println!("CHILD_MISSED");
                let _ = CloseHandle(handle);
                return std::process::ExitCode::from(3);
            }
            println!("CHILD_GOT");
            if mode == "hold" {
                std::thread::sleep(Duration::from_millis(600));
                let _ = ReleaseMutex(handle);
                let _ = CloseHandle(handle);
            } else if mode == "hold-and-die" {
                /* 不 Release、不 Close，直接退出 → 模拟崩溃 */
                std::process::exit(0);
            } else if mode == "release-keep-handle" {
                /* ★ 关键场景：ReleaseMutex 但**保持句柄打开** */
                let _ = ReleaseMutex(handle);
                std::thread::sleep(Duration::from_millis(1500));
                let _ = CloseHandle(handle);
            }
            println!("CHILD_DONE");
        }
        return std::process::ExitCode::SUCCESS;
    }

    println!("=== 探针：命名互斥量的三个关键语义 ===\n");

    /* ── ① 创建时是否即持有 ── */
    println!("[1] CreateMutexW(bInitialOwner=1) 首次创建");
    let name1 = format!("Local\\JlcProbeMutex-1-{}", std::process::id());
    let (got, err) = try_create(&name1);
    println!("    首次创建: got={got}, lastError={err}");
    println!("    〔判读〕got==true 表示创建即持有（bInitialOwner 生效）");

    /* ── ①b 同进程再创建（句柄已关闭，对象应已销毁） ── */
    println!("\n[1b] 关闭句柄后再创建同名");
    let (got2, err2) = try_create(&name1);
    println!("    再次创建: got={got2}, lastError={err2}");
    println!("    〔判读〕got2==true 表示对象已销毁（最后一个句柄关闭）");

    /* ── ①c 同进程同时持有两个句柄 ── */
    println!("\n[1c] 同进程同时打开两个句柄");
    unsafe {
        let n = wide(&name1);
        let h1 = CreateMutexW(None, true, PCWSTR(n.as_ptr()));
        if let Ok(handle1) = h1 {
            let e1 = GetLastError().0;
            let h2 = CreateMutexW(None, true, PCWSTR(n.as_ptr()));
            if let Ok(handle2) = h2 {
                let e2 = GetLastError().0;
                println!("    第一个句柄: lastError={e1}（0=新建）");
                println!("    第二个句柄: lastError={e2}（183=已存在）");
                println!("    〔判读〕第二个返回 183 说明「已存在」判定生效");
                let _ = CloseHandle(handle2);
            }
            let _ = ReleaseMutex(handle1);
            let _ = CloseHandle(handle1);
        }
    }

    /* ── ② ★★★ ReleaseMutex 但保持句柄打开 ── */
    println!("\n[2] ★★ 子进程 ReleaseMutex 后**保持句柄** 1.5 秒，主进程尝试获取");
    let name2 = format!("Local\\JlcProbeMutex-2-{}", std::process::id());
    {
        use std::process::Command;
        let exe = std::env::current_exe().expect("拿当前 exe");
        let child = Command::new(&exe)
            .args(["child", "release-keep-handle", &name2])
            .spawn();
        if let Ok(mut c) = child {
            /* 等子进程输出 CHILD_GOT 并 Release（约 0） */
            std::thread::sleep(Duration::from_millis(400));
            let (got, err) = try_create(&name2);
            println!("    主进程尝试: got={got}, lastError={err}");
            if err == ERROR_ALREADY_EXISTS.0 {
                println!("    → ★ 返回 183（已存在）—— 即使持有者已 Release，对象仍在");
                println!("      ⇒ 「对象存在」≠「有人持有锁」。**这是单飞的误判风险。**");
            } else {
                println!("    → 返回 0（新建成功）—— 对象已销毁，锁可用");
            }
            let _ = c.wait();
        } else {
            println!("    无法启动子进程");
        }
    }

    /* ── ③ 持有者崩溃（不 Release 不 Close） ── */
    println!("\n[3] ★★ 子进程持有后**直接退出**（模拟崩溃），主进程尝试获取");
    let name3 = format!("Local\\JlcProbeMutex-3-{}", std::process::id());
    {
        use std::process::Command;
        let exe = std::env::current_exe().expect("拿当前 exe");
        let child = Command::new(&exe).args(["child", "hold-and-die", &name3]).spawn();
        if let Ok(mut c) = child {
            let _ = c.wait();
            std::thread::sleep(Duration::from_millis(100));
            let (got, err) = try_create(&name3);
            println!("    主进程尝试: got={got}, lastError={err}");
            if got {
                println!("    → ★ 能获取（对象已随崩溃进程的句柄关闭而销毁）—— 不会永久卡住");
            } else {
                println!("    → ★★ 无法获取（err={err}）—— **会永久卡住！这是致命缺陷**");
            }
        } else {
            println!("    无法启动子进程");
        }
    }

    /* ── ④ 正常持有期间，另一个进程应拿不到 ── */
    println!("\n[4] 子进程正常持有 600ms 期间，主进程尝试获取");
    let name4 = format!("Local\\JlcProbeMutex-4-{}", std::process::id());
    {
        use std::process::Command;
        let exe = std::env::current_exe().expect("拿当前 exe");
        let child = Command::new(&exe).args(["child", "hold", &name4]).spawn();
        if let Ok(mut c) = child {
            std::thread::sleep(Duration::from_millis(200));
            let (got, err) = try_create(&name4);
            println!("    持有期间尝试: got={got}, lastError={err}");
            if !got && err == ERROR_ALREADY_EXISTS.0 {
                println!("    → ✓ 拿不到（单飞成立）");
            }
            let _ = c.wait();
            std::thread::sleep(Duration::from_millis(100));
            let (got2, err2) = try_create(&name4);
            println!("    子进程退出后再试: got={got2}, lastError={err2}");
            if got2 {
                println!("    → ✓ 可获取（锁已释放）");
            }
        } else {
            println!("    无法启动子进程");
        }
    }

    /* ── ⑤ OpenMutexW 探测（codex 的 read_acl_mutex_exists） ── */
    println!("\n[5] OpenMutexW 探测对象是否存在");
    unsafe {
        let n = wide(&name1);
        let h = OpenMutexW(MUTEX_ALL_ACCESS, false, PCWSTR(n.as_ptr()));
        println!("    对已销毁的对象 OpenMutexW: is_err={}", h.is_err());
        if let Err(e) = &h {
            let code = e.code().0 as u32;
            println!("    错误码: {code} ({})", if code == 2 { "ERROR_FILE_NOT_FOUND" } else { "其它" });
        }
    }

    println!("\n=== 判读汇总 ===");
    println!("① 创建即持有：见 [1]");
    println!("② ★ 对象存在 ≠ 有人持有：[2] 若返回 183 → 单飞有误判风险");
    println!("③ 崩溃后是否可恢复：[3] 若 got==true → 安全");
    println!("④ 正常持有期间单飞有效：[4]");
    println!("⑤ 探测语义：[5]");

    let _: *mut c_void = std::ptr::null_mut();
    let _: HANDLE = HANDLE::default();
    std::process::ExitCode::SUCCESS
}
