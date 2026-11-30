//! 探针：命名互斥量的单飞语义是否真的成立？
//!
//! 〔为什么必须实测〕
//! codex 用 `CreateMutexW(NULL, 1, name)` + 判 `ERROR_ALREADY_EXISTS` 实现单飞。
//! 但这个组合的行为有微妙之处：
//!   · initialOwner=1 → 创建者立即拥有
//!   · 若已存在 → 返回一个**新句柄**（指向同一个互斥量），且 GetLastError=ERROR_ALREADY_EXISTS
//!   · codex 立即 CloseHandle 这个新句柄
//!
//! **问题**：两个进程**同时**调用时，是否严格只有一个拿到 Some？
//! 还是可能两个都拿到（因为 GetLastError 是线程局部的）？
//!
//! 这决定我们的实现能否照抄。

use std::ffi::c_void;

use windows::core::{PCWSTR, w};
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex};

fn main() -> std::process::ExitCode {
    let mut args = std::env::args().skip(1);
    let mode = args.next().unwrap_or_default();

    match mode.as_str() {
        /* 子进程模式：抢一次锁，报告结果 */
        "child" => {
            let name = args.next().unwrap_or_else(|| "Local\\JlcProbeMutex".to_string());
            let tag = args.next().unwrap_or_else(|| "?".to_string());
            let wname: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
            unsafe {
                let h: HANDLE = CreateMutexW(None, true, PCWSTR(wname.as_ptr())).unwrap_or_default();
                if h.is_invalid() || h.0.is_null() {
                    println!("{tag}: CreateMutexW 失败 err={}", GetLastError().0);
                    return std::process::ExitCode::from(2);
                }
                let err = GetLastError();
                let got = err != ERROR_ALREADY_EXISTS;
                println!(
                    "{tag}: {} (lastError={})",
                    if got { "GOT" } else { "MISSED" },
                    err.0
                );
                /* 拿到的人短暂持有，让并发窗口可观测 */
                if got {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    let _ = ReleaseMutex(h);
                }
                let _ = CloseHandle(h);
            }
            std::process::ExitCode::SUCCESS
        }

        /* 主模式：起 N 个子进程并发抢锁，统计拿到几个 */
        _ => {
            let n: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(8);
            println!("=== 命名互斥量单飞语义实测 ===\n");
            println!("并发子进程数: {n}");

            let exe = std::env::current_exe().expect("current_exe");
            let mut children = Vec::new();
            for i in 0..n {
                let c = std::process::Command::new(&exe)
                    .args(["child", "Local\\JlcProbeMutex", &format!("p{i}")])
                    .stdout(std::process::Stdio::piped())
                    .spawn()
                    .expect("spawn");
                children.push((i, c));
            }

            let mut got = 0;
            let mut missed = 0;
            for (i, c) in children {
                let out = c.wait_with_output().expect("wait");
                let s = String::from_utf8_lossy(&out.stdout);
                let line = s.trim();
                print!("  p{i}: {line}");
                if line.contains("GOT") {
                    got += 1;
                } else if line.contains("MISSED") {
                    missed += 1;
                }
                println!();
            }

            println!("\n=== 判读 ===");
            println!("拿到锁: {got}");
            println!("没拿到: {missed}");
            if got == 1 {
                println!("→ **单飞语义成立**：恰好一个拿到，可以照抄 codex 的做法。");
            } else if got == 0 {
                println!("→ 异常：没人拿到（可能是竞态窗口太窄）");
                println!("   → 取不到结论，标记 INCONCLUSIVE");
            } else {
                println!("→ **单飞语义不成立**：{got} 个都拿到了！");
                println!("   → 不能照抄 codex；必须加额外的成对校验");
            }
            let _: c_void;
            let _ = w!("");
            std::process::ExitCode::SUCCESS
        }
    }
}
