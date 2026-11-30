//! 探针：`GetFinalPathNameByHandleW` 的缓冲区不足语义
//!
//! 〔为什么必须测〕
//! codex 用「2 个 u16 的极小缓冲区」判根目录（acl.rs:992）。
//! 这个技巧**依赖**「缓冲区不足时返回所需长度」这个语义。
//! 若那个语义不成立，整个判据就错了。
//!
//! 测四个用例：
//!   ① C:\               → 预期 length=1, buffer="\"
//!   ② C:\ws             → 预期 length>2（缓冲区不足，返回所需长度）
//!   ③ junction → C:\    → 预期 length=1（解析后是根）
//!   ④ 正常目录（非根）  → 用足够大的缓冲区，看完整返回值

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetFinalPathNameByHandleW, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, VOLUME_NAME_NONE,
};

const GENERIC_READ: u32 = 0x8000_0000;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 用给定的缓冲区大小调用 GetFinalPathNameByHandleW，返回 (返回长度, 内容)
fn query(path: &str, buf_len: usize) -> Option<(u32, String)> {
    unsafe {
        let w = wide(path);
        let h: HANDLE = CreateFileW(
            PCWSTR(w.as_ptr()),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS, // 目录需要这个标志
            None,
        )
        .unwrap_or(INVALID_HANDLE_VALUE);
        if h == INVALID_HANDLE_VALUE {
            return None;
        }
        let mut buf = vec![0u16; buf_len];
        /*
         * 〔签名注意〕windows crate 的 GetFinalPathNameByHandleW 是：
         *   (hfile, &mut [u16], flags) -> u32
         * 缓冲区大小**由切片长度推断**，不是单独参数。
         */
        let n = GetFinalPathNameByHandleW(h, &mut buf, VOLUME_NAME_NONE);
        let _ = CloseHandle(h);
        /* 只有 n < buf_len 时内容才完整 */
        let content = if (n as usize) < buf_len {
            String::from_utf16_lossy(&buf[..n as usize])
        } else {
            String::from("<缓冲区不足>")
        };
        Some((n, content))
    }
}

fn main() -> std::process::ExitCode {
    println!("=== GetFinalPathNameByHandleW 缓冲区语义 ===\n");

    let tmp = std::env::temp_dir();
    let tmp_s = tmp.to_string_lossy().to_string();

    /* ① 根目录，小缓冲 */
    println!("[①] C:\\  用 2 u16 缓冲");
    match query("C:\\", 2) {
        Some((n, c)) => {
            println!("    返回长度={n}  内容={c:?}");
            println!("    判据 length==1 ? {}", n == 1);
        }
        None => println!("    打开失败"),
    }

    /* ①b 根目录，大缓冲（看真实内容） */
    println!("\n[①b] C:\\  用 260 u16 缓冲（对照）");
    match query("C:\\", 260) {
        Some((n, c)) => println!("    返回长度={n}  内容={c:?}"),
        None => println!("    打开失败"),
    }

    /* ② 普通目录，小缓冲 → 关键：是否返回所需长度 */
    println!("\n[②] {}  用 2 u16 缓冲（关键用例）", tmp_s);
    match query(&tmp_s, 2) {
        Some((n, c)) => {
            println!("    返回长度={n}  内容={c:?}");
            println!("    是否 >2（缓冲区不足→返回所需长度）? {}", n > 2);
        }
        None => println!("    打开失败"),
    }

    /* ②b 普通目录，大缓冲 */
    println!("\n[②b] 同上，用 260 u16 缓冲（对照）");
    match query(&tmp_s, 260) {
        Some((n, c)) => println!("    返回长度={n}  内容={c:?}"),
        None => println!("    打开失败"),
    }

    /* ③ junction 指向根 */
    let base = tmp.join(format!("rootprobe-{}", std::process::id()));
    let link = base.join("toroot");
    std::fs::create_dir_all(&base).ok();
    let mk = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg("C:\\")
        .output();
    let made = mk.as_ref().map(|o| o.status.success()).unwrap_or(false);
    println!("\n[③] junction 指向 C:\\  创建={made}");
    if made {
        let ls = link.to_string_lossy().to_string();
        match query(&ls, 2) {
            Some((n, c)) => {
                println!("    返回长度={n}  内容={c:?}  判据 length==1 ? {}", n == 1);
            }
            None => println!("    打开失败"),
        }
        match query(&ls, 260) {
            Some((n, c)) => println!("    (260 缓冲) 返回长度={n}  内容={c:?}"),
            None => {}
        }
    } else {
        println!("    junction 创建失败（跳过）");
    }

    /* ④ 带 .. 的路径 */
    println!("\n[④] {} ..\\{}  用 2 u16 缓冲（看 .. 是否被解析）", tmp_s, base.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default());
    let dotdot = format!("{}\\..", base.to_string_lossy());
    match query(&dotdot, 2) {
        Some((n, c)) => println!("    返回长度={n}  内容={c:?}"),
        None => println!("    打开失败"),
    }

    std::fs::remove_dir_all(&base).ok();

    println!("\n=== 判读 ===");
    println!("codex 的判据成立需要两条同时为真：");
    println!("  (a) 根目录 → 返回长度 == 1");
    println!("  (b) 非根目录 + 小缓冲 → 返回长度 > 缓冲区大小（=所需长度）");
    println!();
    println!("若 (b) 不成立（例如返回 0 或截断），小缓冲区技巧**不可用**，");
    println!("必须改用大缓冲区 + 字符串比较。");
    let _: *mut c_void = std::ptr::null_mut();

    std::process::ExitCode::SUCCESS
}
