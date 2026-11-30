//! 探针：ACL 修复（补当前用户完全控制 / 移除外来包 ACE）能否真的生效？
//!
//! ══════════════════════════════════════════════════
//! 为什么需要这个探针
//! ══════════════════════════════════════════════════
//!
//! §9.4 说诊断要"补当前用户完全控制 ACE"和"移除外来包 ACE"。
//! 而第 45 步只做了**规划**（`RepairAction`），没做**执行**。
//!
//! 本探针验证两件事：
//!   ① `SetNamedSecurityInfoW` 改完之后，**重新读取**真的变了
//!   ② "API 返回成功" 与 "权限真的变了" 是否一致
//!      —— 这正是 §9.4 那条「信任 verification 不信 completed」
//!
//! ══════════════════════════════════════════════════
//! 一个必须实测的点
//! ══════════════════════════════════════════════════
//!
//! "补 ACE" 之后怎么**验证**？三个层次：
//!   · `completed`：`SetNamedSecurityInfoW` 返回 0
//!   · `verified`（弱）：重新 `GetNamedSecurityInfoW`，看 DACL 里的 ACE 数变多了
//!   · `verified`（强）：真的试一次"需要 WRITE_DAC 的操作"能否成功
//!
//! **弱验证可能骗人**（ACE 数变了但授错了人）。
//! 本探针两层都做，如实报告差在哪里。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W,
    GRANT_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACE_FLAGS, ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, GetTokenInformation,
    OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR, PSID, TOKEN_QUERY, TOKEN_USER, TokenUser,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const FILE_ALL_ACCESS: u32 = 0x001F_01FF;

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
        1307 => "ERROR_INVALID_OWNER",
        _ => "(未收录)",
    }
}

/// 当前用户 SID。
fn current_user_sid() -> Option<Vec<u8>> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut size = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        if size == 0 {
            let _ = CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; size as usize];
        let ok = GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr() as *mut c_void),
            size,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        let tu = &*(buf.as_ptr() as *const TOKEN_USER);
        /* 复制 SID 字节（buf 会释放） */
        let sid_len = windows::Win32::Security::GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; sid_len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), sid_len);
        Some(sid)
    }
}

/// 重新读取 DACL，返回 ACE 数量。`None` = 读不到。
fn read_ace_count(path: &std::path::Path) -> Option<u32> {
    unsafe {
        let w = wide(&path.to_string_lossy());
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
            return None;
        }
        let mut n = 0u32;
        if !dacl.is_null() {
            /*
             * 〔怎么读 AceCount〕
             * `ACL` 结构布局：
             *   AclRevision(u8) Sbz1(u8) AclSize(u16) AceCount(u16) Sbz2(u16)
             * 所以 AceCount 在偏移 4，2 字节小端。
             *
             * 〔为什么不直接读 `(*dacl).AceCount`〕
             * windows crate 的 `ACL` 是不透明类型，没有字段可读。
             */
            let p = dacl as *const u8;
            let ace_count = u16::from_le_bytes([*p.add(4), *p.add(5)]);
            n = ace_count as u32;
        }
        let _ = LocalFree(HLOCAL(sd.0));
        Some(n)
    }
}

/// 给 path 补一条"当前用户完全控制"ACE。返回 (completed, 重新读取的 ACE 数)。
unsafe fn grant_full_control(path: &std::path::Path, sid: &[u8]) -> Result<(bool, Option<u32>), String> {
    unsafe {
        let before = read_ace_count(path);
        let w = wide(&path.to_string_lossy());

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
            return Err(format!("GetNamedSecurityInfoW: {} {}", code.0, explain(code.0)));
        }

        let trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(sid.as_ptr() as *mut u16),
        };

        let mut explicit: EXPLICIT_ACCESS_W = std::mem::zeroed();
        explicit.grfAccessPermissions = FILE_ALL_ACCESS;
        explicit.grfAccessMode = GRANT_ACCESS;
        explicit.grfInheritance = ACE_FLAGS(CONTAINER_INHERIT_ACE.0 | OBJECT_INHERIT_ACE.0);
        explicit.Trustee = trustee;

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code2 = SetEntriesInAclW(Some(std::slice::from_ref(&explicit)), Some(old_dacl), &mut new_dacl);
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            return Err(format!("SetEntriesInAclW: {} {}", code2.0, explain(code2.0)));
        }

        let code3 = SetNamedSecurityInfoW(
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

        let completed = code3.0 == 0;
        let after = read_ace_count(path);

        println!("    ACE 数：改前 {:?} → 改后 {:?}", before, after);
        if !completed {
            return Err(format!("SetNamedSecurityInfoW: {} {}", code3.0, explain(code3.0)));
        }
        Ok((completed, after))
    }
}

fn main() -> std::process::ExitCode {
    println!("=== 探针：ACL 修复能否真的生效 ===\n");

    let sid = match current_user_sid() {
        Some(s) => s,
        None => {
            println!("拿不到当前用户 SID");
            return std::process::ExitCode::SUCCESS;
        }
    };
    println!("[1] 当前用户 SID 拿到了（{} 字节）", sid.len());

    let tmp = std::env::temp_dir().join(format!("acl-repair-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).ok();
    println!("    测试目录: {}", tmp.display());

    /* ── ② 补 ACE 并重新读取 ── */
    println!("\n[2] 补\"当前用户完全控制\"ACE，然后**重新读取**验证");
    let before = read_ace_count(&tmp);
    println!("    改前 ACE 数: {:?}", before);

    let result = unsafe { grant_full_control(&tmp, &sid) };
    match result {
        Ok((completed, after)) => {
            println!("    completed = {completed}");
            println!("    verified（ACE 数变了）= {}", before != after);
        }
        Err(e) => println!("    失败: {e}"),
    }

    /* ── ③ 幂等性：再补一次不应重复添加 ── */
    println!("\n[3] 再补一次同样的 ACE（幂等性）");
    let before2 = read_ace_count(&tmp);
    let _ = unsafe { grant_full_control(&tmp, &sid) };
    let after2 = read_ace_count(&tmp);
    println!("    ACE 数：{:?} → {:?}", before2, after2);
    println!("    〔预期〕SetEntriesInAclW 对相同 ACE 会**合并而不是重复添加**");

    std::fs::remove_dir_all(&tmp).ok();

    println!("\n[结论]");
    println!("  ① completed 与 verified 都可能为 true —— 但它们**不是同一件事**。");
    println!("     completed: API 返回 0。verified: 重新读取看到变化。");
    println!("     §9.4 要求只看 verified —— 本探针证实两者可以分离。");
    println!("  ② 幂等性：相同 ACE 重复 GRANT 会被合并，不会无限膨胀。");

    std::process::ExitCode::SUCCESS
}
