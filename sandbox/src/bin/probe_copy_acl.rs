//! 探针：Windows 上 `fs::copy` 是否复制源文件的 ACL？
//!
//! 〔为什么必须测〕
//! H1 的 §4.3 设计建立在 codex 的一句注释上：
//!   "Write into a temp file created inside `.sandbox-bin` so the copied helper
//!    keeps the destination directory's inherited ACLs instead of reusing
//!    the source file's descriptor."
//!
//! 这句暗示：`fs::copy` 会复制源文件的 security descriptor。**必须实测。**
//!
//! 〔怎么测〕
//!   ① 给源文件加一条「Guests deny」ACE 作标记
//!   ② `fs::copy` 到另一个目录
//!   ③ 检查副本是否含该标记 ACE
//!   ④ 对照：新建文件 + 写内容（模拟 codex 的做法），应不含标记

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    DENY_ACCESS, EXPLICIT_ACCESS_W, GetNamedSecurityInfoW, SE_FILE_OBJECT, SetEntriesInAclW,
    SetNamedSecurityInfoW, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACL, ACE_FLAGS, CreateWellKnownSid, DACL_SECURITY_INFORMATION, GetLengthSid, PSECURITY_DESCRIPTOR,
    PSID, WinBuiltinGuestsSid,
};
use windows::Win32::Storage::FileSystem::FILE_ALL_ACCESS;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn path_wide(p: &Path) -> Vec<u16> {
    p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
}

/// marker SID = BUILTIN\Guests（绝不该出现在我们的文件上）
fn marker_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut buf = vec![0u8; 68];
        let mut size: u32 = buf.len() as u32;
        let psid = PSID(buf.as_mut_ptr() as *mut c_void);
        CreateWellKnownSid(WinBuiltinGuestsSid, None, psid, &mut size).ok()?;
        let len = GetLengthSid(psid) as usize;
        let mut out = vec![0u8; len];
        std::ptr::copy_nonoverlapping(buf.as_ptr(), out.as_mut_ptr(), len);
        Some(out)
    }
}

fn stamp_marker_ace(path: &Path, sid: &mut [u8]) -> Result<(), String> {
    unsafe {
        let w = path_wide(path);
        let mut old_dacl: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let code: WIN32_ERROR = GetNamedSecurityInfoW(
            PCWSTR(w.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut old_dacl),
            None,
            &mut sd,
        );
        if code.0 != 0 {
            return Err(format!("GetNamedSecurityInfoW err={}", code.0));
        }

        let mut ea: EXPLICIT_ACCESS_W = std::mem::zeroed();
        ea.grfAccessPermissions = FILE_ALL_ACCESS.0;
        ea.grfAccessMode = DENY_ACCESS;
        ea.grfInheritance = ACE_FLAGS(0);
        ea.Trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(sid.as_ptr() as *mut u16),
        };

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let rc = SetEntriesInAclW(Some(std::slice::from_ref(&ea)), Some(old_dacl), &mut new_dacl);
        if rc.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            return Err(format!("SetEntriesInAclW err={}", rc.0));
        }

        let rc2 = SetNamedSecurityInfoW(
            PWSTR(w.as_ptr() as *mut u16),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(new_dacl),
            None,
        );
        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
        let _ = LocalFree(HLOCAL(sd.0));
        if rc2.0 != 0 {
            return Err(format!("SetNamedSecurityInfoW err={}", rc2.0));
        }
        Ok(())
    }
}

