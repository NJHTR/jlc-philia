//! 探针：reparse point 的两件事
//!
//! ① `FILE_FLAG_OPEN_REPARSE_POINT` 是否真的不跟随 junction？
//! ② ★ 父目录链上的 junction 是否会被「完整路径打开」跟随？（TOCTOU 缺口验证）
//!
//! 〔为什么必须实测〕
//! A10 设计里我判断「父链是缺口」—— 那是**推断**，不是事实。
//! 用户要求"不要猜测要精确"，所以必须测出来。

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows::Win32::Storage::FileSystem::{
    CreateFileW, GetFileInformationByHandleEx, FileAttributeTagInfo, FILE_ATTRIBUTE_TAG_INFO,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
    FILE_SHARE_WRITE, OPEN_EXISTING,
};

const GENERIC_READ: u32 = 0x8000_0000;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;
const IO_REPARSE_TAG_SYMLINK: u32 = 0xA000_000C;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 打开一个路径（目录），返回 (成功?, 是否 reparse, reparse tag)
fn probe(path: &str, open_reparse: bool) -> (bool, bool, u32) {
    unsafe {
        let mut flags = FILE_FLAG_BACKUP_SEMANTICS;
        if open_reparse {
            flags |= FILE_FLAG_OPEN_REPARSE_POINT;
        }
        let w = wide(path);
        let h: HANDLE = CreateFileW(
            PCWSTR(w.as_ptr()),
            GENERIC_READ,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            None,
            OPEN_EXISTING,
            flags,
            None,
        )
        .unwrap_or(INVALID_HANDLE_VALUE);

        if h == INVALID_HANDLE_VALUE {
            return (false, false, 0);
        }

        let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
        let ok = GetFileInformationByHandleEx(
            h,
            FileAttributeTagInfo,
            &mut info as *mut _ as *mut c_void,
            std::mem::size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
        .is_ok();
        let _ = CloseHandle(h);
        if !ok {
            return (true, false, 0);
        }
        let is_reparse = (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
        (true, is_reparse, info.ReparseTag)
    }
}

fn tag_name(t: u32) -> &'static str {
    match t {
        IO_REPARSE_TAG_MOUNT_POINT => "MOUNT_POINT(junction)",
        IO_REPARSE_TAG_SYMLINK => "SYMLINK",
        0 => "(无)",
        _ => "(其它)",
    }
}

fn main() -> std::process::ExitCode {
    let base = std::env::temp_dir().join(format!("reparse-probe-{}", std::process::id()));
    let target = base.join("target");
    let link = base.join("link");
    let sub = link.join("inner");

    /*
     * 〔顺序很重要 —— 第一次写错了〕
     * 我原来先 create_dir_all(&sub)，而 sub = link\inner ——
     * 那会**先创建 link 目录**，于是 mklink /J 报
     * "Cannot create a file when that file already exists"。
     *
     * 正确顺序：建 base 和 target → mklink 造 junction → 再建 target\inner。
     */
    std::fs::create_dir_all(&target).ok();

    /* 用 mklink /J 造 junction（/D 造 symlink 需要管理员或开发者模式） */
    let mklink = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .arg(&link)
        .arg(&target)
        .output();

    let created = match &mklink {
        Ok(o) => o.status.success(),
        Err(_) => false,
    };

    /* junction 建好之后再建它下面的子目录（此时会通过 junction 落到 target 里） */
    std::fs::create_dir_all(&sub).ok();

    println!("=== reparse point 探针 ===\n");
    println!("临时目录: {}", base.display());
    println!("junction 创建: {}", created);
    if !created {
        println!("\n〔未能创建 junction，后续测试无意义〕");
        println!("mklink 输出: {:?}", mklink.as_ref().map(|o| String::from_utf8_lossy(&o.stderr).to_string()));
        std::fs::remove_dir_all(&base).ok();
        return std::process::ExitCode::from(1);
    }

    println!("\n[①] 对 junction 本身打开");
    let (ok, r1, t1) = probe(&link.to_string_lossy(), true);
    println!("    带 OPEN_REPARSE_POINT : 打开={ok} reparse={r1} tag={:#X} {}", t1, tag_name(t1));

    let (ok2, r2, t2) = probe(&link.to_string_lossy(), false);
    println!("    不带该标志           : 打开={ok2} reparse={r2} tag={:#X} {}", t2, tag_name(t2));
    println!();
    println!("    预期：带标志 → reparse=true tag=MOUNT_POINT");
    println!("          不带标志 → reparse=false（已跟随到真实目录）");

    println!("\n[②] ★ 关键：通过 junction 打开它下面的子目录");
    let (ok3, r3, t3) = probe(&sub.to_string_lossy(), true);
    println!("    link\\inner 带标志    : 打开={ok3} reparse={r3} tag={:#X} {}", t3, tag_name(t3));
    let (ok4, r4, t4) = probe(&sub.to_string_lossy(), false);
    println!("    link\\inner 不带标志  : 打开={ok4} reparse={r4} tag={:#X} {}", t4, tag_name(t4));

    println!("\n=== 判读 ===");
    if ok3 {
        println!("**link\\inner 能被打开** —— 说明 `OPEN_REPARSE_POINT` 只作用于**最终分量**，");
        println!("父目录链上的 junction **不会被拦**。");
        println!("→ **父链是缺口，我们的设计必须逐级检查。**");
    } else {
        println!("link\\inner 打不开 —— 说明内核会拦父链上的 junction。");
        println!("→ 父链不是缺口，不需要逐级检查。");
    }

    std::fs::remove_dir_all(&base).ok();
    std::process::ExitCode::SUCCESS
}
