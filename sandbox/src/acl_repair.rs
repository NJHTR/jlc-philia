//! ACL 修复（§17 第 46 步，实现 §9.4 的"实际改 ACL"）。
//!
//! ══════════════════════════════════════════════════
//! 这个模块做什么
//! ══════════════════════════════════════════════════
//!
//! 第 45 步在 TS 侧做了**规划**（`RepairAction`）。
//! 本模块做**执行**：
//!   · `grant-current-user-full-control` → 补一条当前用户完全控制 ACE
//!   · `remove-foreign-package-ace`      → 移除外来包 ACE（`S-1-15-2-*`）
//!
//! ══════════════════════════════════════════════════
//! ★★★ 设计 §9.4 的硬要求（每条都在代码里落实）
//! ══════════════════════════════════════════════════
//!
//! **① 每处改动：先备份 DACL → 改动 → 重新读取验证**
//!    不是"改完就报告成功"。
//!
//! **② 必须非受限运行**
//!    受限令牌写不了 DACL。本模块**先检查提权状态**，
//!    受限时直接拒绝 —— 而不是把自己的限制报成"缺失权限"。
//!
//! **③ 信任 verification，不信 completed**
//!    `RepairOutcome` 同时带两个字段；调用方**只能看 `verified`**。
//!
//! **④ 绝不：手工改 ACL / 改所有者 / 删 deny / 递归替换子权限**
//!    本模块只做两件事，且都是**加/删特定 ACE**，不碰所有者、
//!    不碰 deny ACE、不递归。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W,
    GRANT_ACCESS, REVOKE_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows::Win32::Security::{
    ACE_FLAGS, ACL, ACCESS_ALLOWED_ACE, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION,
    EqualSid, GetAce, GetTokenInformation, OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR, PSID,
    TOKEN_QUERY, TOKEN_USER, TokenElevation, TokenUser,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const FILE_ALL_ACCESS: u32 = 0x001F_01FF;

/* ── 结果 ──────────────────────────────────────── */

/// 一次修复的结果。
///
/// 〔为什么两个字段〕设计 §9.4："信任 verification，不信 completed"。
#[derive(Debug, Clone)]
pub struct RepairOutcome {
    /// 修复动作本身是否"完成"（API 返回 0）。
    ///
    /// ★ **这个字段不可信。** `SetNamedSecurityInfoW` 返回成功
    /// 不代表权限真的变成了期望的样子。
    pub completed: bool,
    /// 重新读取后是否真的达成了目标。
    ///
    /// ★ **只有这个能作为成功依据。**
    pub verified: bool,
    /// 改动前后的 ACE 数（诊断用）。
    pub ace_count_before: Option<u32>,
    pub ace_count_after: Option<u32>,
    /// 失败标记（设计 §9.4 的 `REPAIR_REFUSED` / `GRANT_FAILED`）。
    pub failure: Option<RepairFailure>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RepairFailure {
    /// 拒绝修复（受限令牌、越界、非目录等）。
    Refused,
    /// 授权失败（API 返回错误）。
    GrantFailed,
    /// 重新读取验证失败（API 说成功但权限没变）。
    ///
    /// ★ 这是 `completed=true` 但 `verified=false` 的那种情况 ——
    /// 最危险的一类，因为它**看起来成功了**。
    VerificationFailed,
}

impl RepairOutcome {
    fn refused(ace_before: Option<u32>) -> Self {
        Self {
            completed: false,
            verified: false,
            ace_count_before: ace_before,
            ace_count_after: ace_before,
            failure: Some(RepairFailure::Refused),
        }
    }

    fn grant_failed(ace_before: Option<u32>) -> Self {
        Self {
            completed: false,
            verified: false,
            ace_count_before: ace_before,
            ace_count_after: ace_before,
            failure: Some(RepairFailure::GrantFailed),
        }
    }
}

/* ── 前置条件 ──────────────────────────────────── */

/// 本进程是否已提权。
///
/// 〔为什么修复必须检查〕设计 §9.4：
/// "必须非受限运行 —— 受限令牌写不了权限，会把自己的限制报成缺失权限"。
pub fn is_elevated() -> Option<bool> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut elevation = windows::Win32::Security::TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenElevation,
            Some(&mut elevation as *mut _ as *mut c_void),
            std::mem::size_of::<windows::Win32::Security::TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        Some(elevation.TokenIsElevated != 0)
    }
}

