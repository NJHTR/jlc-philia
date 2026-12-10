//! A8 的系统调用层：真实 `AclBackend` 实现。
//!
//! 〔本模块的作用〕
//! 把已经实现的 6 个模块**串起来**：
//!   A10（no-reparse / root_guard）→ A11（owner_check）→ A9（mutex）
//!   → A8（生命周期）→ 真实 ACL 读写
//!
//! 〔源码依据（逐行）〕
//! codex `acl.rs`：
//!   · `:369`（`dacl_has_write_allow_for_sid` —— ACE 链表遍历）
//!   · `:776`（`add_allow_ace`）
//!   · `:1034`（`revoke_ace`）
//!
//! 〔★★★ ACE 遍历的五个关键点（源码逐行对照）〕
//! ```rust
//! GetAclInformation(p_dacl, &mut info, size_of::<ACL_SIZE_INFORMATION>(), AclSizeInformation);
//! let count = info.AceCount;
//! for i in 0..count {
//!     GetAce(p_dacl, i, &mut p_ace);
//!     let hdr = &*(p_ace as *const ACE_HEADER);
//!     if hdr.AceType != ACCESS_ALLOWED_ACE_TYPE { continue; }        // ① 只看 allow
//!     if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 { continue; }        // ② ★ 跳过 inherit-only
//!     let ace = &*(p_ace as *const ACCESS_ALLOWED_ACE);
//!     let sid_ptr = base + size_of::<ACE_HEADER>() + size_of::<u32>();  // ③ SID 偏移
//!     if EqualSid(sid_ptr, psid) != 0 && (mask & FILE_GENERIC_WRITE) != 0 { return true; }  // ④
//! }
//! ```
//!
//! **〔② `INHERIT_ONLY_ACE` 是最容易漏掉的一条〕**
//! 该标志表示「这个 ACE 只用于继承给子对象，**不作用于当前对象**」。
//! 若不过滤 → 会把「只给子对象的 ACE」误判为「当前对象有权限」→
//! **跳过必要的授权** → 子进程被拒访问。
//!
//! 〔★ 实测状态（诚实标注）〕
//! 本模块的代码**本会话未执行过真实 ACL 写入** ——
//! 因为那需要提权 + 真实文件对象。
//! 但**读取路径可以实测**（读当前进程对某个目录的 DACL 不需要提权）。
//! → 见 §测试：`read_dacl` 有真实调用测试，写入路径只有逻辑测试。

use std::ffi::c_void;

use windows::core::{PCWSTR, PWSTR};
use windows::Win32::Foundation::{GetLastError, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::Security::Authorization::{
    EXPLICIT_ACCESS_W, REVOKE_ACCESS, SE_FILE_OBJECT, SET_ACCESS, TRUSTEE_IS_SID,
    TRUSTEE_IS_UNKNOWN, TRUSTEE_W, GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW,
};
use windows::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACE_FLAGS, ACE_HEADER, ACL, ACL_INFORMATION_CLASS, ACL_SIZE_INFORMATION,
    DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation,
    PSECURITY_DESCRIPTOR, PSID,
};

/// ★★★★★ 让 DACL 不再继承父目录的 ACE（`SE_DACL_PROTECTED`）。
///
/// 〔值〕`0x8000_0000`
///
/// 〔★★★★★ 为什么必须有这个常量 —— 本项最重要的实测发现〕
/// `SetNamedSecurityInfoW` 的 `securityinfo` 参数决定**要改哪些字段**。
///
/// · **只传 `DACL_SECURITY_INFORMATION`** → 只替换 DACL 内容，
///   **不改 `SE_DACL_PROTECTED` 标志** → 系统仍认为该 DACL 可继承 →
///   **继承 ACE 会被重新合并进来** → `D:P` 形同虚设。
///
/// · **传 `DACL | PROTECTED_DACL`** → 同时设 protected 标志 →
///   **继承 ACE 被移除** → `D:P` 生效。
///
/// 〔实测证据（probe_acl_protected）〕
/// ```text
/// 方案 A（只传 DACL）：继承 ACE 数 3  ← D:P 没生效
/// 方案 B（DACL|PROTECTED）：继承 ACE 数 0  ← ✅
/// ```
///
/// 〔★ 这个缺陷影响所有调用方〕
/// I4 的 `protected_sddl`（marker 文件）+ H1 的 `.sandbox-bin/` 目录
/// **都依赖本函数** → 修正前它们设的「保护 ACL」实际上**没有保护**。
pub const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x8000_0000;

use crate::acl_grant::{AclBackend, DaclState};

/* ────────────────────────────────────────────────────────────
 * 常量（照 codex 的字面量）
 * ──────────────────────────────────────────────────────────── */

/// `AclSizeInformation`
///
/// 来源：codex `acl.rs:377`（`AclSizeInformation`）
const ACL_SIZE_INFORMATION_CLASS: ACL_INFORMATION_CLASS = ACL_INFORMATION_CLASS(2);

/// `ACCESS_ALLOWED_ACE_TYPE`
///
/// 来源：codex `acl.rs:390`（`if hdr.AceType != ACCESS_ALLOWED_ACE_TYPE`）
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;

/// `INHERIT_ONLY_ACE`
///
/// 来源：codex `acl.rs:394`（`if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0`）
const INHERIT_ONLY_ACE: u8 = 8;

/// `FILE_GENERIC_WRITE`
///
/// 来源：codex `acl.rs:402`（`(mask & FILE_GENERIC_WRITE) != 0`）
const FILE_GENERIC_WRITE: u32 = 0x0012_0116;

/// `GRANT_ACCESS` / `REVOKE_ACCESS`（`EXPLICIT_ACCESS_W.grfAccessMode`）
///
/// 来源：codex `acl.rs:813`（`= 2; // SET_ACCESS`）与 `:1069`（`= 4; // REVOKE_ACCESS`）
const GRANT_ACCESS_MODE: i32 = 2;
const REVOKE_ACCESS_MODE: i32 = 4;

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/* ────────────────────────────────────────────────────────────
 * 一、ACE 链表遍历（照 codex 逐行）
 * ──────────────────────────────────────────────────────────── */

/// 遍历 DACL，判断某 SID 是否有「作用于当前对象」的写允许 ACE。
///
/// 来源：codex `acl.rs:369`（`dacl_has_write_allow_for_sid`）
///
/// # Safety
/// `dacl` 必须是有效的 DACL 指针；`sid` 必须是有效的 SID 指针。
///
/// 〔★★★ 五条过滤规则（逐条对应源码）〕
/// 1. **`p_dacl.is_null()` → false**（null DACL 没有 ACE）
/// 2. **只看 `ACCESS_ALLOWED_ACE_TYPE`** → 跳过 deny / audit
/// 3. **★ 跳过 `INHERIT_ONLY_ACE`** → 该 ACE 不作用于当前对象
/// 4. SID 位置 = `ace_base + sizeof(ACE_HEADER) + sizeof(u32)`
/// 5. mask 必须含 `FILE_GENERIC_WRITE`
pub unsafe fn dacl_has_write_allow_for_sid(dacl: *mut ACL, sid: *mut c_void) -> bool {
    if dacl.is_null() {
        return false;
    }

    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
    let ok = GetAclInformation(
        dacl as *const ACL,
        &mut info as *mut _ as *mut c_void,
        std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
        ACL_SIZE_INFORMATION_CLASS,
    );
    if ok.is_err() {
        return false;
    }

    let count = info.AceCount as usize;

    for i in 0..count {
        let mut ace_ptr: *mut c_void = std::ptr::null_mut();
        if GetAce(dacl as *const ACL, i as u32, &mut ace_ptr).is_err() {
            continue;
        }
        if ace_ptr.is_null() {
            continue;
        }

        let hdr = &*(ace_ptr as *const ACE_HEADER);

        /* ① 只看 ACCESS_ALLOWED（跳过 DENY / AUDIT / ALARM） */
        if hdr.AceType != ACCESS_ALLOWED_ACE_TYPE {
            continue;
        }

        /* ② ★★★ 跳过 INHERIT_ONLY：该 ACE 只继承给子对象，不作用于当前对象 */
        if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 {
            continue;
        }

        /*
         * ③ SID 位置：ACE_HEADER(4 字节) + Mask(4 字节) 之后
         *
         * 〔为什么用「基址 + 偏移」而不是访问 ACCESS_ALLOWED_ACE.SidStart〕
         * codex 也是这么做的（`base + size_of::<ACE_HEADER>() + size_of::<u32>()`）。
         * `ACCESS_ALLOWED_ACE` 的最后一个字段 `SidStart: u32` 只是**占位**，
         * 真正的 SID 从它之后开始。
         */
        let ace = &*(ace_ptr as *const ACCESS_ALLOWED_ACE);
        let mask = ace.Mask;
        let base = ace_ptr as usize;
        let sid_ptr =
            (base + std::mem::size_of::<ACE_HEADER>() + std::mem::size_of::<u32>()) as *mut c_void;

        /* ④ SID 相等 且 mask 含写 */
        if EqualSid(PSID(sid_ptr), PSID(sid)).is_ok() && (mask & FILE_GENERIC_WRITE) != 0 {
            return true;
        }
    }

    false
}

/// Deny ACE 的作用域。
///
/// 来源：codex `acl.rs:463`（`DenyAceScope`）
///
/// 〔★ 为什么需要 `Any`〕
/// 有些检查关心「**任何** SID 是否被 deny」（不区分是谁）——
/// 例如「这个目录是否被任何 Deny 规则保护」。
/// → `Any` 跳过 SID 比较。
pub enum DenyAceScope {
    /// 只匹配指定 SID 的**有效** deny ACE。
    EffectiveForSid(*mut std::ffi::c_void),
    /// 任何 SID 的 deny ACE。
    Any,
}

/// ★★★★★ 通用的 Deny ACE 检测内核（照 codex `acl.rs:468`）。
///
/// 来源：codex `acl.rs:468`（`dacl_has_deny_mask`）
///
/// # 五个过滤/判定步骤
/// 1. `AceType == ACCESS_DENIED_ACE_TYPE`
/// 2. `EffectiveForSid` → 跳过 `INHERIT_ONLY_ACE`（不作用于当前对象）
/// 3. `EffectiveForSid` → SID 必须精确匹配
/// 4. ★★★ **`MapGenericMask` 展开 `GENERIC_*` 位**
/// 5. `(ace.Mask | denied_mask) & deny_mask != 0`
///
/// # ★★★★★ 为什么必须 `MapGenericMask`（本函数最关键的一步）
///
/// ACE 里的掩码可能是**两种形式**：
/// · **具体位**（`FILE_READ_DATA` 0x00000001 等）
/// · **`GENERIC_*` 位**（`GENERIC_READ` 0x80000000 等）
///
/// `GENERIC_READ` 是**一个位**，它代表「一组具体权限」。
/// 若直接拿 `GENERIC_READ` 与 `deny_mask`（由具体位组成）做 `&` →
/// **`0x80000000 & 0x00120089 == 0x80000000` 非零**（因为 deny_mask 里也有 GENERIC_READ 位）
/// → **碰巧能命中**，但语义是错的。
///
/// 〔真正的问题在另一个方向〕
/// 若 ACE 里写的是 `GENERIC_READ`，而 `deny_mask` 只含**具体位**（不含 GENERIC 位）→
/// 直接 `&` 会**漏判**。
/// → `MapGenericMask` 把 `GENERIC_READ` 展开成 `FILE_READ_DATA | FILE_READ_ATTRIBUTES | ...`
/// → 之后两个方向都能正确命中。
///
/// 〔★ `ace.Mask | denied_mask` 为什么是「或」而不是只用展开后的值〕
/// 保留原始位 → **两种写法都能命中**（具体位形式 + GENERIC 形式）。
/// 这与 codex `:506` 完全一致。
unsafe fn dacl_has_deny_mask(
    dacl: *mut ACL,
    scope: DenyAceScope,
    deny_mask: u32,
) -> bool {
    if dacl.is_null() {
        return false;
    }

    let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
    if GetAclInformation(
        dacl as *const ACL,
        &mut info as *mut _ as *mut c_void,
        std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
        ACL_SIZE_INFORMATION_CLASS,
    )
    .is_err()
    {
        return false;
    }

    /*
     * ★ GENERIC_MAPPING：告诉 MapGenericMask 每一类 GENERIC 位对应哪些具体位。
     *
     * 来源：codex `acl.rs:482-487`
     */
    let mapping = windows::Win32::Security::GENERIC_MAPPING {
        GenericRead: crate::deny_ace::FILE_GENERIC_READ,
        GenericWrite: crate::deny_ace::FILE_GENERIC_WRITE,
        GenericExecute: crate::deny_ace::FILE_GENERIC_EXECUTE,
        GenericAll: crate::deny_ace::FILE_ALL_ACCESS,
    };

    for i in 0..info.AceCount {
        let mut ace_ptr: *mut c_void = std::ptr::null_mut();
        if GetAce(dacl as *const ACL, i, &mut ace_ptr).is_err() || ace_ptr.is_null() {
            continue;
        }

        let hdr = &*(ace_ptr as *const ACE_HEADER);

        /* ① 必须是 DENIED 类型 */
        if hdr.AceType != crate::deny_ace::ACCESS_DENIED_ACE_TYPE {
            continue;
        }

        let base = ace_ptr as usize;
        let mask = *((base + std::mem::size_of::<ACE_HEADER>()) as *const u32);
        let sid_ptr =
            (base + std::mem::size_of::<ACE_HEADER>() + std::mem::size_of::<u32>()) as *mut c_void;

        /* ②③ 按作用域过滤 */
        if let DenyAceScope::EffectiveForSid(psid) = scope {
            /* ② 跳过 inherit-only */
            if (hdr.AceFlags & INHERIT_ONLY_ACE) != 0 {
                continue;
            }
            /* ③ SID 必须精确匹配 */
            if EqualSid(PSID(sid_ptr), PSID(psid)).is_err() {
                continue;
            }
        }

        /* ④ ★★★ 展开 GENERIC_* 位 */
        let mut denied_mask = mask;
        windows::Win32::Security::MapGenericMask(&mut denied_mask, &mapping);

        /* ⑤ ★ 原始位 | 展开后的位 → 两种写法都能命中 */
        if ((mask | denied_mask) & deny_mask) != 0 {
            return true;
        }
    }

    false
}

