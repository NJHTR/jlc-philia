//! 探针：`CloseHandle` 是否自动释放互斥量所有权？
//!
//! 〔为什么需要〕
//! A9 破坏验证场景②（Drop 里去掉 `ReleaseMutex`）**没有被任何测试抓到**。
//! 这说明：只 CloseHandle 不 Release，锁仍然能正常释放。
//!
//! 若成立 → `ReleaseMutex` 可能是**冗余**的（但保留它更明确）。
//! 若不然 → 我的测试有缺口。
//!
//! 〔必须实测，不能猜〕
//! MSDN 说：关闭句柄时，若进程持有互斥量且未释放，
//! 系统会**把互斥量标记为 abandoned**（下一个等待者得到 WAIT_ABANDONED）。
//! 但「对象销毁」与「abandoned」是两个不同的结局。

use std::time::Duration;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, ERROR_ALREADY_EXISTS, GetLastError};
use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, WaitForSingleObject};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn try_create(name: &str) -> (bool, u32) {
    unsafe {
        let n = wide(name);
        let h = CreateMutexW(None, true, PCWSTR(n.as_ptr()));
        match h {
            Ok(handle) => {
                let err = GetLastError().0;
                if err == ERROR_ALREADY_EXISTS.0 {
                    let _ = CloseHandle(handle);
                    (false, err)
                } else {
                    let _ = CloseHandle(handle);
                    (true, err)
                }
            }
            Err(_) => (false, 9999),
        }
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：CloseHandle 是否自动释放互斥量 ===\n");

    let base = format!("Local\\JlcProbeAutoRelease-{}", std::process::id());

    /* ── 场景 A：只 CloseHandle，不 Release ── */
    println!("[A] 获取后**只 CloseHandle**（不 Release），然后重新获取");
    {
        let name = format!("{base}-A");
        let n = wide(&name);
        unsafe {
            let h = CreateMutexW(None, true, PCWSTR(n.as_ptr())).expect("创建");
            let err = GetLastError().0;
            println!("    首次创建: lastError={err}（0=新建并持有）");
            let _ = CloseHandle(h); // ★ 不 Release
        }
        std::thread::sleep(Duration::from_millis(50));
        let (got, err) = try_create(&name);
        println!("    重新获取: got={got}, lastError={err}");
        if got {
            println!("    → ★ 能获取 —— CloseHandle 已使对象销毁（Release 不是必需）");
        } else {
            println!("    → ★★ 无法获取 —— 锁泄漏！Release 是必需的");
        }
    }

    /* ── 场景 B：Release 后 CloseHandle（正常路径） ── */
    println!("\n[B] 获取后 Release + CloseHandle（正常路径）");
    {
        let name = format!("{base}-B");
        let n = wide(&name);
        unsafe {
            let h = CreateMutexW(None, true, PCWSTR(n.as_ptr())).expect("创建");
            let err = GetLastError().0;
            println!("    首次创建: lastError={err}");
            let _ = ReleaseMutex(h);
            let _ = CloseHandle(h);
        }
        std::thread::sleep(Duration::from_millis(50));
        let (got, err) = try_create(&name);
        println!("    重新获取: got={got}, lastError={err}");
    }

    /* ── 场景 C：持有期间另一线程 WaitForSingleObject 的行为 ── */
    println!("\n[C] ★ 持有期间，另一线程等待同一互斥量");
    {
        let name = format!("{base}-C");
        let n = wide(&name);
        unsafe {
            let h_owner = CreateMutexW(None, true, PCWSTR(n.as_ptr())).expect("创建");

            let n2 = n.clone();
            let waiter = std::thread::spawn(move || {
                let h = CreateMutexW(None, false, PCWSTR(n2.as_ptr())).expect("打开");
                let err = GetLastError().0;
                /* 尝试等待 300ms */
                let r = WaitForSingleObject(h, 300);
                let _ = CloseHandle(h);
                (err, r.0)
            });

            std::thread::sleep(Duration::from_millis(50));
            /* 主线程释放 */
            let _ = ReleaseMutex(h_owner);
            let (open_err, wait_result) = waiter.join().unwrap();
            let _ = CloseHandle(h_owner);

            println!("    等待者 CreateMutexW 的 lastError: {open_err}（183=已存在）");
            println!("    等待结果: {wait_result}");
            println!("    〔判读〕");
            println!("      0   = WAIT_OBJECT_0 → 拿到了（主线程已 Release）");
            println!("      258 = WAIT_TIMEOUT  → 超时（主线程没释放）");
        }
    }

    /* ── 场景 D：持有者线程结束时（不 Release）另一线程能否拿到 ── */
    println!("\n[D] ★ 持有者线程退出（不 Release 不 Close），另一线程能否拿到");
    {
        let name = format!("{base}-D");
        let n = name.clone();

        /* 在子线程里创建并持有，然后线程结束（句柄泄漏，但线程退出不关句柄） */
        let holder = std::thread::spawn(move || {
            let nw = wide(&n);
            unsafe {
                let h = CreateMutexW(None, true, PCWSTR(nw.as_ptr())).expect("创建");
                let err = GetLastError().0;
                println!("    子线程创建: lastError={err}");
                /* ★ 不 Close 不 Release —— 句柄泄漏，线程退出时句柄**不会**自动关闭 */
                std::mem::forget(h);
            }
        });
        let _ = holder.join();

        std::thread::sleep(Duration::from_millis(50));
        let (got, err) = try_create(&name);
        println!("    主线程重新获取: got={got}, lastError={err}");
        if got {
            println!("    → 能获取");
        } else {
            println!("    → ★★ 无法获取 —— 泄漏的句柄使对象永久存在（进程内）");
            println!("       〔这正是 A9 的 Drop 必须 CloseHandle 的原因〕");
        }
    }

    println!("\n=== 判读汇总 ===");
    println!("A: 只 CloseHandle → 若 got=true，说明 CloseHandle 足够释放");
    println!("B: Release + Close → 正常路径基线");
    println!("C: 等待者行为 → 验证单飞 vs 排队的实际语义");
    println!("D: 句柄泄漏 → 若 got=false，说明 CloseHandle 是必需的（对象不随线程退出销毁）");

    std::process::ExitCode::SUCCESS
}