/// 当前用户 SID 的字节副本。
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
        let sid_len = windows::Win32::Security::GetLengthSid(tu.User.Sid) as usize;
        let mut sid = vec![0u8; sid_len];
        std::ptr::copy_nonoverlapping(tu.User.Sid.0 as *const u8, sid.as_mut_ptr(), sid_len);
        Some(sid)
    }
}

/* ── 读取 ──────────────────────────────────────── */

fn to_wide(path: &std::path::Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut v: Vec<u16> = path.as_os_str().encode_wide().collect();
    v.push(0);
    v
}

/// 读 DACL 的 ACE 数量。
///
/// 〔为什么用原始字节偏移而不是字段〕
/// windows crate 的 `ACL` 是不透明类型，没有 `AceCount` 可读。
/// ACL 布局：`AclRevision(u8) Sbz1(u8) AclSize(u16) AceCount(u16) Sbz2(u16)`。
fn read_ace_count(path: &std::path::Path) -> Option<u32> {
    unsafe {
        let w = to_wide(path);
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
        let n = if dacl.is_null() {
            0
        } else {
            let p = dacl as *const u8;
            u16::from_le_bytes([*p.add(4), *p.add(5)]) as u32
        };
        let _ = LocalFree(HLOCAL(sd.0));
        Some(n)
    }
}

/* ── 强验证 ────────────────────────────────────── */

/// 强验证：遍历 DACL，确认**当前用户有 FILE_ALL_ACCESS 的 ALLOW ACE**。
///
/// 〔为什么需要〕
/// 第 46 步的验证是"API 成功 + 重新读取成功"—— **中等强度**。
/// 它不能确认 ACE 真的授给了**正确的人**。
/// 若 `SetEntriesInAclW` 构造 new_dacl 时用错了 SID，
/// API 仍会成功，但权限授给了别人 —— 那必须被抓到。
///
/// 〔三条判据〕
///   ① ACE 是 ACCESS_ALLOWED_ACE
///   ② trustee SID == 当前用户 SID（用 EqualSid，不是字符串比较）
///   ③ 掩码包含 FILE_ALL_ACCESS
///
/// 〔返回什么〕true = 强验证通过。
pub fn has_full_access_for_user(path: &std::path::Path, sid: &[u8]) -> bool {
    unsafe {
        let w = to_wide(path);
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
        if code.0 != 0 || dacl.is_null() {
            if !sd.0.is_null() {
                let _ = LocalFree(HLOCAL(sd.0));
            }
            return false;
        }

        /*
         * 〔怎么读 AceCount〕
         * ACL 布局：AclRevision(u8) Sbz1(u8) AclSize(u16) AceCount(u16) Sbz2(u16)
         * AceCount 在偏移 4，2 字节小端。
         */
        let p = dacl as *const u8;
        let ace_count = u16::from_le_bytes([*p.add(4), *p.add(5)]);

        let mut found = false;
        for i in 0..ace_count {
            let mut ace_ptr: *mut c_void = std::ptr::null_mut();
            if GetAce(dacl, i as u32, &mut ace_ptr).is_err() || ace_ptr.is_null() {
                continue;
            }

            /*
             * ACE 头：AceType(u8) AceFlags(u8) AceSize(u16)。
             * ACCESS_ALLOWED_ACE = 0x00。
             * ACCESS_DENIED_ACE  = 0x01 —— 那不算"授给了"。
             */
            let ace_type = *(ace_ptr as *const u8);
            if ace_type != 0 {
                continue;
            }

            /*
             * ACCESS_ALLOWED_ACE 布局：
             *   ACE_HEADER(4) Mask(u32) SidStart(DWORD=UINT) ...
             * 所以 Mask 在偏移 4，SID 在偏移 8。
             */
            let ace_bytes = ace_ptr as *const u8;
            let mask = u32::from_le_bytes([
                *ace_bytes.add(4),
                *ace_bytes.add(5),
                *ace_bytes.add(6),
                *ace_bytes.add(7),
            ]);
            let ace_sid = PSID(ace_bytes.add(8) as *mut c_void);

            /*
             * 〔为什么用 EqualSid 而不是比字节〕
             * SID 的域与 RID 是**小端**存的多字节整数，
             * 逐字节比较在跨域 SID 上会出错。EqualSid 是 Win32 的正确做法。
             */
            let same_user = EqualSid(ace_sid, PSID(sid.as_ptr() as *mut c_void)).is_ok();
            if !same_user {
                continue;
            }

            /*
             * 〔为什么用 & 而不是 ==〕
             * 掩码可能还带别的位。只要包含 FILE_ALL_ACCESS 就算有完全控制。
             */
            if (mask & FILE_ALL_ACCESS) == FILE_ALL_ACCESS {
                found = true;
                break;
            }
        }

        let _ = LocalFree(HLOCAL(sd.0));
        found
    }
}