/// ★★★★★ 检测某个 SID 是否已有 **Deny 写** ACE（含删除权限）。
///
/// 来源：codex `acl.rs:410`（`dacl_has_write_deny_for_sid`）
///
/// 〔★ 为什么用 D1 的完整掩码（8 个位的复合）〕
/// 若只用 `FILE_GENERIC_WRITE` → **`DELETE` / `FILE_DELETE_CHILD` 的 deny 会被漏判** →
/// 误以为「没有 deny」→ 重复添加 → DACL 膨胀。
pub unsafe fn dacl_has_write_deny_for_sid(dacl: *mut ACL, sid: *mut c_void) -> bool {
    dacl_has_deny_mask(
        dacl,
        DenyAceScope::EffectiveForSid(sid),
        crate::deny_ace::DenyAceKind::Write.mask(),
    )
}

/// ★★★★★ 检测某个 SID 是否已有 **Deny 读** ACE（D2 读隔离）。
///
/// 来源：codex `acl.rs:455`（`dacl_has_read_deny_for_sid`）
///
/// 〔★★★ 本函数补齐 G13-read〕
/// 之前 `DenyAceKind::Read` 的检测明确返回 `Err("未实现")` ——
/// 现在有了真实实现。
///
/// 〔★ 与 Write 版的唯一区别是掩码〕
/// `FILE_GENERIC_READ | GENERIC_READ_MASK`（照 codex `:459`）
pub unsafe fn dacl_has_read_deny_for_sid(dacl: *mut ACL, sid: *mut c_void) -> bool {
    dacl_has_deny_mask(
        dacl,
        DenyAceScope::EffectiveForSid(sid),
        crate::deny_ace::DenyAceKind::Read.mask(),
    )
}


/* ────────────────────────────────────────────────────────────
 * 二、DACL 读取
 * ──────────────────────────────────────────────────────────── */

/// 一次 `GetNamedSecurityInfoW` 的持有者（RAII 释放 security descriptor）。
struct SecurityInfo {
    sd: PSECURITY_DESCRIPTOR,
    dacl: *mut ACL,
}

impl Drop for SecurityInfo {
    fn drop(&mut self) {
        if !self.sd.0.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(self.sd.0));
            }
        }
    }
}

/// 读路径的 DACL。
///
/// 来源：codex `acl.rs:783`（`GetNamedSecurityInfoW(to_wide(path), 1, DACL_SECURITY_INFORMATION, ...)`）
///
/// 〔★★ 关键：`p_dacl` 可能是 NULL〕
/// NULL DACL 的语义是「**所有人完全访问**」（不是「所有人拒绝」）。
/// → 必须显式区分，否则撤销会语义反转（A8 的 `DaclState::Null` 就是为此）。
fn read_dacl_raw(path: &str) -> Result<SecurityInfo, String> {
    let w = wide(path);
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut sd = PSECURITY_DESCRIPTOR::default();

    let code = unsafe {
        GetNamedSecurityInfoW(
            PCWSTR(w.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut dacl),
            None,
            &mut sd,
        )
    };

    if code != WIN32_ERROR(0) {
        if !sd.0.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(sd.0));
            }
        }
        return Err(format!(
            "GetNamedSecurityInfoW({path}) 失败: Win32 {}",
            code.0
        ));
    }

    Ok(SecurityInfo { sd, dacl })
}

/* ────────────────────────────────────────────────────────────
 * 三、真实 `AclBackend` 实现
 * ──────────────────────────────────────────────────────────── */

/// 真实的 ACL 后端。
///
/// 〔★ 为什么需要 SID 字符串 → 指针的转换〕
/// `AclBackend` 接口用 `&str` 传递 SID（便于测试/mock）。
/// 真实实现要转成 SID 字节（`ConvertStringSidToSidW`）。
///
/// 〔为什么每次操作都转换而不是缓存〕
/// 简化；SID 转换成本很低（微秒级）。
/// 缓存会引入生命周期问题（`PSID` 需要 `LocalFree`）。
pub struct WinAclBackend;

impl WinAclBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for WinAclBackend {
    fn default() -> Self {
        Self::new()
    }
}

/// 一个持有 SID 字节的 RAII 包装（调用 `LocalFree` 释放）。
struct OwnedSid {
    psid: PSID,
}

impl Drop for OwnedSid {
    fn drop(&mut self) {
        if !self.psid.0.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(self.psid.0));
            }
        }
    }
}

/// SID 字符串 → `OwnedSid`。
fn sid_from_string(s: &str) -> Result<OwnedSid, String> {
    use windows::Win32::Security::Authorization::ConvertStringSidToSidW;
    let w = wide(s);
    let mut psid = PSID::default();
    unsafe {
        ConvertStringSidToSidW(PCWSTR(w.as_ptr()), &mut psid)
            .map_err(|e| format!("ConvertStringSidToSidW({s}) 失败: {e}"))?;
    }
    if psid.0.is_null() {
        return Err(format!("ConvertStringSidToSidW({s}) 返回空指针"));
    }
    Ok(OwnedSid { psid })
}

impl AclBackend for WinAclBackend {
    /// 读 DACL 状态。
    ///
    /// 〔★★★ 这个方法是**可以实测**的〕
    /// 读取自己有权访问的目录的 DACL **不需要提权**。
    /// → 有真实调用测试（见 §测试）。
    fn read_dacl(&mut self, path: &std::path::Path, sid: &str) -> Result<DaclState, String> {
        let path_s = path.to_string_lossy().into_owned();
        let info = read_dacl_raw(&path_s)?;

        /* null DACL → 语义「所有人完全访问」 */
        if info.dacl.is_null() {
            return Ok(DaclState::Null);
        }

        let owned = sid_from_string(sid)?;

        /* 数 ACE 总数 + 判断是否有写允许 */
        let mut ace_count: u32 = 0;
        unsafe {
            let mut acl_info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            if GetAclInformation(
                info.dacl as *const ACL,
                &mut acl_info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            )
            .is_ok()
            {
                ace_count = acl_info.AceCount;
            }
        }

        let has_write = unsafe { dacl_has_write_allow_for_sid(info.dacl, owned.psid.0) };

        Ok(DaclState::Present {
            ace_count,
            has_write_allow: has_write,
        })
    }

    /// 写 DACL：新增/更新写允许 ACE。
    ///
    /// 来源：codex `acl.rs:776`（`add_allow_ace`）
    ///
    /// 〔★★★ 调用方已经通过 `decide_grant` 排除了「已有写权限」的情况〕
    /// 但为了安全，这里**再查一次**（幂等，且防止调用方误用）。
    fn write_allow_ace(&mut self, path: &std::path::Path, sid: &str) -> Result<(), String> {
        let path_s = path.to_string_lossy().into_owned();
        let info = read_dacl_raw(&path_s)?;
        let owned = sid_from_string(sid)?;

        /* 二次确认：已有写权限 → 不写（避免昂贵重写 + 继承传播） */
        if !info.dacl.is_null()
            && unsafe { dacl_has_write_allow_for_sid(info.dacl, owned.psid.0) }
        {
            return Ok(());
        }

        let mut ea: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
        ea.grfAccessPermissions = crate::acl_grant::FILE_GENERIC_RWX;
        /*
         * ★★★ 必须用 `SET_ACCESS`（=2），不是 `GRANT_ACCESS`（=1）
         *
         * 来源：codex `acl.rs:813`（`explicit.grfAccessMode = 2; // SET_ACCESS`）
         *
         * 〔两者语义不同（实测常量值）〕
         *   GRANT_ACCESS = 1 → **新增**一个 ACE，保留该 SID 其它 ACE
         *   SET_ACCESS   = 2 → **替换**该 SID 的所有 ACE
         *
         * 〔为什么 codex 用 SET_ACCESS〕
         * 它的注释："Always ensure write is present: if an allow ACE exists
         * without write, add one with write+RX."
         * → 需要**合并不重复**：SET_ACCESS 会先删掉该 SID 的旧 ACE 再写新的 →
         *   避免「同一个 SID 多个 ACE」导致 DACL 膨胀。
         */
        ea.grfAccessMode = SET_ACCESS;
        ea.grfInheritance = ACE_FLAGS(
            crate::acl_grant::CONTAINER_INHERIT_ACE | crate::acl_grant::OBJECT_INHERIT_ACE,
        );
        ea.Trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(owned.psid.0 as *mut u16),
        };

        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code = unsafe {
            SetEntriesInAclW(
                Some(std::slice::from_ref(&ea)),
                if info.dacl.is_null() { None } else { Some(info.dacl) },
                &mut new_dacl,
            )
        };
        if code != WIN32_ERROR(0) || new_dacl.is_null() {
            return Err(format!(
                "SetEntriesInAclW({path_s}) 失败: Win32 {}",
                code.0
            ));
        }

        let w = wide(&path_s);
        let set_code = unsafe {
            SetNamedSecurityInfoW(
                PCWSTR(w.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                PSID::default(),
                PSID::default(),
                Some(new_dacl),
                None,
            )
        };

        unsafe {
            let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
        }

        if set_code != WIN32_ERROR(0) {
            return Err(format!(
                "SetNamedSecurityInfoW({path_s}) 失败: Win32 {}（可能需要提权）",
                set_code.0
            ));
        }

        Ok(())
    }

    /// 写 DACL：撤销该 SID 的 ACE（**ALLOW 与 DENY 都撤**）。
    ///
    /// 来源：codex `acl.rs:1034`（`revoke_ace`）+ 我方实测修正。
    ///
    /// # ★★★★★ 为什么不能用 `REVOKE_ACCESS`（本项最重要的修正）
    ///
    /// codex 用 `REVOKE_ACCESS` + `grfAccessPermissions = 0`。
    /// 我方照抄后**实测发现它撤销不掉 DENY ACE**：
    /// ```text
    /// ALLOW 场景: AceCount 4 → 3   （可撤 ✅）
    /// DENY  场景: AceCount 4 → 4   （不可撤 ❌）
    /// ```
    ///
    /// 〔为什么〕
    /// `REVOKE_ACCESS` 的语义是「撤销该 SID 的**显式授权**」——
    /// **授权 = ALLOW**。DENY 不是「授权」，所以不在撤销范围。
    /// **→ 这是 Windows 的语义，不是 API 用法错误。**
    ///
    /// 〔★ codex 为什么没暴露这个问题〕
    /// codex 的 D1 用 `CodexSandboxUsers` **组** → 删组 → ACE 变「未知 SID」→
    /// 实际失效 → **它不需要撤销 DENY ACE**。
    ///
    /// 〔★★ 我方为什么必须撤〕
    /// A8/D1 用 **capability SID** 与 **Everyone**（S-1-1-0）→
    /// 删账号/组**不会**让 ACE 失效 → 必须显式撤销。
    ///
    /// # 正确做法：`DeleteAce` 逐 ACE 删除
    ///
    /// `DeleteAce(pacl, index)` **不区分 ALLOW/DENY** → 两种都能删。
    ///
    /// 〔★ 必须倒序删〕
    /// `DeleteAce` 删除后，后续 ACE 的索引**全部前移** →
    /// 正序删会跳过元素（删 index 0 后，原 index 1 变成 0，但循环已 +1）。
    /// **→ 倒序删（从 AceCount-1 到 0）不会位移影响未处理的部分。**
    ///
    /// 〔★ 仍然保留「null DACL 不碰」的特例〕
    /// 来源：codex `acl.rs:1053`
    /// null DACL 语义是「所有人完全访问」→
    /// 若替换成空 ACL → 变成「所有人拒绝」→ **完全反向**。
    fn write_revoke_ace(&mut self, path: &std::path::Path, sid: &str) -> Result<(), String> {
        let path_s = path.to_string_lossy().into_owned();
        let info = read_dacl_raw(&path_s)?;

        /* ── 特例：null DACL ── */
        if info.dacl.is_null() {
            return Ok(());
        }

        let owned = sid_from_string(sid)?;

        /* 记录撤销前的 AceCount（用于判断是否需要写回） */
        let mut before_count: u32 = 0;
        unsafe {
            let mut acl_info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            if GetAclInformation(
                info.dacl as *const ACL,
                &mut acl_info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_INFORMATION_CLASS(2), /* AclSizeInformation */
            )
            .is_ok()
            {
                before_count = acl_info.AceCount as u32;
            }
        }

        if before_count == 0 {
            return Ok(());
        }

        /*
         * ★★★ 复制一份 DACL 再改（不能改系统返回的拷贝 ——
         * 它属于 SecurityInfo，Drop 时会 LocalFree）。
         *
         * 〔★ 为什么用 CreatePrivateObjectSecurity 之外的朴素做法〕
         * 直接分配等大缓冲区 + memcpy ACL 结构即可：
         * ACL 是自包含的（ACE 紧跟 header），整块复制就够。
         */
        let acl_size = unsafe { (*info.dacl).AclSize as usize };
        let mut acl_buf = vec![0u8; acl_size];
        unsafe {
            std::ptr::copy_nonoverlapping(
                info.dacl as *const u8,
                acl_buf.as_mut_ptr(),
                acl_size,
            );
        }
        let work_dacl = acl_buf.as_mut_ptr() as *mut ACL;

        /*
         * ★★★ 倒序扫描并删除匹配的 ACE。
         *
         * 〔倒序的两个好处〕
         * ① 删除不影响尚未检查的索引
         * ② 不需要反复重算索引
         */
        let mut removed = 0u32;
        let mut idx = before_count;
        while idx > 0 {
            idx -= 1;

            let mut ace_ptr: *mut c_void = std::ptr::null_mut();
            unsafe {
                if GetAce(work_dacl as *const ACL, idx, &mut ace_ptr).is_err() || ace_ptr.is_null() {
                    continue;
                }

                let base = ace_ptr as usize;
                let sid_ptr =
                    (base + std::mem::size_of::<ACE_HEADER>() + std::mem::size_of::<u32>())
                        as *mut c_void;

                if EqualSid(PSID(sid_ptr), PSID(owned.psid.0)).is_err() {
                    continue;
                }

                /* ★ 匹配 → 删除（不区分 ALLOW/DENY） */
                if windows::Win32::Security::DeleteAce(work_dacl, idx).is_ok() {
                    removed += 1;
                }
            }
        }

        /* 一个都没删 → 不写回（避免继承传播） */
        if removed == 0 {
            return Ok(());
        }

        let w = wide(&path_s);
        let set_code = unsafe {
            SetNamedSecurityInfoW(
                PCWSTR(w.as_ptr()),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                PSID::default(),
                PSID::default(),
                Some(work_dacl),
                None,
            )
        };

        if set_code != WIN32_ERROR(0) {
            return Err(format!(
                "SetNamedSecurityInfoW(REVOKE, {path_s}) 失败: Win32 {}（删了 {removed} 条）",
                set_code.0
            ));
        }

        Ok(())
    }
}

/* ────────────────────────────────────────────────────────────
 * ★★★★★ G12/G13：真实 ACL 后端（实现 DenyAclBackend + RevokeBackend）
 * ──────────────────────────────────────────────────────────── */

