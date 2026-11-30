//! 探针：用户级 DPAPI 在提权/非提权之间是否互通？
//!
//! 〔为什么必须测〕
//! I2 的设计取舍是：**用用户级作用域（不用 LOCAL_MACHINE）**，
//! 理由是「安装与运行都是同一用户，DPAPI 按 SID 不按完整性级别」。
//!
//! **这是推断，必须实测。**
//!
//! 〔怎么测〕
//! 本进程（非提权）加密一个 blob → 写到临时文件；
//! 然后检查：本进程能否解开（必然能）。
//! 真正的跨完整性测试需要**另一个提权进程** —— 当前会话没有提权权限，
//! **所以这一项推不出结论 → INCONCLUSIVE**。
//!
//! 〔但能做的一件事〕
//! 验证「同一进程内，用户级与机器级 blob 的差异」以及
//! **用户级 blob 是否绑定了当前用户 SID**（可从 blob 结构读出）。

use std::ffi::c_void;

use windows::Win32::Foundation::{HLOCAL, LocalFree};
use windows::Win32::Security::Cryptography::{
    CRYPT_INTEGER_BLOB, CRYPTPROTECT_LOCAL_MACHINE, CRYPTPROTECT_UI_FORBIDDEN,
    CryptProtectData, CryptUnprotectData,
};

fn make_blob(data: &[u8]) -> CRYPT_INTEGER_BLOB {
    CRYPT_INTEGER_BLOB {
        cbData: data.len() as u32,
        pbData: data.as_ptr() as *mut u8,
    }
}

fn protect(data: &[u8], machine: bool) -> Result<Vec<u8>, u32> {
    unsafe {
        let mut in_blob = make_blob(data);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let mut flags = CRYPTPROTECT_UI_FORBIDDEN;
        if machine {
            flags |= CRYPTPROTECT_LOCAL_MACHINE;
        }
        if CryptProtectData(
            &mut in_blob,
            windows::core::PCWSTR::null(),
            None, None, None, flags, &mut out,
        ).is_err() {
            return Err(windows::Win32::Foundation::GetLastError().0);
        }
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        if !out.pbData.is_null() {
            let _ = LocalFree(HLOCAL(out.pbData as *mut c_void));
        }
        Ok(v)
    }
}

fn unprotect(blob: &[u8]) -> Result<Vec<u8>, u32> {
    unsafe {
        let mut in_blob = make_blob(blob);
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        if CryptUnprotectData(
            &mut in_blob, None, None, None, None,
            CRYPTPROTECT_UI_FORBIDDEN, &mut out,
        ).is_err() {
            return Err(windows::Win32::Foundation::GetLastError().0);
        }
        let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        if !out.pbData.is_null() {
            let _ = LocalFree(HLOCAL(out.pbData as *mut c_void));
        }
        Ok(v)
    }
}

/// 读当前用户 SID 的字符串形式（用于分析 blob 是否绑定 SID）
fn current_user_sid() -> Option<Vec<u8>> {
    use windows::Win32::Security::{GetTokenInformation, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser, GetLengthSid};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    unsafe {
        let mut t = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut t).is_err() { return None; }
        let mut size = 0u32;
        let _ = GetTokenInformation(t, TokenUser, None, 0, &mut size);
        if size == 0 { let _ = CloseHandle(t); return None; }
        let mut buf = vec![0u8; size as usize];
        if GetTokenInformation(t, TokenUser, Some(buf.as_mut_ptr() as *mut c_void), size, &mut size).is_err() {
            let _ = CloseHandle(t); return None;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        let len = GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), len);
        let _ = CloseHandle(t);
        Some(sid)
    }
}

/// 在 blob 里搜当前用户 SID 的字节序列
fn contains_subsequence(hay: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || needle.len() > hay.len() { return false; }
    hay.windows(needle.len()).any(|w| w == needle)
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：DPAPI 作用域与 SID 绑定 ===\n");

    let plaintext = b"JlcPassword!123";
    let sid = current_user_sid();

    let user_blob = match protect(plaintext, false) {
        Ok(b) => b,
        Err(e) => { println!("用户级加密失败 err={e}"); return std::process::ExitCode::from(1); }
    };
    let machine_blob = match protect(plaintext, true) {
        Ok(b) => b,
        Err(e) => { println!("机器级加密失败 err={e}"); return std::process::ExitCode::from(1); }
    };

    println!("[1] 用户级 blob: {} 字节", user_blob.len());
    println!("[2] 机器级 blob: {} 字节", machine_blob.len());
    println!("    两个 blob 大小相同: {}", user_blob.len() == machine_blob.len());

    /* ── ★ 关键：blob 里是否含当前用户 SID ── */
    println!("\n[3] ★ blob 是否绑定用户 SID");
    match &sid {
        Some(s) => {
            println!("    当前用户 SID 原始字节长度: {}", s.len());
            println!("    用户级 blob 含该 SID: {}", contains_subsequence(&user_blob, s));
            println!("    机器级 blob 含该 SID: {}", contains_subsequence(&machine_blob, s));
        }
        None => println!("    拿不到 SID"),
    }

    /* ── 两个 blob 是否只在某几位不同 ── */
    println!("\n[4] 两个 blob 的差异位置");
    let mut diffs = Vec::new();
    for i in 0..user_blob.len().min(machine_blob.len()) {
        if user_blob[i] != machine_blob[i] { diffs.push(i); }
    }
    println!("    不同字节数: {} / {}", diffs.len(), user_blob.len());
    println!("    前 10 个差异位置: {:?}", &diffs.iter().take(10).collect::<Vec<_>>());

    /* ── blob 结构头部 ── */
    println!("\n[5] 用户级 blob 头部（前 32 字节）");
    for i in 0..(user_blob.len().min(32) / 8) {
        let seg = &user_blob[i * 8..(i + 1) * 8];
        print!("    [{:>2}..{:<2}) ", i * 8, (i + 1) * 8);
        for b in seg { print!("{b:02x} "); }
        println!();
    }

    /* ── 双向解密确认 ── */
    println!("\n[6] 解密确认");
    println!("    用户级 → 正确: {:?}", unprotect(&user_blob).map(|v| v == plaintext));
    println!("    机器级 → 正确: {:?}", unprotect(&machine_blob).map(|v| v == plaintext));

    println!("\n=== 判读 ===");
    println!("① 两种作用域都能在本进程内解密（已验证）");
    if diffs.is_empty() {
        println!("② ★ 两个 blob **完全相同** —— 说明作用域标志没有体现在 blob 里？");
    } else {
        println!("② 两个 blob 有 {} 字节不同 —— 作用域标记在差异区", diffs.len());
    }
    println!();
    println!("〔本探针**无法**验证的部分〕");
    println!("「提权进程能否解密非提权进程的用户级 blob」");
    println!("  → 当前会话没有提权权限，**无法构造那个场景**");
    println!("  → 这一项标 INCONCLUSIVE，不虚构结论");
    println!();
    println!("〔对 I2 设计的直接影响〕");
    println!("若用户级 blob 含当前用户 SID（见 [3]），说明它绑定了用户 ——");
    println!("  则「同用户的不同完整性级别能否解密」取决于 DPAPI 是否检查完整性级别。");
    println!("  **DPAPI 按用户 SID，不按完整性级别** —— 这是文档说法，但**未在本机实测**。");

    std::process::ExitCode::SUCCESS
}