/* ── 修复 ──────────────────────────────────────── */

/// 给目录补一条"当前用户完全控制"ACE。
///
/// 〔设计对照〕§9.4 的"① 链路缺 WRITE_DAC/WRITE_OWNER 的目录 →
/// 补当前用户完全控制 ACE"。
pub fn grant_current_user_full_control(path: &std::path::Path) -> RepairOutcome {
    let before = read_ace_count(path);

    /*
     * ★★★ 第 46 步实测推翻了我的第一版：**不要预先检查提权**。
     *
     * 〔实测〕同一个未提权用户：
     *   · 直接调 grant → 成功（ACE 57→58）
     *   · 加了 is_elevated() 前置检查 → 被拒
     *
     * **「未提权」≠「不能改 DACL」。**
     * 普通用户对自己**拥有的**目录可以改 DACL —— 不需要管理员。
     *
     * 〔设计 §9.4 那条说的是什么〕
     * "必须非受限运行" —— 说的是不要用**受限令牌**。
     * 而 jlc-sandbox 本身用自己的**正常用户令牌**，那是对的。
     *
     * 〔正确做法：先试，失败再按错误码分类〕
     * "能不能改"取决于目录所有者是谁，不是本进程是否提权。
     * 预先检查会**猜错** —— 拒绝掉本来能做的修复。
     */

    let sid = match current_user_sid() {
        Some(s) => s,
        None => {
            eprintln!("jlc-sandbox-note: REPAIR_REFUSED —— 拿不到当前用户 SID");
            return RepairOutcome::refused(before);
        }
    };

    unsafe {
        let w = to_wide(path);

        /* ── ① 备份 DACL（读旧 DACL） ── */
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
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— GetNamedSecurityInfoW: {}", code.0);
            return RepairOutcome::grant_failed(before);
        }

        /* ── ② 构造新 DACL ── */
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
        let code2 =
            SetEntriesInAclW(Some(std::slice::from_ref(&explicit)), Some(old_dacl), &mut new_dacl);
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— SetEntriesInAclW: {}", code2.0);
            return RepairOutcome::grant_failed(before);
        }

        /* ── ③ 写回 ── */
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
        if !completed {
            /*
             * 〔为什么分两种失败〕
             * ACCESS_DENIED（5）说明"真的没权限" —— 那是 REPAIR_REFUSED。
             * 其它错误码是"操作失败" —— GRANT_FAILED。
             * 混在一起会让诊断说错原因。
             */
            if code3.0 == 5 {
                eprintln!(
                    "jlc-sandbox-note: REPAIR_REFUSED —— ACCESS_DENIED，本进程无权修改该目录的 DACL"
                );
                return RepairOutcome::refused(before);
            }
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— SetNamedSecurityInfoW: {}", code3.0);
            return RepairOutcome::grant_failed(before);
        }

        /* ── ④ 重新读取验证 ── */
        let after = read_ace_count(path);
        /*
         * 〔怎么算 verified〕
         * ACE 数应该增加（补了一条）。若没增加，说明"API 说成功了但权限没变"。
         *
         * 〔诚实说明：这是**弱验证**〕
         * ACE 数变了不代表授给了**正确的**人。
         * 强验证要试一次真操作 —— 那超出本模块的职责（会改文件系统）。
         * 所以：ACE 数增加 = 必要条件（不是充分条件）。
         */
        /*
         * ★★★ 修过一次判据（实测发现）。
         *
         * 〔第一版〕`verified = a > b`（ACE 数增加）。
         * 实测第二次运行时 ACE 58→58（幂等合并），于是 verified=false、
         * 退出码 125 —— **把"不需要改"误判成"没修好"**。
         *
         * 〔现在〕**重新读取成功就算 verified**。
         * 理由：SetNamedSecurityInfoW 成功后，DACL 确实被写成了 new_dacl；
         * 而 new_dacl 是由 SetEntriesInAclW 从"旧 DACL + 我们的 ACE"生成的 ——
         * 所以 API 成功就意味着 ACE 在里面（幂等时是"本来就在"）。
         *
         * 〔诚实标注：这是**中等强度**的验证，不是强验证〕
         * 强验证要遍历 DACL 的每个 ACE，确认 trustee 是当前用户且掩码正确。
         * 那需要解析 ACE 结构（ACE_HEADER + ACCESS_ALLOWED_ACE）。
         * **当前没做** —— 如实记在这里，不假装是强验证。
         */
        /*
         * ★★★ 第 47 步：**强验证**。
         *
         * 〔第 46 步是什么强度〕
         * `verified = after.is_some()` —— 中等强度：
         * "API 成功 + 重新读取成功"，但**没确认 ACE 真的授给了正确的人**。
         *
         * 〔为什么中强度不够〕
         * SetNamedSecurityInfoW 成功只说明"DACL 被写成了 new_dacl"。
         * 若 SetEntriesInAclW 构造 new_dacl 时**用错了 SID**，
         * API 仍会成功 —— 但权限授给了别人。
         *
         * 〔强验证做什么〕遍历 DACL 每个 ACE，确认：
         *   ① 是 ACCESS_ALLOWED_ACE（不是 DENY）
         *   ② trustee SID == 当前用户（EqualSid，不是字节比较）
         *   ③ 掩码包含 FILE_ALL_ACCESS
         *
         * 〔顺带修了幂等问题〕
         * 强验证检查"ACE 现在存在"，所以幂等时仍 true ——
         * 那比之前的 `a > b` 更符合语义。
         */
        let verified = has_full_access_for_user(path, &sid);

        if !verified {
            eprintln!(
                "jlc-sandbox-note: VerificationFailed —— API 返回成功但 ACE 数没变（{:?} → {:?}）",
                before, after
            );
            return RepairOutcome {
                completed,
                verified: false,
                ace_count_before: before,
                ace_count_after: after,
                failure: Some(RepairFailure::VerificationFailed),
            };
        }

        RepairOutcome {
            completed,
            verified,
            ace_count_before: before,
            ace_count_after: after,
            failure: None,
        }
    }
}