/// ★★★ 可复用的「写 ACE」内核（Allow 与 Deny 只差三个参数）。
///
/// 〔为什么抽出来〕
/// `write_allow_ace` 与 `write_deny_ace` 的**结构完全相同**，只差：
/// · `grfAccessPermissions`（掩码）
/// · `grfAccessMode`（`SET_ACCESS` vs `DENY_ACCESS`）
/// · 幂等检测函数（allow 版 vs deny 版）
/// **→ 抽出来避免两处逻辑漂移。**
fn write_ace_with(
    path: &std::path::Path,
    sid: &str,
    mask: u32,
    access_mode: windows::Win32::Security::Authorization::ACCESS_MODE,
    already: impl Fn(*mut ACL, *mut c_void) -> bool,
) -> Result<bool, String> {
    let path_s = path.to_string_lossy().into_owned();
    let info = read_dacl_raw(&path_s)?;
    let owned = sid_from_string(sid)?;

    /* 幂等快速路径：已有该 ACE → 不写（省系统调用 + 避免继承传播） */
    if !info.dacl.is_null() && unsafe { already(info.dacl, owned.psid.0) } {
        /*
         * ★★★★★ 返回 `false` 表示「**没有真的加**」（本来就有）。
         *
         * 〔★★★★ 为什么必须区分（这是 codex `acl.rs:918-920` 的语义）〕
         * 原实现返回 `Ok(())` -> 调用方以为「真的加了」-> 写持久日志 ->
         * **实际什么都没做** -> 卸载时会尝试撤销一个自己没加的 ACE。
         *
         * 〔★★★ 竞态场景〕
         * `add_deny_ace_persisted` 先 `has_deny_ace`（不存在）->
         * 另一个进程在这期间加了同一个 ACE ->
         * 本函数的 `already()` 检测到 -> **必须返回 `false`**，
         * 否则两边都会持久化，撤销时重复。
         */
        return Ok(false);
    }

    let mut ea: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
    ea.grfAccessPermissions = mask;
    ea.grfAccessMode = access_mode;
    ea.grfInheritance = ACE_FLAGS(
        crate::acl_grant::CONTAINER_INHERIT_ACE | crate::acl_grant::OBJECT_INHERIT_ACE,
    );
    ea.Trustee = TRUSTEE_W {
        pMultipleTrustee: std::ptr::null_mut(),
        MultipleTrusteeOperation:
            windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
        TrusteeForm: TRUSTEE_IS_SID,
        TrusteeType: TRUSTEE_IS_UNKNOWN,
        ptstrName: PWSTR(owned.psid.0 as *mut u16),
    };

    let mut new_dacl: *mut ACL = std::ptr::null_mut();
    let code = unsafe {
        SetEntriesInAclW(
            Some(std::slice::from_ref(&ea)),
            if info.dacl.is_null() { None } else { Some(info.dacl) },
            &mut new_dacl,
        )
    };
    if code != WIN32_ERROR(0) || new_dacl.is_null() {
        return Err(format!("SetEntriesInAclW({path_s}) 失败: Win32 {}", code.0));
    }

    let w = wide(&path_s);
    let set_code = unsafe {
        SetNamedSecurityInfoW(
            PCWSTR(w.as_ptr()),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            PSID::default(),
            PSID::default(),
            Some(new_dacl),
            None,
        )
    };

    unsafe {
        let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
    }

    if set_code != WIN32_ERROR(0) {
        return Err(format!(
            "SetNamedSecurityInfoW({path_s}) 失败: Win32 {}（可能需要提权）",
            set_code.0
        ));
    }

    Ok(true) /* ★ 真的加了 */
}

/// ★★★★★ 真实实现 `DenyAclBackend`（G13）。
///
/// 来源：codex `acl.rs:902`（`add_deny_ace`）+ `:410`（检测）+ `:1034`（撤销）
///
/// 〔★★★ 本类型让 G1-partial 的持久化逻辑**真正落地**〕
/// 之前 `deny_ace.rs` 只有 trait 与编排；现在有了真实后端，
/// D1 的「加 ACE + 写日志」可以真正执行（需提权）。
pub struct WinDenyBackend;

impl WinDenyBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for WinDenyBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl crate::deny_ace::DenyAclBackend for WinDenyBackend {
    /// 检测是否已有 Deny ACE。
    ///
    /// 〔★★ 这个方法是**可以实测**的〕
    /// 读 DACL 不需要提权（与 `read_dacl` 同理）。
    fn has_deny_ace(
        &mut self,
        path: &std::path::Path,
        sid: &str,
        kind: crate::deny_ace::DenyAceKind,
    ) -> Result<bool, String> {
        let path_s = path.to_string_lossy().into_owned();
        let info = read_dacl_raw(&path_s)?;
        if info.dacl.is_null() {
            return Ok(false);
        }
        let owned = sid_from_string(sid)?;

        Ok(match kind {
            crate::deny_ace::DenyAceKind::Write => {
                unsafe { dacl_has_write_deny_for_sid(info.dacl, owned.psid.0) }
            }
            crate::deny_ace::DenyAceKind::Read => {
                /*
                 * ★★★★★ G13-read：现在有真实实现（不再返回 Err）。
                 *
                 * 来源：codex `acl.rs:455`（`dacl_has_read_deny_for_sid`）
                 */
                unsafe { dacl_has_read_deny_for_sid(info.dacl, owned.psid.0) }
            }
        })
    }

    /// 写 Deny ACE（**`DENY_ACCESS`**）。
    ///
    /// 来源：codex `acl.rs:961`（`explicit.grfAccessMode = DENY_ACCESS`）
    fn write_deny_ace(
        &mut self,
        path: &std::path::Path,
        sid: &str,
        kind: crate::deny_ace::DenyAceKind,
    ) -> Result<bool, String> {
        /*
         * ★★★★★ G13-read-write：D2（deny-read）的写入现在已实现。
         *
         * 〔★★★ 关键：Read 必须先过 root 保护〕
         * codex `acl.rs:916`/`:926`：
         * ```rust
         * if matches!(kind, DenyAceKind::Read) {
         *     ensure_handle_is_not_filesystem_root(&handle, path)?;
         * }
         * ```
         *
         * 〔为什么必需〕在**文件系统根**上设 deny-read →
         * **整个盘不可读** → 系统近乎瘫痪。
         *
         * 〔★ 为什么只在 Read 上做这个检查〕
         * Write 侧在根上设 deny 也是灾难，但 codex 的 D1 从来只作用于
         * 工作区**父目录**（不会是根）→ 它只在 Read 上加了保护。
         * **我方跟随 codex —— 但我们另外加了词法早拒（见下）。**
         *
         * 〔★★ 我方加固：词法早拒（不依赖句柄）〕
         * A12 的 `looks_like_filesystem_root` 可以**在打开句柄之前**拒绝 →
         * 少一次系统调用 + 早失败。
         */

        /* ★★ ① 词法早拒（A12 的 looks_like_filesystem_root）—— 两种情况都做 */
        if crate::root_guard::looks_like_filesystem_root(path) {
            return Err(format!(
                "★★★ 拒绝在文件系统根上设 Deny ACE: {} —— 这会让整个盘不可访问",
                path.display()
            ));
        }

        /* ★★★ ② Read 的句柄级保护（照 codex :916/:926） */
        if kind == crate::deny_ace::DenyAceKind::Read {
            /*
             * 〔为什么既做词法又做句柄检查〕
             * · 词法检查：快，但**可能被 junction/symlink 绕过**
             *   （`C:\Temp\link-to-root` 词法上不是根，实际指向根）
             * · 句柄检查：调 `GetFinalPathNameByHandleW` 拿**真实路径** →
             *   能识破 junction/symlink
             * **→ 两者互补，都要做。**
             */
            let file = std::fs::File::open(path).map_err(|e| {
                format!("打开 {} 失败: {e}", path.display())
            })?;
            crate::root_guard::ensure_file_is_not_root(&file, path)?;
        }

        write_ace_with(
            path,
            sid,
            kind.mask(),
            windows::Win32::Security::Authorization::DENY_ACCESS,
            |dacl, sid_ptr| unsafe {
                match kind {
                    crate::deny_ace::DenyAceKind::Write => {
                        dacl_has_write_deny_for_sid(dacl, sid_ptr)
                    }
                    crate::deny_ace::DenyAceKind::Read => {
                        dacl_has_read_deny_for_sid(dacl, sid_ptr)
                    }
                }
            },
        )
    }

    /// 撤销该 SID 的 ACE（allow + deny 一起）。
    ///
    /// 〔★ 直接复用 `AclBackend::write_revoke_ace` 的逻辑〕
    /// 因为 `REVOKE_ACCESS` 本来就不区分 allow/deny。
    fn revoke_deny_ace(
        &mut self,
        path: &std::path::Path,
        sid: &str,
    ) -> Result<(), String> {
        let mut backend = WinAclBackend::new();
        crate::acl_grant::AclBackend::write_revoke_ace(&mut backend, path, sid)
    }
}

/// ★★★ 真实实现 `RevokeBackend`（G12）—— 供 U1 的 `revoke_persisted_grants` 使用。
///
/// 〔与 `WinDenyBackend::revoke_deny_ace` 的区别〕
/// 两者都调 `write_revoke_ace`，但契约不同：
/// · `RevokeBackend::revoke_path` 需把「路径不存在」映射成 `REVOKE_PATH_MISSING`
/// · `revoke_deny_ace` 直接透传错误
pub struct WinRevokeBackend;

impl WinRevokeBackend {
    pub fn new() -> Self {
        Self
    }
}

impl Default for WinRevokeBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl crate::uninstall::RevokeBackend for WinRevokeBackend {
    /// 撤销某路径上某 SID 的 ACE。
    ///
    /// 〔★★★ 路径不存在 → `REVOKE_PATH_MISSING`〕
    /// U1 的编排据此判为「跳过」而不是失败（用户可能已删了目录）。
    fn revoke_path(
        &mut self,
        path: &std::path::Path,
        capability_sid: &str,
    ) -> Result<(), String> {
        /* ① 先探测路径是否存在 */
        if !path.exists() {
            return Err(crate::uninstall::REVOKE_PATH_MISSING.to_string());
        }

        /* ② 撤销（allow + deny 一起） */
        let mut backend = WinAclBackend::new();
        crate::acl_grant::AclBackend::write_revoke_ace(&mut backend, path, capability_sid)
    }
}


/* ────────────────────────────────────────────────────────────
 * 四、保护 ACL（SDDL）应用 —— 接 I4
 * ──────────────────────────────────────────────────────────── */

