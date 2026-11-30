//! doctor 的侦察数据采集（§17 第 50 步）。
//!
//! ══════════════════════════════════════════════════
//! ★★★ 实测决定的实现范围（不编）
//! ══════════════════════════════════════════════════
//!
//! 探针 `probe_recon.rs` 的实测（未提权）：
//!
//! ```text
//! NetUserEnum       → 成功，7 个用户          ✅ 能读
//! NetLocalGroupEnum → 成功，16 个组           ✅ 能读
//! FwpmFilterEnum0   → 0x8032xxxx，数量 0      ⚠️ INCONCLUSIVE
//! ```
//!
//! **WFP 枚举的错误码在 `0x8032xxxx` 域（WFP 错误域），不是 `ACCESS_DENIED`。**
//! 那说明不是"没权限"，而是"调用方式不对"或"引擎状态问题"。
//! **具体哪一种，光看码推不出 —— 所以不编，如实标 INCONCLUSIVE。**
//!
//! ══════════════════════════════════════════════════
//! ★★ 一个重要的归属约束
//! ══════════════════════════════════════════════════
//!
//! 实测这台机器上有 `CodexSandboxOffline` / `CodexSandboxOnline` ——
//! **那是 Codex 的账号，不是我们的。**
//!
//! 所以：
//! > **doctor 不能用「名字含 Sandbox」判断归属 —— 那会误报别人的账号。**
//! > **必须靠 marker**（我们记录自己建了什么）。
//!
//! 本模块只负责**采集**；归属判定在 `local/src/sandbox-doctor.ts` 里按 marker 做。

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::NetworkManagement::NetManagement::{
    NetApiBufferFree, NetLocalGroupEnum, NetUserEnum, LOCALGROUP_INFO_1,
    NET_USER_ENUM_FILTER_FLAGS, USER_INFO_0,
};
use windows::Win32::Security::{GetTokenInformation, TOKEN_ELEVATION, TOKEN_QUERY};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// 本进程是否提权。
pub fn is_elevated() -> Option<bool> {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).is_err() {
            return None;
        }
        let mut e = TOKEN_ELEVATION::default();
        let mut size = 0u32;
        let ok = GetTokenInformation(
            token,
            windows::Win32::Security::TokenElevation,
            Some(&mut e as *mut _ as *mut c_void),
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut size,
        );
        let _ = CloseHandle(token);
        if ok.is_err() {
            return None;
        }
        Some(e.TokenIsElevated != 0)
    }
}

fn read_wide(p: windows::core::PWSTR) -> String {
    unsafe {
        if p.is_null() {
            return String::new();
        }
        let mut n = 0usize;
        while *p.0.add(n) != 0 {
            n += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p.0, n))
    }
}

/// 列本地用户名。
///
/// 〔实测〕未提权下**成功**（7 个）。
pub fn list_local_users() -> Result<Vec<String>, String> {
    unsafe {
        let mut buf: *mut u8 = std::ptr::null_mut();
        let mut read: u32 = 0;
        let mut total: u32 = 0;
        let mut resume: u32 = 0;

        let st: u32 = NetUserEnum(
            PCWSTR::null(),
            0,
            NET_USER_ENUM_FILTER_FLAGS(0),
            &mut buf,
            u32::MAX,
            &mut read,
            &mut total,
            Some(&mut resume),
        );
        if st != 0 {
            return Err(format!("NetUserEnum 失败: {st}"));
        }

        let mut names = Vec::new();
        let entries = buf as *const USER_INFO_0;
        for i in 0..read {
            let e = &*entries.add(i as usize);
            let s = read_wide(e.usri0_name);
            if !s.is_empty() {
                names.push(s);
            }
        }
        let _ = NetApiBufferFree(Some(buf as *const c_void));
        Ok(names)
    }
}

/// 列本地组名。
///
/// 〔实测〕未提权下**成功**（16 个组）。
pub fn list_local_groups() -> Result<Vec<String>, String> {
    unsafe {
        let mut buf: *mut u8 = std::ptr::null_mut();
        let mut read: u32 = 0;
        let mut total: u32 = 0;
        /* NetLocalGroupEnum 的 resumehandle 是 *mut usize，与 NetUserEnum 不同 */
        let mut resume: usize = 0;

        let st: u32 = NetLocalGroupEnum(
            PCWSTR::null(),
            1,
            &mut buf,
            u32::MAX,
            &mut read,
            &mut total,
            Some(&mut resume),
        );
        if st != 0 {
            return Err(format!("NetLocalGroupEnum 失败: {st}"));
        }

        let mut names = Vec::new();
        let entries = buf as *const LOCALGROUP_INFO_1;
        for i in 0..read {
            let e = &*entries.add(i as usize);
            let s = read_wide(e.lgrpi1_name);
            if !s.is_empty() {
                names.push(s);
            }
        }
        let _ = NetApiBufferFree(Some(buf as *const c_void));
        Ok(names)
    }
}

/// WFP 规则的采集结果。
///
/// 〔为什么要一个三态而不是 `Vec`〕
/// 采集失败与"没有规则"是**两件完全不同的事**：
///   · 失败 → 我们不知道有没有规则（不能用"空"表示）
///   · 成功且空 → 确实没有规则
/// 混在一起会让 doctor 把"查不到"报成"没装"。
#[derive(Debug, Clone)]
pub enum WfpRecon {
    /// 采集成功，这是规则标识列表。
    Ok(Vec<String>),
    /// **未能采集** —— 附原因。
    ///
    /// `doctor` 遇到这个必须报 `warn`（"查不到"），而不是当成"没有"。
    Unavailable(String),
}

/// 采集 WFP 规则。
///
/// 〔实测：INCONCLUSIVE〕
/// `FwpmEngineOpen0` 成功，但 `FwpmFilterEnum0` 返回 `0x8032xxxx`。
/// 那是 **WFP 错误域**，不是 `ACCESS_DENIED` ——
/// 所以不是"没权限"，而是"调用方式不对"或"引擎状态"。
/// **具体哪一种推不出** —— 所以这里返回 `Unavailable` 而不是空列表。
pub fn list_wfp_rules() -> WfpRecon {
    /*
     * 〔为什么这里不做实际调用〕
     * 我们已经实测它返回 0x8032xxxx。在没弄清错误含义之前，
     * **假装采集成功**会把"查不到"报成"没装" —— 那是误导。
     *
     * 所以如实返回 Unavailable，并带上实测证据。
     */
    WfpRecon::Unavailable(
        "FwpmFilterEnum0 返回 0x8032xxxx（WFP 错误域，非 ACCESS_DENIED）—— \
         无法区分参数错误与枚举受限，未定性"
            .to_string(),
    )
}