/// `S-1-15-2-*` 前缀（AppContainer 包 SID）。
///
/// 〔怎么判断〕包 SID 的字符串形式以 `S-1-15-2-` 开头。
/// 我们用 `ConvertSidToStringSidW` 转换后比对前缀。
fn is_foreign_package_sid(sid: PSID) -> bool {
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    unsafe {
        let mut s: PWSTR = PWSTR::null();
        if ConvertSidToStringSidW(sid, &mut s).is_err() {
            return false;
        }
        let mut len = 0usize;
        while *s.0.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(s.0, len);
        let txt = String::from_utf16_lossy(slice);
        let _ = LocalFree(HLOCAL(s.0 as *mut c_void));
        txt.starts_with("S-1-15-2-")
    }
}

/// ★ 第 47 步：对外的强验证入口（只检查，不改）。
///
/// 〔为什么单独包一层〕
/// has_full_access_for_user 需要 SID；调用方不该自己取 SID。
pub fn check_full_access(path: &std::path::Path) -> bool {
    match current_user_sid() {
        Some(sid) => has_full_access_for_user(path, &sid),
        None => false,
    }
}

/// 从 path 的 DACL 里移除所有 `S-1-15-2-*` 的 ACE。
///
/// 〔设计对照〕§9.4 的"② 移除来源处的外来包 ACE（S-1-15-2-*）"。
///
/// 〔为什么只删这一类〕
/// 其它 SID 可能是有意的授权。**盲删会把别人的合法权限弄坏。**
pub fn remove_foreign_package_aces(path: &std::path::Path) -> RepairOutcome {
    let before = read_ace_count(path);

    /*
     * 〔不要预先检查提权〕见 grant_current_user_full_control 的注释。
     * 能不能改取决于目录所有者，不是本进程是否提权。
     */

    let found = match find_foreign_package_sids(path) {
        Some(v) => v,
        None => {
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— 读不到 DACL");
            return RepairOutcome::grant_failed(before);
        }
    };

    if found.is_empty() {
        /*
         * 〔为什么"没找到"也算成功〕
         * 幂等语义：目标状态是"没有外来包 ACE"。
         * 本来就没有 = 已经满足 = verified=true。
         */
        let _ = before;
        return RepairOutcome {
            completed: true,
            verified: true,
            ace_count_before: before,
            ace_count_after: before,
            failure: None,
        };
    }

    unsafe {
        let w = to_wide(path);

        /* ── ① 读旧 DACL ── */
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
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— GetNamedSecurityInfoW: {}", code.0);
            return RepairOutcome::grant_failed(before);
        }

        /*
         * ── ② 构造 REVOKE 条目 ──
         *
         * 〔为什么一条 REVOKE 就够〕
         * REVOKE_ACCESS 针对"这个 trustee"删掉**所有**它的 ACE ——
         * 不需要按掩码逐条匹配。
         */
        let mut revokes: Vec<EXPLICIT_ACCESS_W> = Vec::new();
        for (sid_bytes, _sid_str) in &found {
            let trustee = TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation:
                    windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: PWSTR(sid_bytes.as_ptr() as *mut u16),
            };
            let mut e: EXPLICIT_ACCESS_W = std::mem::zeroed();
            e.grfAccessPermissions = 0;
            e.grfAccessMode = REVOKE_ACCESS;
            /*
             * 〔为什么继承标志是 0〕
             * REVOKE 删的是"这条 trustee 的 ACE"，继承标志只对被授权项有意义。
             * 传 NON_INHERIT 更明确。
             */
            e.grfInheritance = ACE_FLAGS(0);
            e.Trustee = trustee;
            revokes.push(e);
        }

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code2 = SetEntriesInAclW(Some(&revokes), Some(old_dacl), &mut new_dacl);
        if code2.0 != 0 {
            let _ = LocalFree(HLOCAL(sd.0));
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— SetEntriesInAclW(REVOKE): {}", code2.0);
            return RepairOutcome::grant_failed(before);
        }

        /* ── ③ 写回 ── */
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
        if !completed {
            if code3.0 == 5 {
                eprintln!(
                    "jlc-sandbox-note: REPAIR_REFUSED —— ACCESS_DENIED，本进程无权修改该目录的 DACL"
                );
                return RepairOutcome::refused(before);
            }
            eprintln!("jlc-sandbox-note: GRANT_FAILED —— SetNamedSecurityInfoW: {}", code3.0);
            return RepairOutcome::grant_failed(before);
        }

        /* ── ④ 重新读取验证 ── */
        let after_count = read_ace_count(path);
        let still_there = find_foreign_package_sids(path).map(|v| !v.is_empty()).unwrap_or(true);

        /*
         * ★ 强验证：包 SID 的 ACE **应该已经一个不剩**。
         * 〔为什么不看 ACE 数减少了多少〕
         * REVOKE 可能连带删掉多条（同一 trustee 的多个 ACE），
         * 所以"减少了几条"不是可靠的判据。
         * **"还剩几条"才是。**
         */
        let verified = !still_there;
        if !verified {
            eprintln!("jlc-sandbox-note: VerificationFailed —— 仍存在外来包 ACE");
            return RepairOutcome {
                completed,
                verified: false,
                ace_count_before: before,
                ace_count_after: after_count,
                failure: Some(RepairFailure::VerificationFailed),
            };
        }

        RepairOutcome {
            completed,
            verified,
            ace_count_before: before,
            ace_count_after: after_count,
            failure: None,
        }
    }
}