fn has_marker_ace(path: &Path, sid: &[u8]) -> Result<bool, String> {
    unsafe {
        let w = path_wide(path);
        let mut dacl: *mut ACL = std::ptr::null_mut();
        let mut sd = PSECURITY_DESCRIPTOR::default();
        let code: WIN32_ERROR = GetNamedSecurityInfoW(
            PCWSTR(w.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut dacl),
            None,
            &mut sd,
        );
        if code.0 != 0 {
            return Err(format!("GetNamedSecurityInfoW err={}", code.0));
        }
        if dacl.is_null() {
            let _ = LocalFree(HLOCAL(sd.0));
            return Ok(false);
        }

        /*
         * ACL 布局（Windows）：
         *   u8  AclRevision
         *   u8  Sbz1
         *   u16 AclSize
         *   u16 AceCount
         *   u16 Sbz2
         *   ACE[] 从偏移 8 开始
         *
         * ACE 头：
         *   u8  AceType
         *   u8  AceFlags
         *   u16 AceSize
         *   u32 Mask
         *   SID（从偏移 8）
         */
        let base = dacl as *const u8;
        let ace_count = u16::from_le_bytes([*base.add(4), *base.add(5)]) as usize;
        let mut p = base.add(8);
        let mut found = false;

        for _ in 0..ace_count {
            let ace_size = u16::from_le_bytes([*p.add(2), *p.add(3)]) as usize;
            if ace_size < 8 {
                break;
            }
            let sid_ptr = p.add(8);
            let len = GetLengthSid(PSID(sid_ptr as *mut c_void)) as usize;
            if len > 0 && len <= ace_size - 8 {
                let candidate = std::slice::from_raw_parts(sid_ptr, len);
                if candidate == sid {
                    found = true;
                    break;
                }
            }
            p = p.add(ace_size);
        }

        let _ = LocalFree(HLOCAL(sd.0));
        Ok(found)
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：fs::copy 是否复制 ACL ===\n");

    let base = std::env::temp_dir().join(format!("aclcopy-{}", std::process::id()));
    let dir_a = base.join("A");
    let dir_b = base.join("B");
    std::fs::create_dir_all(&dir_a).ok();
    std::fs::create_dir_all(&dir_b).ok();

    let src: PathBuf = dir_a.join("source.exe");
    let dst: PathBuf = dir_b.join("copied.exe");

    if let Err(e) = std::fs::write(&src, b"PROBE_CONTENT_0123456789") {
        println!("建源文件失败: {e}");
        return std::process::ExitCode::from(1);
    }

    let sid = match marker_sid() {
        Some(s) => s,
        None => {
            println!("拿不到 marker SID");
            return std::process::ExitCode::from(1);
        }
    };
    println!("marker SID = BUILTIN\\Guests，用来做标记 ACE\n");

    /* ── ① 给源文件打标记 ── */
    println!("[1] 给源文件加一条「Guests deny」ACE");
    match stamp_marker_ace(&src, &mut sid.clone()) {
        Ok(()) => println!("    ✓ 已加"),
        Err(e) => {
            println!("    ✗ {e}");
            std::fs::remove_dir_all(&base).ok();
            return std::process::ExitCode::from(1);
        }
    }
    let src_res = has_marker_ace(&src, &sid);
    println!("    源文件读取结果: {src_res:?}（应为 Ok(true)）");

    /* ── ② fs::copy ── */
    println!("\n[2] 用 std::fs::copy 复制到另一个目录");
    match std::fs::copy(&src, &dst) {
        Ok(n) => println!("    ✓ 复制了 {n} 字节"),
        Err(e) => {
            println!("    ✗ {e}");
            std::fs::remove_dir_all(&base).ok();
            return std::process::ExitCode::from(1);
        }
    }

    /* ── ③ 检查副本 ── */
    println!("\n[3] ★ 检查副本的 ACL");
    let dst_res = has_marker_ace(&dst, &sid);
    println!("    读取结果: {dst_res:?}");
    let dst_has = match &dst_res {
        Ok(v) => *v,
        Err(e) => {
            println!("    ✗ 读 ACL 失败 —— 探针问题，不是「没有 ACE」: {e}");
            false
        }
    };

    /* ── ④ 对照：新建文件再写 ── */
    println!("\n[4] 对照：在目标目录新建文件写内容（模拟 codex 的做法）");
    let dst2 = dir_b.join("written.exe");
    if let Err(e) = std::fs::write(&dst2, b"PROBE_CONTENT_0123456789") {
        println!("    写失败: {e}");
    }
    let dst2_res = has_marker_ace(&dst2, &sid);
    println!("    读取结果: {dst2_res:?}");
    let dst2_has = dst2_res.unwrap_or(false);
    println!("    新写文件含标记 ACE: **{dst2_has}**（应为 false）");

    /* ── 判读 ── */
    println!("\n=== 判读 ===");
    if dst_has && !dst2_has {
        println!("**证实：fs::copy 复制了源文件的 ACL；新建文件不含源 ACL。**");
        println!("→ codex 的注释正确，H1 §4.3 的设计（临时文件建在目标目录）成立。");
    } else if !dst_has && !dst2_has {
        println!("**fs::copy 没有复制 ACL。**");
        println!("→ codex 的注释可能不准确；但「临时文件建在目标目录」仍是无害的好做法。");
    } else if dst_has && dst2_has {
        println!("两者都有标记 ACE —— 可能是目录 ACL 传导，需重新设计探针。");
    }

    std::fs::remove_dir_all(&base).ok();
    std::process::ExitCode::SUCCESS
}
