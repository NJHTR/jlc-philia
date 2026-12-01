//! A9 集成测试：**跨进程**互斥语义。
//!
//! 〔为什么必须跨进程〕
//! A9 的存在理由是「两个独立的沙箱进程同时改同一目录」。
//! 同进程测试（`acl_mutex.rs` 里的单测）证明不了跨进程行为 ——
//! 因为同进程可能被某些进程内机制影响（虽然命名互斥量不受影响，但必须验证）。
//!
//! 〔怎么测〕
//! 用 `Command` 启动本 exe 的另一个实例作为子进程，
//! 子进程获取锁后睡眠，父进程在持有期间尝试获取 → 应失败。
//!
//! 〔实测依据（probe_mutex_semantics）〕
//!   ① CreateMutexW(bInitialOwner=1) 创建即持有
//!   ② ★ Release 但保持句柄 → 别的进程仍见 183（误判窗口）
//!   ③ 持有者崩溃 → 对象销毁 → 下一个能获取（不会永久卡住）
//!   ④ 正常持有 → 183；退出后 → 可获取

use std::process::Command;
use std::time::Duration;

use jlc_sandbox::acl_mutex::{acl_mutex_exists, try_acquire_acl_mutex};

/// 子进程模式：获取锁 → 打印 → 睡眠 → 退出（Drop 自动释放）
fn child_hold(name: &str, hold_ms: u64) {
    let g = try_acquire_acl_mutex(name).expect("子进程获取锁不应报错");
    match g {
        Some(_guard) => {
            println!("CHILD_GOT");
            std::thread::sleep(Duration::from_millis(hold_ms));
            println!("CHILD_RELEASING");
            /* _guard 在函数结束时 Drop → Release + Close */
        }
        None => {
            println!("CHILD_MISSED");
        }
    }
}

/// 子进程模式：获取锁后**不释放直接退出**（模拟崩溃）
fn child_die_holding(name: &str) {
    let g = try_acquire_acl_mutex(name).expect("获取锁不应报错");
    if g.is_some() {
        println!("CHILD_GOT");
        /* 故意不 drop：用 std::process::exit 跳过 Drop */
        std::process::exit(0);
    } else {
        println!("CHILD_MISSED");
        std::process::exit(1);
    }
}

#[test]
fn cross_process_exclusion() {
    let path = format!(r"C:\jlc-xproc-{}", std::process::id());
    let exe = std::env::current_exe().expect("拿到测试 exe");

    /* 启动子进程持有锁 800ms */
    let mut child = Command::new(&exe)
        .args(["--exact", "child_helper_hold", "--nocapture"])
        .env("JLC_CHILD_MODE", "hold")
        .env("JLC_CHILD_PATH", &path)
        .spawn()
        .expect("启动子进程");

    /* 等子进程拿到锁 */
    std::thread::sleep(Duration::from_millis(300));

    /* 父进程尝试获取 → 应失败（单飞） */
    let g = try_acquire_acl_mutex(&path).expect("父进程获取不应报错");
    assert!(
        g.is_none(),
        "★★ 跨进程：子进程持有期间，父进程必须拿不到（返回 None）"
    );

    /* 探测应报「存在」 */
    let exists = acl_mutex_exists(&path).expect("探测不应报错");
    assert!(exists, "★★ 跨进程：持有期间 acl_mutex_exists 应返回 true");

    let _ = child.wait();

    /* 子进程退出后 → 应能获取 */
    std::thread::sleep(Duration::from_millis(150));
    let g2 = try_acquire_acl_mutex(&path).expect("退出后获取不应报错");
    assert!(
        g2.is_some(),
        "★★ 跨进程：子进程退出后，父进程应能获取"
    );
    drop(g2);

    let exists2 = acl_mutex_exists(&path).expect("退出后探测不应报错");
    assert!(!exists2, "★★ 跨进程：子进程退出后对象应销毁");
}

#[test]
fn cross_process_crash_does_not_deadlock() {
    /*
     * 〔为什么这个测试重要〕
     * 实测③ 说「持有者崩溃后对象随句柄关闭销毁 → 下一个能获取」。
     * 若不然 → 沙箱会永久卡住。
     * 本测试验证这个属性在跨进程下成立。
     */
    let path = format!(r"C:\jlc-crash-{}", std::process::id());
    let exe = std::env::current_exe().expect("拿到测试 exe");

    let mut child = Command::new(&exe)
        .args(["--exact", "child_helper_die", "--nocapture"])
        .env("JLC_CHILD_MODE", "die")
        .env("JLC_CHILD_PATH", &path)
        .spawn()
        .expect("启动子进程");

    let status = child.wait().expect("等子进程");
    assert!(status.success(), "子进程应成功获取锁后退出");

    /* 子进程已死（未 Release）→ 对象应已销毁 */
    std::thread::sleep(Duration::from_millis(100));
    let g = try_acquire_acl_mutex(&path).expect("崩溃后获取不应报错");
    assert!(
        g.is_some(),
        "★★★ 崩溃的持有者不该永久阻塞后续进程（对象应随句柄关闭销毁）"
    );
    drop(g);
}

/* ── 辅助测试（被子进程调用） ── */

#[test]
fn child_helper_hold() {
    if std::env::var("JLC_CHILD_MODE").as_deref() != Ok("hold") {
        return;
    }
    let path = std::env::var("JLC_CHILD_PATH").expect("需要 JLC_CHILD_PATH");
    child_hold(&path, 800);
}

#[test]
fn child_helper_die() {
    if std::env::var("JLC_CHILD_MODE").as_deref() != Ok("die") {
        return;
    }
    let path = std::env::var("JLC_CHILD_PATH").expect("需要 JLC_CHILD_PATH");
    child_die_holding(&path);
}