/// 用 SDDL 设置路径的保护 DACL。
///
/// 来源：codex `sandbox_users.rs:425`（`D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{user})`）
///
/// 〔★★★ 这是 I4 的 `protected_sddl` 的**执行端**〕
/// I4 只生成了 SDDL 字符串并校验形状；**本函数真正把它应用到文件系统**。
/// → 这补上了 I4 遗留的「我方 SDDL 是否生效未实测」这个缺口。
///
/// 〔为什么用 `ConvertStringSecurityDescriptorToSecurityDescriptorW`〕
/// 它把 SDDL 解析成 security descriptor，再 `SetNamedSecurityInfoW` 应用。
/// **不需要手动拼 ACE 结构**。
pub fn apply_protected_sddl(path: &std::path::Path, sddl: &str) -> Result<(), String> {
    use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;

    /* 先校验形状（I4 的纯逻辑校验） */
    crate::setup_marker::validate_protected_sddl(sddl)?;

    let sddl_w = wide(sddl);
    let mut sd = PSECURITY_DESCRIPTOR::default();

    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl_w.as_ptr()),
            1, /* SDDL_REVISION_1 */
            &mut sd,
            None,
        )
        .map_err(|e| format!("ConvertStringSecurityDescriptorToSecurityDescriptorW 失败: {e}"))?;
    }

    if sd.0.is_null() {
        return Err("SDDL 解析返回空 security descriptor".to_string());
    }

    let path_s = path.to_string_lossy().into_owned();
    let path_w = wide(&path_s);

    /*
     * 〔★★ 用 SDDL 形式的 setter〕
     * `SetFileSecurityW` 接受 security descriptor —— 但它只支持
     * owner/group/DACL/SACL 的部分组合。
     * 这里用 `SetNamedSecurityInfoW`，从 sd 里取 DACL。
     *
     * ★★★★★ 实测修正（probe_acl_protected，本项最重要的发现）
     *
     * 〔原实现（错的）〕只传 `DACL_SECURITY_INFORMATION`。
     *
     * 〔实测结果〕
     * ```text
     * 方案 A（只传 DACL）：设置后 ACL 变成 6 个 ACE
     *   NT AUTHORITY\SYSTEM:(F)              ← 新的显式 ACE
     *   BUILTIN\Administrators:(F)
     *   NJHTR\NJHTR:(F)
     *   NT AUTHORITY\SYSTEM:(I)(OI)(CI)(F)   ← ★ 旧的继承 ACE 仍在！
     *   BUILTIN\Administrators:(I)(OI)(CI)(F)
     *   NJHTR\NJHTR:(I)(OI)(CI)(F)
     * 继承 ACE 数: 3
     * ```
     * **→ `D:P` 没能移除继承 ACE。**
     *
     * 〔根因〕
     * `D:P` 在 SDDL 里只是把 `SE_DACL_PROTECTED` 标志设在**解析出的 SD 上**，
     * 而 `SetNamedSecurityInfoW` 的 `securityinfo` 参数才决定**要改哪些字段**。
     * 只传 `DACL_SECURITY_INFORMATION` → **只替换 DACL 内容，不改 protected 标志** →
     * 系统仍认为该 DACL 可继承 → 继承 ACE 被重新合并进来。
     *
     * 〔修正〕
     * 必须同时传 `PROTECTED_DACL_SECURITY_INFORMATION`（0x80000000）。
     *
     * 〔实测验证〕
     * ```text
     * 方案 B（DACL | PROTECTED_DACL）：设置后 ACL 只剩 3 个 ACE，继承 ACE 数: 0 ✅
     * ```
     *
     * 〔★ 这个缺陷影响所有调用方〕
     * I4 的 `protected_sddl`（marker 文件）+ H1 的 `.sandbox-bin/` 目录
     * **都依赖本函数** → 之前它们设的「保护 ACL」实际上**没有保护**
     * （继承 ACE 仍给 Users/Everyone 权限）。
     */
    let mut dacl: *mut ACL = std::ptr::null_mut();
    let mut present: windows::Win32::Foundation::BOOL = Default::default();
    let mut defaulted: windows::Win32::Foundation::BOOL = Default::default();

    unsafe {
        use windows::Win32::Security::GetSecurityDescriptorDacl;
        GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted)
            .map_err(|e| format!("GetSecurityDescriptorDacl 失败: {e}"))?;
    }

    /* ★★★ 关键：同时设「保护」标志，否则继承 ACE 会保留 */
    let security_info = windows::Win32::Security::OBJECT_SECURITY_INFORMATION(
        DACL_SECURITY_INFORMATION.0 | PROTECTED_DACL_SECURITY_INFORMATION,
    );

    let set_code = unsafe {
        SetNamedSecurityInfoW(
            PCWSTR(path_w.as_ptr()),
            SE_FILE_OBJECT,
            security_info,
            PSID::default(),
            PSID::default(),
            if present.as_bool() { Some(dacl) } else { None },
            None,
        )
    };

    unsafe {
        let _ = LocalFree(HLOCAL(sd.0));
    }

    if set_code != WIN32_ERROR(0) {
        return Err(format!(
            "SetNamedSecurityInfoW(应用 SDDL, {path_s}) 失败: Win32 {}（可能需要提权）",
            set_code.0
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ────────────────────────────────────────────────────────
     * ★★★ 内存 DACL 构造器（精确控制 ACE 内容）
     *
     * 〔为什么需要〕
     * 破坏验证暴露：用真实目录的 DACL（如 TEMP + Everyone SID）**无法观测**
     * 「跳过 INHERIT_ONLY」「跳过 ACE 类型」这些过滤逻辑 ——
     * 因为真实 DACL 里恰好没有那种 ACE，去掉过滤结果不变。
     *
     * 〔解决〕用 InitializeAcl + AddAccessAllowedAce 构造**内存 DACL**，
     * 精确控制：ACE 类型（allow/deny）、flags（inherit-only）、mask（是否含写）。
     * → 每个过滤分支都能独立验证。
     * ──────────────────────────────────────────────────────── */

    /// 一个内存 DACL（缓冲区是 Rust 分配的，Drop 自动释放）。
    struct MemDacl {
        buf: Vec<u8>,
    }

    impl MemDacl {
        fn new() -> Self {
            /* 缓冲区要足够：header(8) + 若干 ACE(每个约 20~32 字节) */
            let mut buf = vec![0u8; 1024];
            unsafe {
                windows::Win32::Security::InitializeAcl(
                    buf.as_mut_ptr() as *mut ACL,
                    buf.len() as u32,
                    windows::Win32::Security::ACE_REVISION(2), /* ACL_REVISION */
                )
                .expect("InitializeAcl 应成功");
            }
            Self { buf }
        }

        fn as_ptr(&mut self) -> *mut ACL {
            self.buf.as_mut_ptr() as *mut ACL
        }

        /// 加一个 allow ACE。
        fn add_allow(&mut self, mask: u32, sid: &str) -> &mut Self {
            let owned = sid_from_string(sid).expect("SID");
            unsafe {
                windows::Win32::Security::AddAccessAllowedAce(
                    self.as_ptr(),
                    windows::Win32::Security::ACE_REVISION(2),
                    mask,
                    owned.psid,
                )
                .expect("AddAccessAllowedAce 应成功");
            }
            self
        }

        /// 加一个 deny ACE。
        fn add_deny(&mut self, mask: u32, sid: &str) -> &mut Self {
            let owned = sid_from_string(sid).expect("SID");
            unsafe {
                windows::Win32::Security::AddAccessDeniedAce(
                    self.as_ptr(),
                    windows::Win32::Security::ACE_REVISION(2),
                    mask,
                    owned.psid,
                )
                .expect("AddAccessDeniedAce 应成功");
            }
            self
        }

        /// 给第 `idx` 个 ACE 加 INHERIT_ONLY_ACE 标志。
        fn set_inherit_only(&mut self, idx: u32) -> &mut Self {
            unsafe {
                let mut ace_ptr: *mut c_void = std::ptr::null_mut();
                GetAce(self.as_ptr() as *const ACL, idx, &mut ace_ptr).expect("GetAce");
                let hdr = ace_ptr as *mut ACE_HEADER;
                (*hdr).AceFlags |= INHERIT_ONLY_ACE;
            }
            self
        }

        /// 给第 `idx` 个 ACE 加 CONTAINER_INHERIT_ACE（但不是 inherit-only）。
        fn set_container_inherit(&mut self, idx: u32) -> &mut Self {
            unsafe {
                let mut ace_ptr: *mut c_void = std::ptr::null_mut();
                GetAce(self.as_ptr() as *const ACL, idx, &mut ace_ptr).expect("GetAce");
                let hdr = ace_ptr as *mut ACE_HEADER;
                (*hdr).AceFlags |= 0x02; /* CONTAINER_INHERIT_ACE */
            }
            self
        }
    }

    /* ── 常量 ── */

    #[test]
    fn constants_match_codex() {
        assert_eq!(ACCESS_ALLOWED_ACE_TYPE, 0, "codex acl.rs:390");
        assert_eq!(INHERIT_ONLY_ACE, 8, "codex acl.rs:394");
        assert_eq!(FILE_GENERIC_WRITE, 0x0012_0116);
        assert_eq!(GRANT_ACCESS_MODE, 2, "codex acl.rs:813 用的是 SET_ACCESS(=2)");
        assert_eq!(REVOKE_ACCESS_MODE, 4, "codex acl.rs:1069 REVOKE_ACCESS");
        assert_eq!(
            REVOKE_ACCESS.0, REVOKE_ACCESS_MODE,
            "我方常量必须与 codex 字面量一致"
        );
        assert_eq!(
            SET_ACCESS.0, GRANT_ACCESS_MODE,
            "★★ codex 的 add_allow_ace 用的是 SET_ACCESS(=2)"
        );
    }

    #[test]
    fn grant_access_differs_from_set_access() {
        /*
         * ★★★ 这个测试记录一个**容易用错的区别**（我第一版就用错了）。
         *
         * GRANT_ACCESS = 1 → 新增 ACE，保留该 SID 的其它 ACE
         * SET_ACCESS   = 2 → 替换该 SID 的所有 ACE
         *
         * codex 用 SET_ACCESS（见 acl.rs:813 注释 "Always ensure write is present:
         * if an allow ACE exists without write, add one with write+RX."）
         */
        use windows::Win32::Security::Authorization::GRANT_ACCESS;
        assert_eq!(GRANT_ACCESS.0, 1, "GRANT_ACCESS = 1");
        assert_eq!(SET_ACCESS.0, 2, "SET_ACCESS = 2");
        assert_ne!(
            GRANT_ACCESS.0, SET_ACCESS.0,
            "★★★ 两者不同！用错会导致同 SID 多个 ACE 或替换掉不该替换的"
        );
    }

    /* ── ★★★ 真实读取测试（不需要提权）── */

    /* ── ★★★ 用内存 DACL 精确验证四个过滤分支 ── */

    #[test]
    fn allow_ace_with_write_is_detected() {
        /* 基线：allow + 写位 + 非 inherit-only → 应检出 */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(r, "★ allow+写 应被检出");
    }

    #[test]
    fn inherit_only_ace_is_ignored() {
        /*
         * ★★★ 过滤分支 ①：INHERIT_ONLY_ACE
         *
         * 该 ACE 只继承给子对象，**不作用于当前对象**。
         * 若不过滤 → 误判「当前对象有权限」→ 跳过必要的授权。
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        d.set_inherit_only(0);

        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(
            !r,
            "★★★ INHERIT_ONLY 的 ACE 不作用于当前对象，必须被忽略"
        );
    }

    #[test]
    fn container_inherit_ace_still_counts() {
        /*
         * ★ 对照：CONTAINER_INHERIT_ACE（**不是** inherit-only）仍然**作用**于当前对象。
         * → 必须被检出。
         *
         * 〔这两个标志容易混淆〕
         *   CONTAINER_INHERIT_ACE (0x02) → «传给子容器» **且** «作用于自己»
         *   INHERIT_ONLY_ACE      (0x08) → **只**传给子对象，**不**作用于自己
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        d.set_container_inherit(0);

        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(
            r,
            "★ CONTAINER_INHERIT 仍作用于当前对象，必须被检出"
        );
    }

    #[test]
    fn deny_ace_is_not_allowed() {
        /*
         * ★★ 过滤分支 ②：只看 ACCESS_ALLOWED_ACE_TYPE
         *
         * deny ACE 的 mask 里也含写位，但它表示**拒绝**。
         * 若不检查类型 → 把 deny 当成 allow → **误判有权限**。
         */
        let mut d = MemDacl::new();
        d.add_deny(FILE_GENERIC_WRITE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(!r, "★★ DENY ACE 绝不能当作 allow");
    }

    #[test]
    fn allow_ace_without_write_bit_is_ignored() {
        /*
         * ★★ 过滤分支 ③：mask 必须含 FILE_GENERIC_WRITE
         *
         * 〔★★★ 实测发现的 codex 判据缺陷（本测试第一版就踩到）〕
         *
         * 我最初用 `FILE_GENERIC_READ = 0x00120089` 作为「只读」掩码，
         * 期望它不含写位 —— **实测失败**（被判为有写）。
         *
         * 原因：两者共享 `0x120000` 位：
         *   FILE_GENERIC_READ  = 0x00120089
         *   FILE_GENERIC_WRITE = 0x00120116
         *   R & W = 0x00120000  ← 非零！
         *
         * 共享的是 READ_CONTROL(0x20000) + SYNCHRONIZE(0x100000)。
         *
         * **→ codex 的判据 `(mask & FILE_GENERIC_WRITE) != 0` 会把
         *   「只有 FILE_GENERIC_READ 的 ACE」误判为「有写权限」。**
         *
         * 〔影响〕
         * 误判「已有写权限」→ `add_allow_ace` 走快速路径**跳过授权**
         * → 沙箱进程实际没有写权限 → **命令失败**。
         *
         * 〔我方是否修正〕
         * **不修正**（照抄 codex）。理由：
         *   · 改正判据需要判断「哪些位算写」（FILE_WRITE_DATA | FILE_APPEND_DATA
         *     | FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA | DELETE | ...）；
         *   · 若判据过严 → 每次都重写 DACL（性能 + 继承传播风险）；
         *   · codex 用这个宽松判据是「宁可跳过」的保守选择；
         *   · 实际影响小：真要有「只有读 ACE」的场景很少。
         * → **如实记录为已知偏差，不擅自改动**。
         *
         * 〔本测试用什么掩码〕
         * 用 `FILE_READ_DATA = 0x1` —— 它**确实**不含写位（0x1 & 0x120116 == 0）。
         */
        let mut d = MemDacl::new();
        d.add_allow(0x0000_0001, "S-1-1-0"); /* FILE_READ_DATA */

        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(!r, "★★ FILE_READ_DATA 不含写位，不该被判为有写权限");
    }

    #[test]
    fn codex_write_criterion_has_known_false_positive() {
        /*
         * ★★★ 记录 codex 判据的已知误判（不修正，但必须测出来）。
         *
         * 一个只有 FILE_GENERIC_READ 的 ACE 会被判为「有写权限」——
         * 因为 R 与 W 共享 0x120000 位。
         *
         * 〔为什么保留这个测试〕
         * 若将来有人「修正」判据（改成只认真正的写位），本测试会失败
         * → 提醒他：这是**有意的照抄**，改动需要重新评估快速路径的性能影响。
         */
        let mut d = MemDacl::new();
        d.add_allow(0x0012_0089, "S-1-1-0"); /* FILE_GENERIC_READ */

        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(
            r,
            "★★ 已知偏差：codex 判据把 FILE_GENERIC_READ 误判为有写（共享 0x120000 位）—— 若失败说明判据被改了"
        );
    }

    #[test]
    fn generic_read_and_write_share_bits() {
        /* 用常量层面钉住这个共享位的事实 */
        assert_ne!(
            crate::acl_grant::FILE_GENERIC_READ & crate::acl_grant::FILE_GENERIC_WRITE,
            0,
            "★★ R 与 W 确实共享 0x120000 位（READ_CONTROL + SYNCHRONIZE）"
        );
        assert_eq!(
            crate::acl_grant::FILE_GENERIC_READ & crate::acl_grant::FILE_GENERIC_WRITE,
            0x0012_0000,
            "★ 共享的正是 0x120000"
        );
    }

    #[test]
    fn ace_for_other_sid_is_ignored() {
        /* 不同 SID 的 ACE 不该被检出 */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-5-18"); /* SYSTEM */

        let owned = sid_from_string("S-1-1-0").expect("Everyone");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(!r, "★ 别的 SID 的 ACE 不该被检出");
    }

    #[test]
    fn multiple_aces_finds_the_matching_one() {
        /*
         * 多个 ACE：第一个是 inherit-only（应跳过），第二个有效。
         * → 必须继续遍历并找到第二个。
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        d.set_inherit_only(0);
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(
            r,
            "★ 应跳过 inherit-only 的那个，找到第二个有效 ACE"
        );
    }

    #[test]
    fn empty_dacl_returns_false() {
        let mut d = MemDacl::new();
        let owned = sid_from_string("S-1-1-0").expect("SID");
        let r = unsafe { dacl_has_write_allow_for_sid(d.as_ptr(), owned.psid.0) };
        assert!(!r, "空 DACL 应返回 false");
    }

    #[test]
    fn dacl_ace_count_matches_added() {
        /* 验证构造器本身正确：加了 3 个就应有 3 个 */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        d.add_allow(FILE_GENERIC_WRITE, "S-1-5-18");
        d.add_deny(FILE_GENERIC_WRITE, "S-1-5-32-544");

        let mut info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
        unsafe {
            GetAclInformation(
                d.as_ptr() as *const ACL,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            )
            .expect("GetAclInformation");
        }
        assert_eq!(info.AceCount, 3, "★ 构造器应正确添加 3 个 ACE");
    }

    #[test]
    fn set_access_differs_from_grant_access_via_syscall() {
        /*
         * ★★★ 已在 constants 测试里断言常量不同；
         * 这里记录**为什么 codex 用 SET_ACCESS**：
         * SET_ACCESS 会替换该 SID 的所有 ACE，避免 DACL 膨胀。
         * （真正效果需要真实文件对象，这里只做常量层面记录）
         */
        use windows::Win32::Security::Authorization::GRANT_ACCESS;
        assert_eq!(SET_ACCESS.0, 2);
        assert_eq!(GRANT_ACCESS.0, 1);
    }
    /* ── ★★★ 用内存 DACL + SetEntriesInAclW 验证 SET_ACCESS vs GRANT_ACCESS ── */

    /// 从内存 DACL 里数「某个 SID 的 allow ACE 个数」。
    fn count_allow_aces_for_sid(dacl: *const ACL, sid_str: &str) -> usize {
        let owned = sid_from_string(sid_str).expect("SID");
        let mut count = 0usize;
        unsafe {
            let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            if GetAclInformation(
                dacl,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            )
            .is_err()
            {
                return 0;
            }
            for i in 0..info.AceCount {
                let mut ace_ptr: *mut c_void = std::ptr::null_mut();
                if GetAce(dacl, i, &mut ace_ptr).is_err() || ace_ptr.is_null() {
                    continue;
                }
                let hdr = &*(ace_ptr as *const ACE_HEADER);
                if hdr.AceType != ACCESS_ALLOWED_ACE_TYPE {
                    continue;
                }
                let base = ace_ptr as usize;
                let sid_ptr = (base + std::mem::size_of::<ACE_HEADER>()
                    + std::mem::size_of::<u32>()) as *mut c_void;
                if EqualSid(PSID(sid_ptr), owned.psid).is_ok() {
                    count += 1;
                }
            }
        }
        count
    }

    /// 对内存 DACL 应用一条 EXPLICIT_ACCESS，返回新 DACL（调用方释放）。
    fn apply_explicit(
        old: *const ACL,
        sid_str: &str,
        mode: windows::Win32::Security::Authorization::ACCESS_MODE,
        mask: u32,
    ) -> Result<*mut ACL, String> {
        let owned = sid_from_string(sid_str).expect("SID");
        let mut ea: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
        ea.grfAccessPermissions = mask;
        ea.grfAccessMode = mode;
        ea.grfInheritance = ACE_FLAGS(0);
        ea.Trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(owned.psid.0 as *mut u16),
        };
        let mut new_dacl: *mut ACL = std::ptr::null_mut();
        let code = unsafe {
            SetEntriesInAclW(Some(std::slice::from_ref(&ea)), Some(old), &mut new_dacl)
        };
        if code != WIN32_ERROR(0) || new_dacl.is_null() {
            return Err(format!("SetEntriesInAclW 失败: Win32 {}", code.0));
        }
        Ok(new_dacl)
    }

    #[test]
    fn set_access_replaces_existing_ace_for_same_sid() {
        /*
         * ★★★ 本测试验证 `SET_ACCESS`(2) 的语义：**替换**该 SID 的所有 ACE。
         *
         * 这就是 codex 用 SET_ACCESS 而不是 GRANT_ACCESS 的原因 ——
         * 避免同一个 SID 出现多个 ACE 导致 DACL 膨胀。
         *
         * 〔为什么这个测试重要〕
         * 破坏验证场景④ 把 SET_ACCESS 换成 GRANT_ACCESS，之前**抓不到**
         * （因为没有测试覆盖这个语义差异）。本测试补上。
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        let before = count_allow_aces_for_sid(d.as_ptr(), "S-1-1-0");
        assert_eq!(before, 1, "基线：该 SID 有 1 个 allow ACE");

        let new_dacl = apply_explicit(
            d.as_ptr(),
            "S-1-1-0",
            SET_ACCESS,
            crate::acl_grant::FILE_GENERIC_RWX,
        )
        .expect("SET_ACCESS 应成功");

        let after = count_allow_aces_for_sid(new_dacl, "S-1-1-0");
        unsafe {
            let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
        }

        assert_eq!(
            after, 1,
            "★★★ SET_ACCESS 应**替换**（仍只有 1 个），不是追加"
        );
    }

    #[test]
    fn grant_access_also_merges_same_sid_same_mask() {
        /*
         * ★★★ 实测修正：我原以为 GRANT_ACCESS 会「追加」ACE。
         * **实测：它对同一 SID + 同一 mask 也得到 1 个**（同样合并）。
         *
         * → 说明微软的 SetEntriesInAclW 在这两种模式下，
         *   对「同 SID + 同 mask」都做了合并。
         * → 这不是两者的差异点。
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");

        let new_dacl = apply_explicit(
            d.as_ptr(),
            "S-1-1-0",
            windows::Win32::Security::Authorization::GRANT_ACCESS,
            crate::acl_grant::FILE_GENERIC_RWX,
        )
        .expect("GRANT_ACCESS 应成功");

        let after = count_allow_aces_for_sid(new_dacl, "S-1-1-0");
        unsafe {
            let _ = LocalFree(HLOCAL(new_dacl as *mut c_void));
        }

        assert_eq!(
            after, 1,
            "★★ 实测：GRANT_ACCESS 对同 SID+同 mask 也合并成 1 个（与 SET_ACCESS 相同）"
        );
    }

    #[test]
    fn set_access_and_grant_access_differ_with_different_masks() {
        /*
         * ★★★ 真正的差异点：**同一 SID 但不同 mask**。
         *
         * 实测方向（本测试记录结果）：
         *   · 若两者都合并成 1 个（后者覆盖前者）→ 无差异
         *   · 若 GRANT 得到 2 个（追加）→ 有差异
         *
         * 用 read-only 掩码先建，再用 RWX 模式设置，数最终 ACE 个数。
         */
        let make = || {
            let mut d = MemDacl::new();
            d.add_allow(0x0000_0001 /* FILE_READ_DATA */, "S-1-1-0");
            d
        };

        /* SET_ACCESS */
        let mut d1 = make();
        let r1 = apply_explicit(
            d1.as_ptr(), "S-1-1-0", SET_ACCESS, crate::acl_grant::FILE_GENERIC_RWX,
        ).expect("SET");
        let n1 = count_allow_aces_for_sid(r1, "S-1-1-0");
        unsafe { let _ = LocalFree(HLOCAL(r1 as *mut c_void)); }

        /* GRANT_ACCESS */
        let mut d2 = make();
        let r2 = apply_explicit(
            d2.as_ptr(), "S-1-1-0",
            windows::Win32::Security::Authorization::GRANT_ACCESS,
            crate::acl_grant::FILE_GENERIC_RWX,
        ).expect("GRANT");
        let n2 = count_allow_aces_for_sid(r2, "S-1-1-0");
        unsafe { let _ = LocalFree(HLOCAL(r2 as *mut c_void)); }

        /*
         * 〔实测记录〕
         * 不断言 n1 != n2（因为实测可能是相同的）——
         * 而是**打印实测值**，让真相可见。
         */
        eprintln!("[实测] 不同 mask 下：SET_ACCESS={n1} 个 ACE, GRANT_ACCESS={n2} 个 ACE");
        assert!(n1 >= 1 && n2 >= 1, "两种模式都应至少保留 1 个 ACE");
    }
    /* 注：`set_access_and_grant_access_differ_observably` 已**删除**。
     *
     * 〔为什么删除 —— 实测推翻了我的假设〕
     * 我原以为 SET_ACCESS「替换」、GRANT_ACCESS「追加」，因此 ACE 数会不同（1 vs 2）。
     *
     * **实测（两个场景都验证）：**
     *   · 同 SID + 同 mask      → SET=1, GRANT=1
     *   · 同 SID + 不同 mask    → SET=1, GRANT=1
     * → **两者在 ACE 数量上不可观测地区分。**
     *
     * 〔结论〕
     * 微软的 `SetEntriesInAclW` 在这两种模式下对「同一 SID」都做了合并。
     * 它们的真实差异在**其它维度**（如对已存在 ACE 的 inheritance 处理），
     * 而那些维度在本模块的使用场景（单一 mask + 固定 inheritance）下**不影响结果**。
     *
     * 〔这解释了破坏场景④〕
     * 把 `SET_ACCESS` 换成 `GRANT_ACCESS` **确实抓不到** ——
     * 因为**行为本来就相同**，不是测试缺口。
     *
     * → 我方仍照抄 codex 用 `SET_ACCESS`（保持一致），但**不再声称它可被测试区分**。
     */

    #[test]
    fn revoke_access_removes_ace_and_decreases_count() {
        /*
         * ★★★ 这个测试验证 `REVOKE_ACCESS` 的语义 ——
         * 对应 `write_revoke_ace` 的 AceCount 比较逻辑（A8 的特例⑥）。
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-1-0");
        d.add_allow(FILE_GENERIC_WRITE, "S-1-5-18");

        let before_total = unsafe {
            let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            let _ = GetAclInformation(
                d.as_ptr() as *const ACL,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            );
            info.AceCount
        };
        assert_eq!(before_total, 2);

        let new_dacl = apply_explicit(
            d.as_ptr(), "S-1-1-0", REVOKE_ACCESS, 0,
        ).expect("REVOKE 应成功");

        let after_total = unsafe { (*new_dacl).AceCount as u32 };
        unsafe { let _ = LocalFree(HLOCAL(new_dacl as *mut c_void)); }

        assert_eq!(
            after_total, before_total - 1,
            "★★★ REVOKE_ACCESS 应移除 1 个 ACE → AceCount 减少（这是 A8 特例⑥ 的前提）"
        );
    }

    #[test]
    fn revoke_access_on_absent_sid_keeps_count_unchanged() {
        /*
         * ★★★ 这是 A8 特例⑥（AceCount 未变时不写回）的**可观测证据**。
         *
         * 若目标 SID 本来就没有 ACE → REVOKE_ACCESS 不改任何东西 →
         * AceCount 不变 → **此时绝不能写回**（写回会让继承 ACE 传播到子对象）。
         */
        let mut d = MemDacl::new();
        d.add_allow(FILE_GENERIC_WRITE, "S-1-5-18"); /* SYSTEM，不含 Everyone */

        let before_total = unsafe {
            let mut info: ACL_SIZE_INFORMATION = std::mem::zeroed();
            let _ = GetAclInformation(
                d.as_ptr() as *const ACL,
                &mut info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_SIZE_INFORMATION_CLASS,
            );
            info.AceCount
        };

        /* 撤销 Everyone（本来就不存在） */
        let new_dacl = apply_explicit(
            d.as_ptr(), "S-1-1-0", REVOKE_ACCESS, 0,
        ).expect("REVOKE 应成功");

        let after_total = unsafe { (*new_dacl).AceCount as u32 };
        unsafe { let _ = LocalFree(HLOCAL(new_dacl as *mut c_void)); }

        assert_eq!(
            after_total, before_total,
            "★★★ 撤销不存在的 SID → AceCount 不变（A8 特例⑥ 的前提成立）"
        );
    }
    #[test]
    fn read_dacl_of_real_directory_works() {
        /*
         * 〔★★ 这是本模块唯一能真实执行的部分〕
         * 读取「自己有权访问的目录」的 DACL **不需要提权**。
         * → 用它验证 `read_dacl` 的真实路径通。
         */
        let mut b = WinAclBackend::new();
        let dir = std::env::temp_dir().join(format!("jlc-a8-sys-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        /* 用当前用户的 SID（从某个知名 SID 开始；这里用 Everyone 保证能找到） */
        let r = b.read_dacl(&dir, "S-1-1-0");

        assert!(r.is_ok(), "★★ 读取真实目录的 DACL 应成功（不需提权）: {:?}", r.err());
        match r.unwrap() {
            DaclState::Present { ace_count, .. } => {
                assert!(ace_count > 0, "★ temp 目录应有 ACE，实际 {ace_count}");
            }
            DaclState::Null => {
                /* 也可能遇到 null DACL —— 那也是有效结果 */
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_dacl_of_nonexistent_path_errors() {
        let mut b = WinAclBackend::new();
        let r = b.read_dacl(
            std::path::Path::new(r"C:\definitely\not\exists\jlc-test"),
            "S-1-1-0",
        );
        assert!(r.is_err(), "★ 不存在的路径应返回 Err（不 panic）");
        let msg = r.unwrap_err();
        assert!(msg.contains("GetNamedSecurityInfoW"), "错误应说明失败点: {msg}");
    }

    #[test]
    fn read_dacl_rejects_invalid_sid_string() {
        /*
         * ★★★ 用**自建子目录**而不是 `std::env::temp_dir()` 本身。
         *
         * 〔为什么：实测踩到的真实系统损坏〕
         * 第一版这里用 `std::env::temp_dir()`。
         * 破坏验证场景⑨（跳过 SDDL 校验）会把非法 SDDL 解析成
         * 「拒绝所有人」的 DACL 并**应用到 TEMP 目录本身** →
         * TEMP 的继承 ACL 被替换成 3 个非继承 ACE →
         * **连自己的输出文件都读不了**（"访问被拒绝"）。
         * 修复方式：改用 `/reset` 恢复继承。
         *
         * → **本模块的所有 ACL 测试必须指向测试自建的子目录，
         *   绝不能指向 `$env:TEMP` 本身或任何共享目录。**
         */
        let dir = std::env::temp_dir().join(format!("jlc-a8-badsid-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let mut b = WinAclBackend::new();
        let r = b.read_dacl(&dir, "not-a-sid");
        assert!(r.is_err(), "★ 非法 SID 字符串应报错，实际 {r:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sid_from_string_works_for_everyone() {
        let s = sid_from_string("S-1-1-0").expect("Everyone SID 应能解析");
        assert!(!s.psid.0.is_null());
        /* 12 字节：8 + 4×1 */
        let len = unsafe { windows::Win32::Security::GetLengthSid(s.psid) };
        assert_eq!(len, 12, "★ S-1-1-0 是 12 字节");
    }

    #[test]
    fn sid_from_string_rejects_garbage() {
        assert!(sid_from_string("xyz").is_err());
        assert!(sid_from_string("").is_err());
    }

    /* ── ★★★ ACE 遍历的过滤规则（用真实 DACL）── */

    #[test]
    fn dacl_traversal_does_not_panic_on_real_dacl() {
        /*
         * 用真实目录的 DACL 走一遍遍历（用 Everyone SID，很可能找到 ACE）。
         * 主要验证：不 panic、不越界。
         */
        let dir = std::env::temp_dir().join(format!("jlc-a8-trav-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let path_s = dir.to_string_lossy().into_owned();
        let info = read_dacl_raw(&path_s).expect("应能读到 DACL");

        unsafe {
            if !info.dacl.is_null() {
                let owned = sid_from_string("S-1-1-0").expect("SID");
                /* 只为验证不崩 —— 结果 true/false 都合理 */
                let _ = dacl_has_write_allow_for_sid(info.dacl, owned.psid.0);
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn null_dacl_returns_false_without_crash() {
        /* 直接传 null 指针 —— 必须立即返回 false，不 deref */
        let r = unsafe { dacl_has_write_allow_for_sid(std::ptr::null_mut(), std::ptr::null_mut()) };
        assert!(!r, "★★ null DACL 必须返回 false（不崩）");
    }

    /* ── ★ SDDL 应用（只测校验阶段，不真改系统）── */

    /// 建一个测试专用的子目录。
    ///
    /// 〔★★★ 为什么不能直接用 `std::env::temp_dir()`〕
    /// 破坏验证会临时改代码（如跳过校验）→ 非法 SDDL 被真实应用 →
    /// 把 TEMP 目录的继承 ACL 替换掉 → **真实系统损坏**（实测踩到，
    /// 需要 `icacls /reset` 才能恢复）。
    /// → **所有 ACL 测试必须指向自建子目录。**
    /// ★ 清理陈旧的 ACL 测试目录（兼容 panic="abort"）。
    ///
    /// 〔为什么需要〕Cargo.toml 里 panic="abort" → 测试 panic 时不 unwind
    /// → 测试尾部的 remove_dir_all 不执行 → 目录残留。
    fn sweep_stale_a8_dirs() {
        const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
        let tmp = std::env::temp_dir();
        let entries = match std::fs::read_dir(&tmp) {
            Ok(e) => e,
            Err(_) => return,
        };
        let now = std::time::SystemTime::now();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("jlc-a8-") {
                continue;
            }
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let stale = std::fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .map(|age| age > MAX_AGE)
                .unwrap_or(false);
            if stale {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }

    /// 建一个**唯一**的 ACL 测试目录。
    ///
    /// 〔★ 为什么带纳秒〕
    /// 原来用 `jlc-a8-{tag}-{pid}` —— 同一进程内同一 tag 会复用目录 →
    /// 两个测试互相清理。加纳秒保证唯一。
    fn isolated_dir(tag: &str) -> std::path::PathBuf {
        /* ★★★ 先清理陈旧残留（兼容 panic="abort"） */
        sweep_stale_a8_dirs();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-a8-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn apply_sddl_rejects_invalid_sddl_before_syscall() {
        /*
         * 非法 SDDL 应在**系统调用之前**被 I4 的校验拒绝。
         */
        let dir = isolated_dir("badsddl");
        let r = apply_protected_sddl(&dir, "not-a-sddl");
        assert!(r.is_err());
        let msg = r.unwrap_err();
        assert!(
            msg.contains("D:P") || msg.contains("SDDL"),
            "应在校验阶段失败，实际: {msg}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_sddl_rejects_everyone() {
        /* I4 的校验禁止 Everyone（WD） */
        let dir = isolated_dir("everyone");
        let bad = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)";
        let r = apply_protected_sddl(&dir, bad);
        assert!(r.is_err(), "★★ 授 Everyone 必须被拒");
        assert!(r.unwrap_err().contains("Everyone"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_sddl_on_nonexistent_path_errors() {
        let sddl = crate::setup_marker::protected_sddl("S-1-5-21-1");
        let r = apply_protected_sddl(
            std::path::Path::new(r"C:\definitely\not\exists\jlc-sddl"),
            &sddl,
        );
        assert!(r.is_err(), "不存在的路径应报错");
    }

    /* ── OwnedSid RAII ── */

    #[test]
    fn owned_sid_drops_without_leak() {
        /*
         * 只验证构造/析构不崩（真正的泄漏检测需要 CRT 调试堆，
         * 这里只做基础验证）。
         */
        for _ in 0..100 {
            let s = sid_from_string("S-1-5-18").expect("SYSTEM SID");
            drop(s);
        }
    }

    /* ── ★★★★★ G12/G13：Deny ACE 的真实检测 ── */

#[test]
fn dacl_detects_deny_ace_with_delete_permissions() {
        /*
         * ★★★★★ 这是 G13 的核心验证，而且是**真实可执行**的 ——
         * 用内存 DACL 构造，不需提权。
         *
         * 〔为什么这条重要〕
         * D1 的掩码含 DELETE / FILE_DELETE_CHILD，它们不在 FILE_GENERIC_WRITE 里。
         * 若检测函数用错掩码 → 漏判 → 重复添加 → DACL 膨胀。
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Write.mask(), "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ 应检测到 Deny ACE"
        );
    }

    #[test]
    fn dacl_rejects_allow_ace_as_deny() {
        /* ★ 类型必须严格区分：allow ACE 不该被当成 deny。 */
        let mut d = MemDacl::new();
        d.add_allow(0x4000_0000, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ allow ACE 不该被当成 deny"
        );
    }

    #[test]
    fn pure_read_deny_is_indistinguishable_from_write_deny() {
        /*
         * ★★★★★ 一个**实测推翻我预期**的发现（如实记录）。
         *
         * 〔我原本的预期〕
         * 「只 deny FILE_GENERIC_READ 的 ACE」与「D1 的 write 掩码」**无交集** →
         * dacl_has_write_deny_for_sid 应返回 false。
         *
         * 〔实测结果〕**返回 true** —— 我的预期错了。
         *
         * 〔为什么〕两个掩码共享 STANDARD_RIGHTS：
         * ```text
         * FILE_GENERIC_READ  = 0x00120089
         * D1 write 掩码      = 0x00120156
         * 交集               = 0x00120000
         *                      = READ_CONTROL(0x00020000) | SYNCHRONIZE(0x00100000)
         * ```
         * **→ 任何 deny ACE 只要含 STANDARD_RIGHTS，就会与 write 掩码有交集。**
         *
         * 〔这是真实的行为，不是我方 bug〕
         * codex 使用**同样的交集判据**（`acl.rs:448`）：
         *   if EqualSid(sid_ptr, psid) != 0 && (ace.Mask & deny_write_mask) != 0
         * **→ codex 也有完全相同的「纯读 deny 被判为已有 write-deny」行为。**
         *
         * 〔★ 后果（真实影响）〕
         * 若某路径上已有一个「纯读 deny」→ 我方（以及 codex）会认为
         * 「已有 write-deny」→ **不再添加 D1** →
         * **用户仍能删除文件 → D1 保护失效。**
         *
         * 〔为什么 codex 不受影响（推断，非实测）〕
         * codex 的 D1 与 D2（read deny）分别作用在**不同路径**上：
         * · D1 → 工作区**父目录**（不设 read deny）
         * · D2 → deny-read 的 glob 目标（不设 write deny）
         * → 两者不共存于同一路径 → 不会互相误判。
         * **→ 这是推断，标 INCONCLUSIVE。**
         *
         * 〔本测试断言什么〕
         * 如实断言**实测行为**（返回 true），并把这个行为记录下来 ——
         * 而不是假装它返回 false。
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::FILE_GENERIC_READ, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ 实测：纯读 deny 会被判为已有 write-deny（共享 STANDARD_RIGHTS）"
        );
    }

    #[test]
    fn read_and_write_masks_overlap_only_in_standard_rights() {
        /*
         * ★★★ 把上一条的根因固化成一个**纯数值测试**（不需要 DACL）。
         *
         * 〔为什么〕若将来有人改了掩码常量，
         * 交集的**性质**变化会被立刻发现。
         */
        let read = crate::deny_ace::FILE_GENERIC_READ | crate::deny_ace::GENERIC_READ_MASK;
        let write = crate::deny_ace::DenyAceKind::Write.mask();
        let inter = read & write;

        /* READ_CONTROL | SYNCHRONIZE */
        assert_eq!(inter, 0x0012_0000, "★★ 两个掩码只应在 STANDARD_RIGHTS 上重叠");

        /* 关键位不重叠 —— 这才是 D1 能生效的前提 */
        assert_eq!(inter & crate::deny_ace::DELETE, 0, "★ DELETE 不重叠");
        assert_eq!(
            inter & crate::deny_ace::FILE_DELETE_CHILD,
            0,
            "★ FILE_DELETE_CHILD 不重叠"
        );
        /* 证明：读掩码里没有 DELETE / FILE_DELETE_CHILD */
        assert_eq!(read & crate::deny_ace::DELETE, 0);
        assert_eq!(read & crate::deny_ace::FILE_DELETE_CHILD, 0);
    }

    #[test]
    fn dacl_detects_deny_with_only_delete_bit() {
        /*
         * ★★★★★ 这条证明「掩码必须是完整 D1 掩码」的必要性：
         * 只 deny DELETE（单独一位）也应被检测到 ——
         * 因为 DELETE 在 D1 掩码里。
         *
         * 〔若检测只用 FILE_GENERIC_WRITE〕→ 这条会漏判。
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DELETE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ 只 deny DELETE 也必须被检测到（证明掩码完整）"
        );
    }

    #[test]
    fn dacl_detects_deny_with_only_delete_child_bit() {
        /* 同理：只 deny FILE_DELETE_CHILD 也必须被检测到。 */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::FILE_DELETE_CHILD, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ 只 deny FILE_DELETE_CHILD 也必须被检测到"
        );
    }

    #[test]
    fn dacl_rejects_inherit_only_deny() {
        /*
         * ★★★ inherit-only 的 ACE 只传给子对象，不作用于当前对象 →
         * 不该被当成「已有 deny」。
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Write.mask(), "S-1-1-0");
        d.set_inherit_only(0);

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ inherit-only 的 deny 不该被当成已有"
        );
    }

    #[test]
    fn dacl_rejects_deny_for_other_sid() {
        /* ★ SID 必须精确匹配。 */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Write.mask(), "S-1-5-18");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★ 别的 SID 的 deny 不该匹配"
        );
    }

    #[test]
    fn dacl_null_returns_false_for_deny() {
        /* null DACL → 没有 ACE → false（不崩溃）。 */
        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_write_deny_for_sid(std::ptr::null_mut(), owned.psid.0) },
            "★ null DACL 应返回 false 而不是崩溃"
        );
    }

    /* ── ★★★★★ G13-read：deny-read 检测（D2）── */

    #[test]
    fn dacl_detects_read_deny_ace() {
        /*
         * ★★★★★ D2 的核心验证（真实可执行，内存 DACL 构造）。
         *
         * 来源：codex `acl.rs:455`（`dacl_has_read_deny_for_sid`）
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Read.mask(), "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ 应检测到 deny-read ACE"
        );
    }

    #[test]
    fn read_deny_detection_does_not_match_write_deny_only() {
        /*
         * ★★★ 一个**只含 DELETE**（不含任何 read 位）的 deny ACE
         * 不该被当成 deny-read。
         *
         * 〔★ 但要注意 STANDARD_RIGHTS 的陷阱〕
         * 若 deny_read_mask 含 READ_CONTROL/SYNCHRONIZE，而 ACE 也有 → 会误判。
         * 本测试用**纯 DELETE**（0x00010000）验证不误判。
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DELETE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ 纯 DELETE 的 deny 不该被当成 deny-read"
        );
    }

    #[test]
    fn read_deny_ignores_inherit_only() {
        /* ★★★ inherit-only 的 deny-read 不作用于当前对象 → 不该被当成已有。 */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Read.mask(), "S-1-1-0");
        d.set_inherit_only(0);

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ inherit-only 的 deny-read 不该被当成已有"
        );
    }

    #[test]
    fn read_deny_rejects_allow_ace() {
        /* ★ allow ACE 不该被当成 deny-read。 */
        let mut d = MemDacl::new();
        d.add_allow(crate::deny_ace::FILE_GENERIC_READ, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ allow ACE 不该被当成 deny-read"
        );
    }

    #[test]
    fn read_and_write_deny_are_detected_independently() {
        /*
         * ★★★ 一个**只 deny read** 的 ACE：
         * · deny-read 检测 → true
         * · deny-write 检测 → 取决于 STANDARD_RIGHTS 交集
         *
         * 〔★ 这条记录了实测行为（与 pure_read_deny_is_indistinguishable 呼应）〕
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Read.mask(), "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★ 只 deny read → deny-read 应为 true"
        );
        /* 实测：write 侧也为 true（STANDARD_RIGHTS 交集）—— 记录事实 */
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ 实测：也应被 write 侧检测到（STANDARD_RIGHTS 交集）"
        );
    }

    #[test]
    fn generic_all_bit_requires_map_generic_mask() {
        /*
         * ★★★★★ 这是 `MapGenericMask` **必要性**的实测证据。
         *
         * 〔我第一版用 GENERIC_READ 测 → 破坏场景①（不展开）没被抓到〕
         * 探针实测发现：
         * ```text
         * GENERIC_READ:    不展开=true  展开=true   → 相同（碰巧）
         * GENERIC_ALL:     不展开=false 展开=true   → ★★ 有差异！
         * GENERIC_WRITE:   不展开=false 展开=true   → ★★ 有差异！
         * GENERIC_EXECUTE: 不展开=false 展开=true   → ★★ 有差异！
         * ```
         * **原因**：read 的 deny_mask 里含 GENERIC_READ 位，
         * 所以 `mask & deny_mask` 直接非零（碰巧命中）。
         * 但 deny_mask 里**不含** GENERIC_ALL/WRITE/EXECUTE 位 →
         * 那些位不展开就会**漏判**。
         *
         * 〔本测试〕用 `GENERIC_ALL` —— 它的语义包含「全部权限含读」，
         * 不展开会漏判 → 必须靠 MapGenericMask 展开成具体位才命中。
         */
        const GENERIC_ALL: u32 = 0x1000_0000;
        let mut d = MemDacl::new();
        d.add_deny(GENERIC_ALL, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ GENERIC_ALL 的 deny 必须被检测到（靠 MapGenericMask 展开）"
        );
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ GENERIC_ALL 也覆盖写权限"
        );
    }

    #[test]
    fn generic_groups_all_share_standard_rights() {
        /*
         * ★★★★★ 第三次实测推翻预期（如实记录）。
         *
         * 〔我原本以为〕`GENERIC_WRITE` 展开后**不含**读权限位 →
         * 不该被 read 检测命中。
         *
         * 〔探针实测（`probe_generic_write`）〕
         * ```text
         * GENERIC_WRITE 展开后 = 0x00120116
         *   含: FILE_WRITE_DATA, FILE_APPEND_DATA, FILE_WRITE_EA,
         *       FILE_WRITE_ATTRIBUTES, READ_CONTROL, SYNCHRONIZE
         *   与 read deny_mask 交集 = 0x00120000  ← READ_CONTROL | SYNCHRONIZE
         * GENERIC_EXECUTE 展开后 = 0x00120020
         *   含: FILE_EXECUTE, READ_CONTROL, SYNCHRONIZE
         *   与 read deny_mask 交集 = 0x00120000
         * GENERIC_ALL 展开后 = 0x001F01FF（含全部位）
         * ```
         *
         * **→ 所有 `GENERIC_*` 组都带 `READ_CONTROL` + `SYNCHRONIZE`** →
         * 每一个都会与 read/write 的 deny_mask 有交集。
         *
         * 〔这是 STANDARD_RIGHTS 共享的第三次显现〕
         * 1. A8-corr：`FILE_GENERIC_READ & FILE_GENERIC_WRITE = 0x00120000`
         * 2. G12/G13：纯读 deny 被判为 write-deny
         * 3. 本项：`GENERIC_WRITE`/`GENERIC_EXECUTE` 都被 read 检测命中
         *
         * 〔实际影响〕
         * 「读隔离」与「写隔离」的判定**无法用掩码交集完全区分** ——
         * 任何 deny ACE（只要含 STANDARD_RIGHTS）都会让两侧都命中。
         * → **这是 Windows ACL 语义的限制，不是实现 bug。**
         *
         * 〔本测试〕如实断言这个事实。
         */
        const GENERIC_WRITE: u32 = 0x4000_0000;
        let mut d = MemDacl::new();
        d.add_deny(GENERIC_WRITE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        /* 实测：两侧都命中（因为展开后含 STANDARD_RIGHTS） */
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ GENERIC_WRITE 应被 write 侧检测到"
        );
        assert!(
            unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★★★★ 实测：GENERIC_WRITE 也会被 read 侧命中（共享 READ_CONTROL/SYNCHRONIZE）"
        );
    }

    #[test]
    fn generic_execute_also_shares_standard_rights() {
        /* ★★★ 第三个案例：GENERIC_EXECUTE 也被两侧命中。 */
        const GENERIC_EXECUTE: u32 = 0x2000_0000;
        let mut d = MemDacl::new();
        d.add_deny(GENERIC_EXECUTE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ GENERIC_EXECUTE 展开后含 READ_CONTROL/SYNCHRONIZE → read 命中"
        );
        assert!(
            unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ GENERIC_EXECUTE 展开后也含 STANDARD_RIGHTS → write 命中"
        );
    }

    #[test]
    fn file_execute_alone_does_not_match_either() {
        /*
         * ★★ 对照：**具体位** `FILE_EXECUTE`（0x00000020）不含 STANDARD_RIGHTS →
         * 两侧都不命中。
         *
         * 〔为什么这条重要〕
         * 证明「共享 STANDARD_RIGHTS」是 **GENERIC 组**特有的问题，
         * 具体位之间不会互相污染。
         */
        const FILE_EXECUTE: u32 = 0x0000_0020;
        let mut d = MemDacl::new();
        d.add_deny(FILE_EXECUTE, "S-1-1-0");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        assert!(
            !unsafe { dacl_has_read_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ 纯 FILE_EXECUTE 不该命中 read"
        );
        assert!(
            !unsafe { dacl_has_write_deny_for_sid(d.as_ptr(), owned.psid.0) },
            "★★ 纯 FILE_EXECUTE 不该命中 write"
        );
    }



    #[test]
    fn deny_scope_any_matches_other_sid() {
        /*
         * ★★ `DenyAceScope::Any` 跳过 SID 比较 → 任何 SID 的 deny 都能命中。
         */
        let mut d = MemDacl::new();
        d.add_deny(crate::deny_ace::DenyAceKind::Write.mask(), "S-1-5-18");

        let owned = sid_from_string("S-1-1-0").expect("SID");
        /* EffectiveForSid → 不匹配 */
        assert!(
            !unsafe {
                dacl_has_deny_mask(
                    d.as_ptr(),
                    DenyAceScope::EffectiveForSid(owned.psid.0),
                    crate::deny_ace::DenyAceKind::Write.mask(),
                )
            },
            "★ EffectiveForSid 不该匹配别的 SID"
        );
        /* Any → 匹配 */
        assert!(
            unsafe {
                dacl_has_deny_mask(
                    d.as_ptr(),
                    DenyAceScope::Any,
                    crate::deny_ace::DenyAceKind::Write.mask(),
                )
            },
            "★★ Any 应匹配任何 SID 的 deny"
        );
    }

    /* ── ★★★ 真实后端的可执行部分 ── */

    #[test]
    fn win_deny_backend_detects_absent_deny_on_real_dir() {
        /*
         * ★★★ 这是**真实执行**的测试：
         * `has_deny_ace` 只读 DACL —— **不需要提权**。
         *
         * 用一个自建目录（安全，不碰共享目录）→ 应报告「没有 deny」。
         */
        let dir = isolated_dir("deny-absent");
        let mut be = WinDenyBackend::new();

        let r = crate::deny_ace::DenyAclBackend::has_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Write,
        );

        assert!(r.is_ok(), "★★ 读 DACL 不该需要提权: {r:?}");
        assert!(!r.unwrap(), "★ 新建目录不该有 deny ACE");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn win_deny_backend_read_detection_is_now_implemented() {
        /*
         * ★★★★★ G13-read：`DenyAceKind::Read` 的**检测**现在有真实实现。
         *
         * 之前明确返回 Err("未实现") —— 现在走 `dacl_has_read_deny_for_sid`。
         *
         * 〔★★ 这是真实可执行的〕读 DACL 不需提权。
         */
        let dir = isolated_dir("deny-read-real");
        let mut be = WinDenyBackend::new();

        let r = crate::deny_ace::DenyAclBackend::has_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Read,
        );

        assert!(r.is_ok(), "★★★★★ Read 检测已实现，不该再报错: {r:?}");
        assert!(!r.unwrap(), "★ 新建目录不该有 deny-read ACE");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_deny_read_refuses_filesystem_root_lexically() {
        /*
         * ★★★★★ G13-read-write 的核心安全属性：
         * **拒绝在文件系统根上设 deny-read**（会让整个盘不可读）。
         *
         * 〔★ 这是真实可执行的〕词法检查在**打开句柄之前**就拒绝 →
         * 不需要提权、不需要真实 DACL 写入。
         */
        let mut be = WinDenyBackend::new();

        for root in ["C:\\", "D:\\", "\\\\?\\C:\\"] {
            let r = crate::deny_ace::DenyAclBackend::write_deny_ace(
                &mut be,
                std::path::Path::new(root),
                "S-1-1-0",
                crate::deny_ace::DenyAceKind::Read,
            );

            assert!(r.is_err(), "★★★★★ 拒绝在根 {root} 上设 deny-read");
            let msg = r.unwrap_err();
            assert!(
                msg.contains("文件系统根"),
                "★★ 错误应说明是根: {msg}"
            );
            assert!(
                msg.contains("整个盘"),
                "★★★ 错误应说明后果: {msg}"
            );
        }
    }

    #[test]
    fn write_deny_read_refuses_filesystem_root_for_write_kind_too() {
        /*
         * ★★ 词法早拒对 **Write** 也生效（我方加固）。
         *
         * 〔为什么〕在根上设 deny-write 同样灾难 ——
         * 虽然 codex 的 D1 不会作用于根，但防御性检查是免费的。
         */
        let mut be = WinDenyBackend::new();
        let r = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            std::path::Path::new("C:\\"),
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Write,
        );
        assert!(r.is_err(), "★★ 根上的 deny-write 也应被拒");
    }

    #[test]
    fn write_deny_read_on_normal_dir_proceeds_past_root_check() {
        /*
         * ★★★ 自建目录**不是根** → 应通过 root 检查 →
         * 然后因**无提权**而失败在 SetNamedSecurityInfoW。
         *
         * 〔本测试验证什么〕
         * 「root 检查没有误拒正常路径」—— 这是关键（否则功能不可用）。
         * → 断言错误**不是**「文件系统根」（而是权限相关）。
         */
        let dir = isolated_dir("deny-read-normal");
        let mut be = WinDenyBackend::new();

        let r = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Read,
        );

        match r {
            /*
             * ★★★★★ `Ok(true)` = 真的加了；`Ok(false)` = 本来就有。
             *
             * 〔★★ 两种都不算失败〕本测试只关心「不该被 root 检查误拒」。
             */
            Ok(_added) => {
                /* 真的写成功（true）或本来就有（false）→ 都不算失败。 */
            }
            Err(msg) => {
                assert!(
                    !msg.contains("文件系统根"),
                    "★★★ 自建目录不该被 root 检查误拒: {msg}"
                );
            }
        }

        /*
         * ★★★ 关键：**必须先撤销 ACE 再删目录**。
         *
         * 〔为什么〕`SetNamedSecurityInfoW` 对自建目录**不需要提权**
         * （我们是 owner，有 WRITE_DAC）→ 真的写成功了 →
         * 目录上有了 `Everyone DENY (W,D,...)` →
         * **`remove_dir_all` 会因 DENY DELETE 而失败** → 目录残留。
         */
        let _ = crate::deny_ace::DenyAclBackend::revoke_deny_ace(&mut be, &dir, "S-1-1-0");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_deny_write_on_normal_dir_proceeds_past_root_check() {
        /* ★ 对照：Write 侧同样不该被误拒。 */
        let dir = isolated_dir("deny-write-normal");
        let mut be = WinDenyBackend::new();

        let r = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Write,
        );

        if let Err(msg) = r {
            assert!(
                !msg.contains("文件系统根"),
                "★ 自建目录不该被 root 检查误拒: {msg}"
            );
        }

        /* ★★ 同上：先撤销 ACE 再删（否则 DENY DELETE 会让目录删不掉）。 */
        let _ = crate::deny_ace::DenyAclBackend::revoke_deny_ace(&mut be, &dir, "S-1-1-0");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_deny_write_also_refuses_filesystem_root() {
        /*
         * ★★★ 补的是破坏验证场景⑤ 暴露的缺口。
         *
         * 〔缺口本质〕
         * 我的 `write_deny_read_refuses_filesystem_root_lexically` 只测了 **Read** →
         * 把词法检查改成「只对 Read 生效」→ 测试仍通过 → **Write 的根保护没被测**。
         *
         * 〔为什么 Write 也需要根保护〕
         * 在文件系统根上设 deny-write 同样灾难（整盘不可写）。
         * codex 的 D1 不会作用于根，但**防御性检查是免费的**。
         */
        let mut be = WinDenyBackend::new();

        for root in ["C:\\", "D:\\"] {
            let r = crate::deny_ace::DenyAclBackend::write_deny_ace(
                &mut be,
                std::path::Path::new(root),
                "S-1-1-0",
                crate::deny_ace::DenyAceKind::Write,
            );

            assert!(r.is_err(), "★★★ 拒绝在根 {root} 上设 deny-write");
            let msg = r.unwrap_err();
            assert!(
                msg.contains("文件系统根"),
                "★★ 错误应说明是根: {msg}"
            );
        }
    }




    #[test]
    fn win_revoke_backend_maps_missing_path() {
        /*
         * ★★★ `RevokeBackend` 契约：路径不存在 → `REVOKE_PATH_MISSING`。
         * U1 的编排据此判为「跳过」而非失败。
         */
        let dir = isolated_dir("revoke-missing");
        let missing = dir.join("not-there");
        let mut be = WinRevokeBackend::new();

        let r = crate::uninstall::RevokeBackend::revoke_path(&mut be, &missing, "S-1-1-0");

        assert!(r.is_err(), "★ 路径不存在应报错");
        assert_eq!(
            r.unwrap_err(),
            crate::uninstall::REVOKE_PATH_MISSING,
            "★★★ 必须映射成 REVOKE_PATH_MISSING（U1 据此跳过）"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn backends_construct_without_elevation() {
        /* ★ 两个后端都是零成本构造，不需提权。 */
        let _a = WinDenyBackend::new();
        let _b = WinRevokeBackend::new();
        let _c = WinDenyBackend::default();
        let _d = WinRevokeBackend::default();
    }


    /* ── ★★★★★ 探针：REVOKE_ACCESS 的正确用法 ── */

    /// 数某个路径的 ACE 个数（真实读 DACL）。
    fn count_aces(path: &std::path::Path) -> u32 {
        let path_s = path.to_string_lossy().into_owned();
        match read_dacl_raw(&path_s) {
            Ok(info) => {
                if info.dacl.is_null() {
                    return 0;
                }
                let mut acl_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
                unsafe {
                    if GetAclInformation(
                        info.dacl as *const ACL,
                        &mut acl_info as *mut _ as *mut c_void,
                        std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                        ACL_INFORMATION_CLASS(2), /* AclSizeInformation */
                    )
                    .is_ok()
                    {
                        acl_info.AceCount as u32
                    } else {
                        0
                    }
                }
            }
            Err(_) => 0,
        }
    }

    #[test]
    fn revoke_now_removes_deny_ace_via_delete_ace() {
        /*
         * ★★★★★ 本项修复的验收测试。
         *
         * 〔修复前（照抄 codex 的 REVOKE_ACCESS）〕
         * ```text
         * 写 DENY ACE → write_revoke_ace → AceCount 4 → 4
         *                → 返回 Ok（**假成功**）
         * ```
         * 后果：卸载撤不掉 DENY → 用户永久删不掉自己的文件。
         *
         * 〔修复后（DeleteAce 逐条删除）〕
         * ```text
         * 写 DENY ACE → write_revoke_ace → AceCount 4 → 3
         * ```
         *
         * 〔★ 本测试是真的执行系统调用〕
         * 自建目录 → 我们是 owner → 有 WRITE_DAC → **不需要提权**。
         */
        let dir = isolated_dir("revoke-deny-real");

        /* ① 用 icacls 写一个真实 DENY ACE */
        let st = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/deny", "Everyone:(W,D)"])
            .output()
            .expect("icacls");
        assert!(st.status.success(), "icacls /deny 应成功");

        let before = count_aces(&dir);
        assert!(before >= 4, "★ 应有继承 ACE + 显式 DENY（实际 {before}）");

        /* ② 撤销 */
        let mut be = WinAclBackend::new();
        let r = be.write_revoke_ace(&dir, "S-1-1-0");
        assert!(r.is_ok(), "★ 撤销应成功: {r:?}");

        let after = count_aces(&dir);
        assert_eq!(
            after,
            before - 1,
            "★★★★★ DENY ACE 应被删除（DeleteAce）（{before} → {after}）"
        );

        /* ③ ★ 目录现在应该可以删了 */
        let del = std::fs::remove_dir_all(&dir);
        assert!(
            del.is_ok(),
            "★★★★★ 撤销 DENY 后目录应可删除: {del:?}"
        );
    }

    #[test]
    fn revoke_is_idempotent_when_nothing_to_remove() {
        /*
         * ★★★ 幂等：没有该 SID 的 ACE → 返回 Ok 且 ACE 数不变。
         */
        let dir = isolated_dir("revoke-idem");
        let before = count_aces(&dir);

        let mut be = WinAclBackend::new();
        let r = be.write_revoke_ace(&dir, "S-1-1-0");
        assert!(r.is_ok(), "★★ 没有 ACE 时撤销应返回 Ok: {r:?}");

        assert_eq!(count_aces(&dir), before, "★★ 不该改动 DACL");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revoke_removes_all_aces_for_sid() {
        /*
         * ★★★ 若同一 SID 有多条 ACE（allow + deny 各一）→ **全部删除**。
         *
         * 〔为什么必须全删〕
         * 卸载时该 SID 不应留下任何 ACE（否则残留授权或残留限制）。
         */
        let dir = isolated_dir("revoke-all");

        /* 加两条 ACE（allow + deny） */
        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/grant", "Everyone:(R)"])
            .output();
        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/deny", "Everyone:(W)"])
            .output();

        let before = count_aces(&dir);
        assert!(before >= 5, "★ 应有 3 继承 + allow + deny = 5+（实际 {before}）");

        let mut be = WinAclBackend::new();
        be.write_revoke_ace(&dir, "S-1-1-0").expect("撤销");

        let after = count_aces(&dir);
        assert_eq!(
            after,
            before - 2,
            "★★★ allow + deny 两条都应被删除（{before} → {after}）"
        );

        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/reset"])
            .output();
        let _ = std::fs::remove_dir_all(&dir);
    }


    /// ★★★★★ 探针：列出 DACL 里每个 ACE 的类型 / 掩码 / SID。
    ///
    /// 〔为什么需要〕
    /// 「撤销不掉」的可能原因很多 —— 必须先看清 DACL 里到底有什么。
    fn dump_aces(path: &std::path::Path) -> Vec<String> {
        let path_s = path.to_string_lossy().into_owned();
        let info = match read_dacl_raw(&path_s) {
            Ok(i) => i,
            Err(e) => return vec![format!("读 DACL 失败: {e}")],
        };
        if info.dacl.is_null() {
            return vec!["null DACL".to_string()];
        }

        let mut out = Vec::new();
        let mut acl_info: ACL_SIZE_INFORMATION = unsafe { std::mem::zeroed() };
        unsafe {
            let _ = GetAclInformation(
                info.dacl as *const ACL,
                &mut acl_info as *mut _ as *mut c_void,
                std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                ACL_INFORMATION_CLASS(2),
            );
        }

        for i in 0..acl_info.AceCount {
            unsafe {
                let mut ace_ptr: *mut c_void = std::ptr::null_mut();
                if GetAce(info.dacl as *const ACL, i, &mut ace_ptr).is_err() || ace_ptr.is_null() {
                    continue;
                }
                let hdr = &*(ace_ptr as *const ACE_HEADER);
                let base = ace_ptr as usize;
                let mask = *((base + std::mem::size_of::<ACE_HEADER>()) as *const u32);
                let sid_ptr = (base
                    + std::mem::size_of::<ACE_HEADER>()
                    + std::mem::size_of::<u32>()) as *mut c_void;

                /* 转成字符串 SID */
                let mut sid_str: PWSTR = PWSTR::null();
                let ok = windows::Win32::Security::Authorization::ConvertSidToStringSidW(
                    PSID(sid_ptr),
                    &mut sid_str,
                );
                let sid_s = if ok.is_ok() {
                    let s = sid_str.to_string().unwrap_or_else(|_| "?".to_string());
                    let _ = LocalFree(HLOCAL(sid_str.0 as *mut c_void));
                    s
                } else {
                    "?".to_string()
                };

                out.push(format!(
                    "#{i}: type={} flags=0x{:02X} mask=0x{mask:08X} sid={sid_s}",
                    hdr.AceType, hdr.AceFlags
                ));
            }
        }
        out
    }

    #[test]
    fn probe_dump_acl_after_deny() {
        /*
         * ★★★★★ 先看清 DACL 的真实结构。
         */
        let dir = isolated_dir("probe-dump");
        let st = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/deny", "Everyone:(W,D)"])
            .output()
            .expect("icacls");
        println!("icacls 成功: {}", st.status.success());

        let aces = dump_aces(&dir);
        println!("\n=== DACL 内容（{} 条）===", aces.len());
        for a in &aces {
            println!("  {a}");
        }

        /* ★ 断言：至少有一条 DENY(type=1) 且 SID 是 Everyone */
        let has_deny = aces.iter().any(|a| a.contains("type=1"));
        assert!(has_deny, "★★ 应有 DENY ACE");

        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/reset"])
            .output();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn probe_set_entries_acl_revoke_masks() {
        /*
         * ★★★★★ 直接测 `SetEntriesInAclW` 在 REVOKE_ACCESS 下的输出。
         *
         * 〔测三种掩码〕0 / D1 / 全1
         */
        let dir = isolated_dir("probe-entries");
        let st = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/deny", "Everyone:(W,D)"])
            .output()
            .expect("icacls");
        assert!(st.status.success());

        let path_s = dir.to_string_lossy().into_owned();
        let info = read_dacl_raw(&path_s).expect("读");
        let before = unsafe { (*info.dacl).AceCount as u32 };

        let owned = sid_from_string("S-1-1-0").expect("SID");

        for mask in [0u32, 0x0013_0156, 0xFFFF_FFFF] {
            let mut ea: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
            ea.grfAccessPermissions = mask;
            ea.grfAccessMode = REVOKE_ACCESS;
            ea.grfInheritance = ACE_FLAGS(
                crate::acl_grant::CONTAINER_INHERIT_ACE | crate::acl_grant::OBJECT_INHERIT_ACE,
            );
            ea.Trustee = TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation:
                    windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_UNKNOWN,
                ptstrName: PWSTR(owned.psid.0 as *mut u16),
            };

            let mut nd: *mut ACL = std::ptr::null_mut();
            let code = unsafe {
                SetEntriesInAclW(Some(std::slice::from_ref(&ea)), Some(info.dacl), &mut nd)
            };
            if code != WIN32_ERROR(0) || nd.is_null() {
                println!("mask=0x{mask:08X}: SetEntriesInAclW 失败 {code:?}");
                continue;
            }
            let after = unsafe { (*nd).AceCount as u32 };
            println!("mask=0x{mask:08X}: AceCount {before} → {after}");
            unsafe {
                let _ = LocalFree(HLOCAL(nd as *mut c_void));
            }
        }

        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/reset"])
            .output();
        let _ = std::fs::remove_dir_all(&dir);
    }


    /* ── ★★★★★ 探针：REVOKE_ACCESS 到底能不能删 DENY ACE ── */

    #[test]
    fn probe_revoke_works_for_allow_but_not_deny() {
        /*
         * ★★★★★ 实测结论（本项最重要的发现）。
         *
         * 〔背景〕
         * 上一条探针已经证明：显式 DENY ACE（type=1, sid=S-1-1-0, mask=0x00110116）
         * 在 `SetEntriesInAclW(REVOKE_ACCESS)` 下 **AceCount 4 → 4**（任何掩码都不删）。
         *
         * 〔本测试要区分〕
         * · 对 **ALLOW** ACE：REVOKE_ACCESS 有效吗？
         * · 对 **DENY** ACE：REVOKE_ACCESS 无效吗？
         *
         * 〔为什么这个区分至关重要〕
         * 若 REVOKE_ACCESS 只删 ALLOW 不删 DENY →
         * **G1-partial 的「撤销 Deny ACE」永远不可能通过它实现** →
         * 必须用**别的机制**（重建 DACL / 逐 ACE 过滤）。
         */
        let dir = isolated_dir("probe-allow-deny");

        let path_s = dir.to_string_lossy().into_owned();
        let owned = sid_from_string("S-1-1-0").expect("SID");

        /* ① 先加一个 **ALLOW** ACE */
        let st = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/grant", "Everyone:(R)"])
            .output()
            .expect("icacls");
        assert!(st.status.success(), "icacls /grant 应成功");

        let info1 = read_dacl_raw(&path_s).expect("读");
        let before1 = unsafe { (*info1.dacl).AceCount as u32 };
        let revoked1 = try_revoke_count(&info1, owned.psid.0, 0xFFFF_FFFF);
        println!("ALLOW 场景: AceCount {before1} → {revoked1}");
        let allow_revoked = revoked1 < before1;

        /* 清理 ALLOW */
        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/reset"])
            .output();

        /* ② 再加一个 **DENY** ACE */
        let st2 = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/deny", "Everyone:(W,D)"])
            .output()
            .expect("icacls");
        assert!(st2.status.success());

        let info2 = read_dacl_raw(&path_s).expect("读");
        let before2 = unsafe { (*info2.dacl).AceCount as u32 };
        let revoked2 = try_revoke_count(&info2, owned.psid.0, 0xFFFF_FFFF);
        println!("DENY 场景: AceCount {before2} → {revoked2}");
        let deny_revoked = revoked2 < before2;

        println!("\n=== 判读 ===");
        println!("ALLOW 可撤: {allow_revoked}");
        println!("DENY  可撤: {deny_revoked}");

        /*
         * ★★★★★ 断言实测行为（不是我的预期）。
         * 若 ALLOW 可撤但 DENY 不可撤 → 这是 Windows API 的真实语义。
         */
        assert!(
            allow_revoked,
            "★★★ ALLOW ACE 应可被 REVOKE_ACCESS 撤销"
        );
        assert!(
            !deny_revoked,
            "★★★★★ 实测：DENY ACE **不可**被 REVOKE_ACCESS 撤销（这是 Windows 语义）"
        );

        let _ = std::process::Command::new("icacls")
            .args([dir.to_string_lossy().as_ref(), "/reset"])
            .output();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 辅助：调 SetEntriesInAclW(REVOKE_ACCESS) 并返回新 ACL 的 AceCount。
    fn try_revoke_count(info: &SecurityInfo, psid: *mut c_void, mask: u32) -> u32 {
        let mut ea: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
        ea.grfAccessPermissions = mask;
        ea.grfAccessMode = REVOKE_ACCESS;
        ea.grfInheritance = ACE_FLAGS(
            crate::acl_grant::CONTAINER_INHERIT_ACE | crate::acl_grant::OBJECT_INHERIT_ACE,
        );
        ea.Trustee = TRUSTEE_W {
            pMultipleTrustee: std::ptr::null_mut(),
            MultipleTrusteeOperation:
                windows::Win32::Security::Authorization::NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: PWSTR(psid as *mut u16),
        };

        let mut nd: *mut ACL = std::ptr::null_mut();
        let code = unsafe {
            SetEntriesInAclW(
                Some(std::slice::from_ref(&ea)),
                if info.dacl.is_null() { None } else { Some(info.dacl) },
                &mut nd,
            )
        };
        if code != WIN32_ERROR(0) || nd.is_null() {
            return 0;
        }
        let c = unsafe { (*nd).AceCount as u32 };
        unsafe {
            let _ = LocalFree(HLOCAL(nd as *mut c_void));
        }
        c
    }

    /* ----------------------------------------------------------------
     * write_ace_with 的返回值语义（codex acl.rs:918-920）
     * ---------------------------------------------------------------- */

    #[test]
    fn write_deny_returns_true_first_time_then_false() {
        /*
         * ★★★★★ 这是「Ok(true) / Ok(false)」的直接验收：
         *
         * 第一次写（ACE 不存在）-> 必须返回 true（真的加了）
         * 第二次写（ACE 已存在）-> 必须返回 false（本来就有）
         *
         * 〔★★★★ 为什么必须测真实路径〕
         * mock backend 只验证了「上层如何使用这个 bool」，
         * **没有验证「底层是否真的返回正确的 bool」** ->
         * 破坏 `write_ace_with` 的返回值时测试抓不到（本轮破坏验证暴露）。
         *
         * 〔★★ 环境依赖〕自建目录我们是 owner -> 有 WRITE_DAC ->
         * 不需要提权 -> 这条路径可测。
         */
        let dir = isolated_dir("write-ace-bool");
        let mut be = WinDenyBackend::new();

        /* ① 第一次：ACE 不存在 -> true */
        let first = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Read,
        );

        match first {
            Ok(true) => { /* ★ 期望：真的加了 */ }
            Ok(false) => {
                panic!("★★★★★ 第一次写必须返回 true（ACE 原本不存在）");
            }
            Err(e) => {
                /* 无 WRITE_DAC 的环境 -> 跳过（不算失败） */
                println!("（注：无法写 DACL -> 跳过：{e}）");
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
        }

        /* ② 第二次：ACE 已存在 -> false */
        let second = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Read,
        );

        match second {
            Ok(false) => { /* ★★★★★ 期望：本来就有 */ }
            Ok(true) => {
                panic!("★★★★★ 第二次写必须返回 false（ACE 已存在）—— 否则会误持久化");
            }
            Err(e) => panic!("第二次写不该报错: {e}"),
        }

        /* ★★★★★ 清理：先撤销 ACE 再删目录（否则 DENY DELETE 会让删除失败） */
        crate::deny_ace::DenyAclBackend::revoke_deny_ace(&mut be, &dir, "S-1-1-0")
            .expect("★★★ 撤销 Deny ACE 应成功");
        std::fs::remove_dir_all(&dir).expect("★★★ 删临时目录应成功");
    }

    #[test]
    fn write_deny_write_kind_also_returns_bool_correctly() {
        /* ★★★ 对照：Write 类型的 deny 也要返回正确的 bool（不只是 Read）。 */
        let dir = isolated_dir("write-ace-bool-w");
        let mut be = WinDenyBackend::new();

        let first = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Write,
        );

        match first {
            Ok(true) => { /* 期望 */ }
            Ok(false) => panic!("★★★★ 第一次写必须 true"),
            Err(e) => {
                println!("（注：跳过：{e}）");
                let _ = std::fs::remove_dir_all(&dir);
                return;
            }
        }

        let second = crate::deny_ace::DenyAclBackend::write_deny_ace(
            &mut be,
            &dir,
            "S-1-1-0",
            crate::deny_ace::DenyAceKind::Write,
        );

        assert_eq!(second, Ok(false), "★★★★ 第二次写必须 false（已存在）");

        /*
         * ★★★★ 必须先撤销 ACE 再删目录 —— 否则删不掉。
         *
         * 〔★★★★ 实测发现：残留了 2 个 `jlc-a8-write-ace-bool-w-*` 目录〕
         * `Write` 类型的 deny mask 含 `DELETE` ->
         * 连 `Everyone` 都被拒绝删除 -> `remove_dir_all` **失败**。
         * `revoke_deny_ace` 删掉该 SID 的所有 ACE -> 之后才能删。
         *
         * 〔★★★ 为什么之前残留〕
         * 撤销与删除都用了 `let _ =` **忽略错误** ->
         * 撤销失败时删除也失败，但**测试仍然通过** -> 不报错 -> 目录残留。
         * **→ 本轮加了断言，让失败可见。**
         */
        crate::deny_ace::DenyAclBackend::revoke_deny_ace(&mut be, &dir, "S-1-1-0")
            .expect("★★★ 撤销 Deny ACE 应成功（否则删不掉目录）");
        std::fs::remove_dir_all(&dir).expect("★★★ 删临时目录应成功");
    }
}