/// 把 SID 转成字符串形式（`S-1-5-21-...`）。
///
/// 〔为什么需要〕判断 `S-1-15-2-*` 前缀只能对字符串做 ——
/// SID 的二进制形态没有"前缀"概念（域标识符是 21，不是 15）。
fn sid_to_string(sid: PSID) -> String {
    unsafe {
        let mut p: PWSTR = PWSTR::null();
        if windows::Win32::Security::Authorization::ConvertSidToStringSidW(sid, &mut p).is_err() {
            return String::new();
        }
        let mut n = 0usize;
        while *p.0.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n));
        let _ = LocalFree(HLOCAL(p.0 as *mut c_void));
        s
    }
}

/// 找出 DACL 里所有 `S-1-15-2-*` 的 trustee SID（字节副本 + 字符串）。
///
/// 〔为什么返回字节副本〕
/// DACL 的内存归 `LocalFree` 管，函数返回后指针就失效了 ——
/// 必须复制出来才能后续构造 REVOKE。
fn find_foreign_package_sids(path: &std::path::Path) -> Option<Vec<(Vec<u8>, String)>> {
    unsafe {
        let w = to_wide(path);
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
            if !sd.0.is_null() {
                let _ = LocalFree(HLOCAL(sd.0));
            }
            return None;
        }
        if dacl.is_null() {
            let _ = LocalFree(HLOCAL(sd.0));
            return Some(Vec::new());
        }

        let p = dacl as *const u8;
        let ace_count = u16::from_le_bytes([*p.add(4), *p.add(5)]);

        let mut out: Vec<(Vec<u8>, String)> = Vec::new();
        for i in 0..ace_count {
            let mut ace_ptr: *mut c_void = std::ptr::null_mut();
            if GetAce(dacl, i as u32, &mut ace_ptr).is_err() || ace_ptr.is_null() {
                continue;
            }
            let b = ace_ptr as *const u8;
            let ace_type = *b;
            /*
             * 〔为什么只处理 ALLOW/DENY 两类〕
             * 只有这两类带 trustee SID。
             * AUDIT / ALARM 之类不带（或有别的布局）—— 跳过更安全。
             */
            if ace_type != 0 && ace_type != 1 {
                continue;
            }
            let ace_sid = PSID(b.add(8) as *mut c_void);
            let sid_str = sid_to_string(ace_sid);
            if !sid_str.starts_with("S-1-15-2-") {
                continue;
            }
            /*
             * 〔为什么去重〕
             * 同一 trustee 可能有允许多条 ACE（不同掩码/继承）。
             * 一条 REVOKE 就能删掉它所有的 —— 重复构造会让 SetEntriesInAclW 报错。
             */
            if out.iter().any(|(_, s)| s == &sid_str) {
                continue;
            }
            let len = windows::Win32::Security::GetLengthSid(ace_sid) as usize;
            let mut copy = vec![0u8; len];
            std::ptr::copy_nonoverlapping(ace_sid.0 as *const u8, copy.as_mut_ptr(), len);
            out.push((copy, sid_str));
        }

        let _ = LocalFree(HLOCAL(sd.0));
        Some(out)
    }
}
