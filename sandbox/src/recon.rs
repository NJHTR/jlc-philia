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
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WfpRecon {
    /// 采集成功，这是规则标识列表。
    Ok(Vec<String>),
    /// **未能采集** —— 附原因。
    ///
    /// `doctor` 遇到这个必须报 `warn`（"查不到"），而不是当成"没有"。
    Unavailable(String),
}

impl WfpRecon {
    /// ★★★★★ 是否是「真的没有规则」（而不是「查不到」）。
    ///
    /// 〔★★★★★ 为什么必须区分（doctor 的核心判据）〕
    /// · **查不到** -> doctor 必须报 `warn`（信息缺失）
    /// · **确实没有** -> doctor 报 `ok`（环境干净）
    /// 若把两者混在一起 -> **doctor 把「查不到」报成「没装」** ->
    /// 用户以为没问题，实际**根本没验证过**。
    ///
    /// 〔★★★ 本函数是**纯逻辑**（不碰 Win32）-> 完全可测。
    ///   本项目第 8 次用「把不可观测的逻辑抽成可测纯函数」。〕
    pub fn is_confirmed_empty(&self) -> bool {
        matches!(self, Self::Ok(v) if v.is_empty())
    }

    /// ★★★★ 是否「查不到」（doctor 必须 warn）。
    pub fn is_unavailable(&self) -> bool {
        matches!(self, Self::Unavailable(_))
    }

    /// ★★★ 规则数量（`Unavailable` -> `None`，**不是 0**）。
    ///
    /// 〔★★★★ 为什么不是 0〕
    /// 返回 0 会让调用方以为「有 0 条规则」-> 与「查不到」混淆。
    pub fn rule_count(&self) -> Option<usize> {
        match self {
            Self::Ok(v) => Some(v.len()),
            Self::Unavailable(_) => None,
        }
    }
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

/* ----------------------------------------------------------------
 * 测试（第 87 项：本文件此前**零单测**，194 行无覆盖）
 * ---------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    /* ──────────────────────────────────────────────────────────
     * WfpRecon 三态区分（纯逻辑）
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn confirmed_empty_only_for_ok_with_no_rules() {
        /*
         * ★★★★★ 只有「采集成功且列表为空」才算「确实没有」。
         *
         * 〔★★★★ 若 `Unavailable` 也被判成「确实没有」〕
         * doctor 会把「查不到」报成「没装」->
         * 用户以为网络隔离已配置，实际**根本没验证过**。
         */
        assert!(
            WfpRecon::Ok(vec![]).is_confirmed_empty(),
            "★★★★ 成功且空 -> 确实没有"
        );

        assert!(
            !WfpRecon::Ok(vec!["f1".to_string()]).is_confirmed_empty(),
            "★★★ 成功且有规则 -> 不是空"
        );

        assert!(
            !WfpRecon::Unavailable("x".to_string()).is_confirmed_empty(),
            "★★★★★ 查不到 -> **绝不能**算「确实没有」"
        );
    }

    #[test]
    fn unavailable_is_flagged_for_doctor_warn() {
        /*
         * ★★★★ `Unavailable` 必须能被识别出来（doctor 要报 warn）。
         *
         * 〔★★★★ 若识别不出来〕doctor 无法区分「查不到」与「没有」->
         * 两个状态在输出上等价 -> **信息丢失**。
         */
        assert!(WfpRecon::Unavailable("x".to_string()).is_unavailable());
        assert!(!WfpRecon::Ok(vec![]).is_unavailable());
        assert!(!WfpRecon::Ok(vec!["f".to_string()]).is_unavailable());
    }

    #[test]
    fn rule_count_is_none_when_unavailable() {
        /*
         * ★★★★ `Unavailable` 的 `rule_count` 必须是 `None`，**不是 0**。
         *
         * 〔★★★★ 为什么〕返回 0 会让调用方以为「有 0 条规则」->
         * 与「查不到」混淆 -> 同上面的问题。
         */
        assert_eq!(WfpRecon::Ok(vec![]).rule_count(), Some(0));
        assert_eq!(WfpRecon::Ok(vec!["a".to_string(), "b".to_string()]).rule_count(), Some(2));
        assert_eq!(
            WfpRecon::Unavailable("x".to_string()).rule_count(),
            None,
            "★★★★★ 查不到 -> None（不是 0）"
        );
    }

    #[test]
    fn three_states_are_mutually_exclusive() {
        /*
         * ★★★★★ 三个状态两两互斥 —— 这是 doctor 输出正确性的基础。
         *
         * 〔★★★★ 状态〕
         * ①确实没有（Ok 且空）②有规则（Ok 且非空）③查不到（Unavailable）
         */
        let empty = WfpRecon::Ok(vec![]);
        let has = WfpRecon::Ok(vec!["f".to_string()]);
        let unk = WfpRecon::Unavailable("e".to_string());

        /* ①确实没有 */
        assert!(empty.is_confirmed_empty() && !empty.is_unavailable());
        assert_eq!(empty.rule_count(), Some(0));

        /* ②有规则 */
        assert!(!has.is_confirmed_empty() && !has.is_unavailable());
        assert_eq!(has.rule_count(), Some(1));

        /* ③查不到 */
        assert!(!unk.is_confirmed_empty() && unk.is_unavailable());
        assert_eq!(unk.rule_count(), None);
    }

    #[test]
    fn list_wfp_rules_is_honest_about_unknown() {
        /*
         * ★★★★★ 真实调用：当前实现**如实返回** `Unavailable`（不假装成功）。
         *
         * 〔★★★★ 为什么这条测试重要〕
         * 源码注释说「FwpmFilterEnum0 返回 0x8032xxxx（WFP 错误域，非 ACCESS_DENIED）——
         * 无法区分参数错误与枚举受限，未定性」。
         * → 若有人改成 `Ok(vec![])`（假装采集成功）-> doctor 会报「没规则」->
         *   **把「查不到」变成「没装」** -> 误导。
         * **→ 这条断言把「如实报告」固化下来。**
         */
        let r = list_wfp_rules();
        assert!(
            r.is_unavailable(),
            "★★★★★ 未定性时必须如实报 Unavailable，不能假装成功: {r:?}"
        );
        assert!(
            !r.is_confirmed_empty(),
            "★★★★★ 查不到绝不能报成「确实没有规则」"
        );

        /* 原因里必须带上实测证据（错误码域） */
        match r {
            WfpRecon::Unavailable(msg) => {
                assert!(!msg.is_empty(), "★★★ 应附原因");
                assert!(
                    msg.contains("0x8032") || msg.contains("未定性"),
                    "★★★★ 原因应含实测证据: {msg}"
                );
            }
            _ => panic!("应为 Unavailable"),
        }
    }

    #[test]
    fn wfp_recon_partial_eq_works() {
        /* ★★ 相等性（供测试与日志比对）。 */
        assert_eq!(WfpRecon::Ok(vec![]), WfpRecon::Ok(vec![]));
        assert_ne!(
            WfpRecon::Ok(vec![]),
            WfpRecon::Unavailable("x".to_string()),
            "★★★ 空列表 ≠ 查不到"
        );
        assert_ne!(
            WfpRecon::Unavailable("a".to_string()),
            WfpRecon::Unavailable("b".to_string()),
            "★★ 不同原因不相等"
        );
    }
}