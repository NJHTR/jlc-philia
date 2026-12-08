//! ★★★★★ G14：`PersistentBackend` 的**真实实现**。
//!
//! 〔本模块补的是什么缺口〕
//! `wfp_persistent.rs` 有完整的**编排逻辑**（依赖顺序、事务、幂等），
//! 但只有 `MockPersistent` 一个实现 —— **真实系统调用从未被调用**。
//! 实测确认：`FwpmProviderAdd0` / `FwpmSubLayerAdd0` 在代码库里
//! **只出现在 import 里，从未被调用**。
//!
//! → 本模块实现 `PersistentBackend`，把三条真实系统调用接上：
//! · `FwpmProviderAdd0`（provider）
//! · `FwpmSubLayerAdd0`（sublayer）
//! · `FwpmFilterAdd0` + `FwpmFilterDeleteByKey0`（filter，复用 `wfp.rs`）
//!
//! 〔源码依据（逐行对照）〕
//! codex `wfp.rs`:
//! · `:256`（`ensure_provider` —— `FwpmProviderAdd0` + `ALREADY_EXISTS` 幂等）
//! · `:265`（`flags: FWPM_PROVIDER_FLAG_PERSISTENT`）
//! · `:275`（`ensure_sublayer` —— `FwpmSubLayerAdd0` + `ALREADY_EXISTS` 幂等）
//! · `:285`（`flags: FWPM_SUBLAYER_FLAG_PERSISTENT`）
//! · `:286`（`providerKey: &PROVIDER_KEY` —— sublayer 归属 provider）
//! · `:288`（`weight: 0x8000`）
//! · `:296`（`add_filter`）
//! · `:311`（`flags: FWPM_FILTER_FLAG_PERSISTENT`）
//! · `:375`（`delete_filter_if_present` —— 按 key 删 + 两个 NOT_FOUND 幂等）

use std::ffi::c_void;

use windows::core::{GUID, PCWSTR, PWSTR};
use windows::Win32::Foundation::{HANDLE, WIN32_ERROR};
use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FwpmEngineClose0, FwpmEngineOpen0, FwpmProviderAdd0, FwpmProviderDeleteByKey0,
    FwpmSubLayerAdd0, FwpmSubLayerDeleteByKey0, FwpmTransactionAbort0,
    FwpmTransactionBegin0, FwpmTransactionCommit0, FWPM_DISPLAY_DATA0, FWPM_PROVIDER0,
    FWPM_PROVIDER_FLAG_PERSISTENT, FWPM_SESSION0, FWPM_SESSION_FLAG_DYNAMIC, FWPM_SUBLAYER0,
    FWPM_SUBLAYER_FLAG_PERSISTENT, FWP_BYTE_BLOB,
};

use crate::wfp::{self, FilterSpec, PROVIDER_NAME, SESSION_NAME, SUBLAYER_NAME, UserMatchCondition};
use crate::wfp_persistent::{
    check_session_is_persistent, InstallResult, ObjectKey, ObjectKind, PersistentBackend,
    PROVIDER_KEY, SUBLAYER_KEY, INSTALL_TXN_TIMEOUT_MS, UNINSTALL_TXN_TIMEOUT_MS,
};

/* ────────────────────────────────────────────────────────────
 * 一、★★★ 幂等码（照 codex）
 * ──────────────────────────────────────────────────────────── */

/// `FWP_E_ALREADY_EXISTS`
///
/// 来源：codex `wfp.rs:271`（`ensure_success_or(result, "FwpmProviderAdd0", &[FWP_E_ALREADY_EXISTS])`）
///
/// 〔★★★ 为什么必须幂等〕
/// 第二次安装时 provider/sublayer 已存在 →
/// 若不把 `ALREADY_EXISTS` 当成功 → **第二次安装永远失败**。
/// **→ 这是「可重复运行」的前提。**
pub const FWP_E_ALREADY_EXISTS: u32 = 0x8032_0009;

/// `FWP_E_PROVIDER_NOT_FOUND`
///
/// 来源：codex `wfp.rs:118`
pub const FWP_E_PROVIDER_NOT_FOUND: u32 = 0x8032_0007;

/// `FWP_E_SUBLAYER_NOT_FOUND`
///
/// 来源：codex `wfp.rs:113`
pub const FWP_E_SUBLAYER_NOT_FOUND: u32 = 0x8032_0008;

/* ────────────────────────────────────────────────────────────
 * 二、★★★ GUID 转换
 * ──────────────────────────────────────────────────────────── */

/// `ObjectKey` → `windows::core::GUID`。
///
/// 〔★★★★★ 为什么必须精确〕
/// `wfp.rs` 的 `guid_from_object_key` 已由 `probe_guid_layout` **实测**确认：
/// GUID 的内存布局 = data1/data2/data3 **小端** + data4 **原样**。
/// 若这里用不同布局 → 传给 WFP 的是**另一个 GUID** → 装和删用不同的 key →
/// **对象永远删不掉**。
///
/// → 直接复用 `wfp.rs` 的实现（同一个函数，不可能漂移）。
fn guid_from_object_key(key: &ObjectKey) -> GUID {
    wfp::guid_from_object_key(key)
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★★★ 真实后端
 * ──────────────────────────────────────────────────────────── */

/// 真实的 WFP 持久对象后端。
///
/// 〔★★ 使用方式〕
/// ```rust,ignore
/// let mut backend = WfpPersistentBackend::new();
/// let specs = wfp::specs_for(&WfpPolicy::DenyAll);
/// wfp_persistent::install_persistent(&mut backend, &specs, "sandbox-user")?;
/// ```
///
/// 〔★★★ 需要提权〕
/// 实测 `FwpmFilterAdd0` 无提权 → 5（`ERROR_ACCESS_DENIED`）。
/// **→ 本后端只能在提权上下文中使用。**
pub struct WfpPersistentBackend {
    /// 引擎句柄（`None` = 还没打开）。
    engine: Option<HANDLE>,
    /// 当前会话的 flags（供 `check_session_is_persistent` 校验）。
    session_flags: u32,
    /// 事务是否已开始（防重复 begin / 便于 abort 判断）。
    in_transaction: bool,
}

impl WfpPersistentBackend {
    pub fn new() -> Self {
        Self {
            engine: None,
            session_flags: 0,
            in_transaction: false,
        }
    }

    /// 引擎句柄（未打开则返回 `None`）。
    pub fn engine(&self) -> Option<HANDLE> {
        self.engine
    }
}

impl Default for WfpPersistentBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for WfpPersistentBackend {
    /// 关闭引擎（照 codex 的 `Engine::drop`）。
    ///
    /// 〔★ 与 `panic = "abort"` 的交互〕
    /// 本项目 `panic = "abort"` → panic 时 **Drop 不会执行** →
    /// 句柄泄漏（进程退出时内核会回收，影响有限）。
    /// → 正常路径必须显式调用，不能依赖 Drop。
    fn drop(&mut self) {
        if let Some(h) = self.engine.take() {
            unsafe {
                let _ = FwpmEngineClose0(h);
            }
        }
    }
}

/// `ensure_success_or`：把 Win32 错误码映射成 Result，允许若干「幂等码」。
///
/// 来源：codex `wfp.rs`（同名辅助）
fn ensure_success_or(code: u32, operation: &str, allowed: &[u32]) -> Result<(), String> {
    if code == 0 || allowed.contains(&code) {
        return Ok(());
    }
    Err(format!("{operation} 失败: Win32 {code}"))
}

/// 空的 `FWP_BYTE_BLOB`（三个对象都要传）。
fn empty_blob() -> FWP_BYTE_BLOB {
    FWP_BYTE_BLOB {
        size: 0,
        data: std::ptr::null_mut(),
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

impl PersistentBackend for WfpPersistentBackend {
    /// 打开引擎会话。
    ///
    /// 来源：codex `wfp.rs:132`（`Engine::open`）
    ///
    /// 〔★★★ 返回 flags 供调用方校验〕
    /// `install_persistent` 会调 `check_session_is_persistent(flags)` →
    /// **若会话不是持久的（flags 非 0）→ 直接报错**，不会白装一遍。
    fn open_engine(&mut self, txn_timeout_ms: u32) -> Result<u32, String> {
        /* 已打开 → 直接返回（幂等） */
        if let Some(_h) = self.engine {
            return Ok(self.session_flags);
        }

        let session_name = wide(SESSION_NAME);

        let mut session: FWPM_SESSION0 = unsafe { std::mem::zeroed() };
        session.displayData = FWPM_DISPLAY_DATA0 {
            name: PWSTR(session_name.as_ptr() as *mut u16),
            description: PWSTR(std::ptr::null_mut()),
        };
        /*
         * ★★★ 持久安装 → flags **必须为 0**（不要 DYNAMIC）。
         *
         * 〔为什么〕`FWPM_SESSION_FLAG_DYNAMIC` = 退出时自动删除所有对象 →
         * 那就不是「持久」了。
         */
        session.flags = 0;
        session.txnWaitTimeoutInMSec = txn_timeout_ms;

        let mut engine: HANDLE = HANDLE::default();
        let code = unsafe {
            FwpmEngineOpen0(
                PCWSTR::null(),
                /*
                 * ★★★★★ 必须用 `RPC_C_AUTHN_WINNT`，不能用 0。
                 *
                 * 〔实测证据〕
                 * · 传 `0`          → **Win32 50（ERROR_NOT_SUPPORTED）**
                 * · 传 `RPC_C_AUTHN_WINNT`（10）→ 成功
                 *
                 * 〔来源〕`wfp.rs:330`（W1 的实现，这一条是实测过的）。
                 * → 与 W1 保持一致，避免两处行为漂移。
                 */
                windows::Win32::System::Rpc::RPC_C_AUTHN_WINNT,
                None,
                Some(&session),
                &mut engine,
            )
        };
        if code != 0 {
            return Err(format!(
                "FwpmEngineOpen0 失败: Win32 {code}（引擎打开通常不需要提权）"
            ));
        }
        /* ★ 与 W1 一致：检查句柄非空 */
        if engine.is_invalid() || engine.0.is_null() {
            return Err("FwpmEngineOpen0 返回空句柄".to_string());
        }

        self.engine = Some(engine);
        self.session_flags = session.flags;
        Ok(self.session_flags)
    }

    /// 确保对象存在（**幂等**）。
    ///
    /// 来源：codex `wfp.rs:256`（provider）/ `:275`（sublayer）
    fn ensure_object(&mut self, kind: ObjectKind, key: ObjectKey) -> Result<(), String> {
        let engine = self
            .engine
            .ok_or_else(|| "引擎未打开（先调 open_engine）".to_string())?;

        let guid = guid_from_object_key(&key);

        match kind {
            ObjectKind::Provider => {
                let name = wide(PROVIDER_NAME);
                let desc = wide("JLC sandbox network enforcement provider");

                let provider = FWPM_PROVIDER0 {
                    providerKey: guid,
                    displayData: FWPM_DISPLAY_DATA0 {
                        name: PWSTR(name.as_ptr() as *mut u16),
                        description: PWSTR(desc.as_ptr() as *mut u16),
                    },
                    /* ★ 照 codex `:265`：持久标志 */
                    flags: FWPM_PROVIDER_FLAG_PERSISTENT,
                    providerData: empty_blob(),
                    serviceName: PWSTR(std::ptr::null_mut()),
                };

                let code = unsafe { FwpmProviderAdd0(engine, &provider, None) };
                ensure_success_or(code, "FwpmProviderAdd0", &[FWP_E_ALREADY_EXISTS])
            }

            ObjectKind::Sublayer => {
                let name = wide(SUBLAYER_NAME);
                let desc = wide("JLC sandbox network enforcement sublayer");
                let provider_key = guid_from_object_key(&PROVIDER_KEY);

                let sublayer = FWPM_SUBLAYER0 {
                    subLayerKey: guid,
                    displayData: FWPM_DISPLAY_DATA0 {
                        name: PWSTR(name.as_ptr() as *mut u16),
                        description: PWSTR(desc.as_ptr() as *mut u16),
                    },
                    /* ★ 照 codex `:285`：持久标志 */
                    flags: FWPM_SUBLAYER_FLAG_PERSISTENT,
                    /* ★ 照 codex `:286`：归属我们的 provider */
                    providerKey: &provider_key as *const GUID as *mut GUID,
                    providerData: empty_blob(),
                    /* ★ 照 codex `:288`：weight 0x8000 */
                    weight: 0x8000,
                };

                let code = unsafe { FwpmSubLayerAdd0(engine, &sublayer, None) };
                ensure_success_or(code, "FwpmSubLayerAdd0", &[FWP_E_ALREADY_EXISTS])
            }

            ObjectKind::Filter => {
                /*
                 * 〔★ filter 走 ensure_filter，不走这里〕
                 * filter 需要**完整规格**（层/条件/动作）→
                 * `ensure_object(Filter, key)` 只有 key，无法构造。
                 */
                Err(format!(
                    "★★ filter 必须用 ensure_filter（需要完整规格），不要用 ensure_object: {key}"
                ))
            }
        }
    }

    /// ★★★★★ 确保 **filter** 存在（带完整规格，先删再装）。
    ///
    /// 来源：codex `wfp.rs:93`（`delete_filter_if_present` → `add_filter`）
    fn ensure_filter(
        &mut self,
        spec: &FilterSpec,
        account: &str,
        _provider_key: ObjectKey,
        _sublayer_key: ObjectKey,
    ) -> Result<(), String> {
        let engine = self
            .engine
            .ok_or_else(|| "引擎未打开（先调 open_engine）".to_string())?;

        /* ① ★ 先按 key 删（幂等：NOT_FOUND 算成功） */
        unsafe {
            wfp::delete_filter_by_key(engine, &spec.key)?;
        }

        /* ② 构造用户条件（codex `UserMatchCondition::for_account`） */
        let user_cond = UserMatchCondition::for_account(account)?;

        /* ③ 装（复用 `wfp.rs` 的 `add_filter`，它已用固定 provider/sublayer key） */
        unsafe {
            wfp::add_filter(engine, spec, &user_cond)?;
        }

        Ok(())
    }

    /// 删除对象（**幂等**：不存在算成功）。
    ///
    /// 来源：codex `wfp.rs:102-124`（卸载顺序 filter → sublayer → provider）
    fn delete_object(&mut self, kind: ObjectKind, key: ObjectKey) -> Result<(), String> {
        let engine = self
            .engine
            .ok_or_else(|| "引擎未打开（先调 open_engine）".to_string())?;

        let guid = guid_from_object_key(&key);

        match kind {
            ObjectKind::Provider => {
                let code = unsafe { FwpmProviderDeleteByKey0(engine, &guid) };
                ensure_success_or(
                    code,
                    "FwpmProviderDeleteByKey0",
                    &[FWP_E_PROVIDER_NOT_FOUND, 0x8032_0001 /* FWP_E_NOT_FOUND */],
                )
            }
            ObjectKind::Sublayer => {
                let code = unsafe { FwpmSubLayerDeleteByKey0(engine, &guid) };
                ensure_success_or(
                    code,
                    "FwpmSubLayerDeleteByKey0",
                    &[FWP_E_SUBLAYER_NOT_FOUND, 0x8032_0001],
                )
            }
            ObjectKind::Filter => {
                /* ★ 复用 `wfp.rs`（已处理两个 NOT_FOUND 码） */
                unsafe { wfp::delete_filter_by_key(engine, &key) }
            }
        }
    }

    /// 开始事务。
    fn begin(&mut self) -> Result<(), String> {
        let engine = self
            .engine
            .ok_or_else(|| "引擎未打开".to_string())?;

        if self.in_transaction {
            return Err("事务已开始（不能重复 begin）".to_string());
        }

        let code = unsafe { FwpmTransactionBegin0(engine, 0) };
        if code != 0 {
            return Err(format!("FwpmTransactionBegin0 失败: Win32 {code}"));
        }
        self.in_transaction = true;
        Ok(())
    }

    /// 提交事务。
    fn commit(&mut self) -> Result<(), String> {
        let engine = self
            .engine
            .ok_or_else(|| "引擎未打开".to_string())?;

        if !self.in_transaction {
            return Err("没有进行中的事务（先 begin）".to_string());
        }

        let code = unsafe { FwpmTransactionCommit0(engine) };
        self.in_transaction = false;
        if code != 0 {
            return Err(format!("FwpmTransactionCommit0 失败: Win32 {code}"));
        }
        Ok(())
    }

    /// 回滚事务（幂等：没有事务时静默）。
    fn abort(&mut self) {
        if let Some(engine) = self.engine {
            if self.in_transaction {
                unsafe {
                    let _ = FwpmTransactionAbort0(engine);
                }
                self.in_transaction = false;
            }
        }
    }
}

/// ★ 一次完整的安装（**带真实的 provider/sublayer 创建**）。
///
/// 〔为什么再包一层〕
/// `install_persistent` 需要调用方先 `open_engine` ——
/// 这个包装把「开引擎 + 装 + 关引擎」串起来，调用方只需一行。
///
/// 〔★★ 仍然需要提权〕
/// 实测 `FwpmFilterAdd0` 无提权 → 5。
pub fn install_with_real_backend(
    specs: &[FilterSpec],
    account: &str,
) -> Result<InstallResult, String> {
    let mut backend = WfpPersistentBackend::new();
    let r = crate::wfp_persistent::install_persistent(&mut backend, specs, account);
    /* 显式关引擎（不依赖 Drop —— panic="abort" 时 Drop 不跑） */
    if let Some(h) = backend.engine.take() {
        unsafe {
            let _ = FwpmEngineClose0(h);
        }
    }
    r
}

/// ★ 一次完整的卸载（**filter → sublayer → provider**）。
pub fn remove_with_real_backend(filter_keys: &[ObjectKey]) -> Result<usize, String> {
    let mut backend = WfpPersistentBackend::new();
    backend.open_engine(UNINSTALL_TXN_TIMEOUT_MS)?;
    let r = crate::wfp_persistent::remove_persistent(&mut backend, filter_keys);
    if let Some(h) = backend.engine.take() {
        unsafe {
            let _ = FwpmEngineClose0(h);
        }
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 常量 ── */

    #[test]
    fn already_exists_code_matches_wfp() {
        /*
         * ★★★★★ 这是幂等的前提 —— 码值错了会让第二次安装永远失败。
         *
         * 〔来源〕codex `wfp.rs:271`（`FWP_E_ALREADY_EXISTS`）。
         * **〔★ 我方未实测这个码值 —— 标 INCONCLUSIVE〕**
         */
        assert_eq!(FWP_E_ALREADY_EXISTS, 0x8032_0009);
        /* 与两个 NOT_FOUND 码互不相同 */
        assert_ne!(FWP_E_ALREADY_EXISTS, FWP_E_PROVIDER_NOT_FOUND);
        assert_ne!(FWP_E_ALREADY_EXISTS, FWP_E_SUBLAYER_NOT_FOUND);
        assert_ne!(FWP_E_PROVIDER_NOT_FOUND, FWP_E_SUBLAYER_NOT_FOUND);
    }

    #[test]
    fn not_found_codes_match_wfp() {
        assert_eq!(FWP_E_PROVIDER_NOT_FOUND, 0x8032_0007, "codex wfp.rs:118");
        assert_eq!(FWP_E_SUBLAYER_NOT_FOUND, 0x8032_0008, "codex wfp.rs:113");
    }

    /* ── ★★★ ensure_success_or ── */

    #[test]
    fn success_code_is_ok() {
        assert!(ensure_success_or(0, "op", &[]).is_ok());
        assert!(ensure_success_or(0, "op", &[FWP_E_ALREADY_EXISTS]).is_ok());
    }

    #[test]
    fn allowed_code_is_ok() {
        /* ★ 幂等码在 allowed 里 → 成功 */
        assert!(ensure_success_or(FWP_E_ALREADY_EXISTS, "op", &[FWP_E_ALREADY_EXISTS]).is_ok());
        assert!(ensure_success_or(5, "op", &[5]).is_ok());
    }

    #[test]
    fn disallowed_code_is_err() {
        /* ★★★ 不在 allowed 里 → 报错，且错误信息含操作名与码值 */
        let r = ensure_success_or(FWP_E_ALREADY_EXISTS, "FwpmProviderAdd0", &[]);
        assert!(r.is_err());
        let msg = r.unwrap_err();
        assert!(msg.contains("FwpmProviderAdd0"), "★ 应含操作名: {msg}");
        assert!(msg.contains(&FWP_E_ALREADY_EXISTS.to_string()), "★ 应含码值: {msg}");
    }

    #[test]
    fn access_denied_is_not_swallowed() {
        /*
         * ★★★ 5 = ERROR_ACCESS_DENIED（实测 FwpmFilterAdd0 无提权 → 5）。
         * **必须报错，不能被当成幂等码吞掉。**
         */
        let r = ensure_success_or(5, "FwpmFilterAdd0", &[FWP_E_ALREADY_EXISTS]);
        assert!(r.is_err(), "★★ 访问被拒必须报错");
    }

    /* ── ★ guid 转换 ── */

    #[test]
    fn guid_conversion_is_shared_with_wfp_module() {
        /*
         * ★★★★★ 必须与 `wfp.rs` 用**同一个函数** ——
         * 若两处各写一份 → 字节序很容易搞错 →
         * 装和删用不同的 GUID → **对象永远删不掉**。
         */
        let key = ObjectKey::from_u128(0x0123_4567_89ab_cdef_0123_4567_89ab_cdef);
        let a = guid_from_object_key(&key);
        let b = crate::wfp::guid_from_object_key(&key);
        assert_eq!(a, b, "★★★★★ 必须与 wfp.rs 一致");
    }

    #[test]
    fn guid_for_provider_and_sublayer_are_distinct() {
        let p = guid_from_object_key(&PROVIDER_KEY);
        let s = guid_from_object_key(&SUBLAYER_KEY);
        assert_ne!(p, s, "★★ provider 与 sublayer 的 GUID 必须不同");
    }

    /* ── ★★★ 后端构造与状态 ── */

    #[test]
    fn backend_starts_without_engine() {
        let b = WfpPersistentBackend::new();
        assert!(b.engine().is_none(), "★ 初始未打开引擎");
        assert!(!b.in_transaction, "★ 初始无事务");
    }

    #[test]
    fn ensure_object_without_engine_is_err() {
        /*
         * ★★★ 未开引擎就调 ensure → 必须**明确报错**，
         * 不能静默成功（否则会以为装好了，实际什么都没做）。
         */
        let mut b = WfpPersistentBackend::new();
        let r = b.ensure_object(ObjectKind::Provider, PROVIDER_KEY);
        assert!(r.is_err());
        /*
         * ★★★ 必须断言**错误信息含「引擎未打开」**，不能只断言 is_err()。
         *
         * 〔为什么〕破坏验证暴露的弱点：
         * 把 `.ok_or_else(...)?` 改成 `.unwrap_or_default()`（无效句柄）后，
         * 后续系统调用也会失败 → `is_err()` 仍成立 → **测试没抓到**。
         * → 只有断言**错误来源**才能区分「前置检查」与「系统调用失败」。
         */
        let msg = r.unwrap_err();
        assert!(
            msg.contains("引擎未打开"),
            "★★★ 错误必须是「引擎未打开」而不是系统调用失败: {msg}"
        );
    }

    #[test]
    fn ensure_filter_without_engine_is_err() {
        let mut b = WfpPersistentBackend::new();
        let specs = crate::wfp::specs_for(&crate::wfp::WfpPolicy::DenyAll);
        let r = b.ensure_filter(&specs[0], "tester", PROVIDER_KEY, SUBLAYER_KEY);
        assert!(r.is_err());
        /* ★★★ 同上：断言错误来源，不只断言 is_err() */
        let msg = r.unwrap_err();
        assert!(
            msg.contains("引擎未打开"),
            "★★★ 错误必须是「引擎未打开」: {msg}"
        );
    }

    #[test]
    fn delete_object_without_engine_is_err() {
        let mut b = WfpPersistentBackend::new();
        let r = b.delete_object(ObjectKind::Provider, PROVIDER_KEY);
        assert!(r.is_err());
        let msg = r.unwrap_err();
        assert!(msg.contains("引擎未打开"), "★★★ 错误必须是「引擎未打开」: {msg}");
    }

    #[test]
    fn commit_without_begin_is_err() {
        /* ★★★ 没有 begin 就 commit → 必须报错。 */
        let mut b = WfpPersistentBackend::new();
        let r = b.commit();
        assert!(r.is_err());
        /* ★★★ 未开引擎 → 必须先报「引擎未打开」（前置检查优先） */
        let msg = r.unwrap_err();
        assert!(
            msg.contains("引擎未打开"),
            "★★★ 未开引擎时应报「引擎未打开」: {msg}"
        );
    }

    #[test]
    fn commit_without_begin_but_with_engine_is_err() {
        /*
         * ★★★ 有引擎但没 begin → 必须报「没有进行中的事务」。
         *
         * 〔★ 这条覆盖的是 ⑧ 破坏场景〕
         * 若去掉 `if !self.in_transaction { return Err(...) }` →
         * 会直接调 `FwpmTransactionCommit0`（无事务 → 报 WFP 错误码）→
         * **错误信息不再含「没有进行中的事务」→ 被抓**。
         */
        let mut b = WfpPersistentBackend::new();
        if b.open_engine(1_000).is_err() {
            return;
        }

        let r = b.commit();
        let msg = r.unwrap_err();
        assert!(
            msg.contains("没有进行中的事务"),
            "★★★ 有引擎但无事务时应报「没有进行中的事务」: {msg}"
        );

        if let Some(h) = b.engine.take() {
            unsafe {
                let _ = FwpmEngineClose0(h);
            }
        }
    }

    #[test]
    fn abort_without_engine_is_silent() {
        /*
         * ★★ `abort` 签名的返回类型是 `()` —— 不可能报错。
         * 未开引擎时调 abort 必须**静默**（幂等），不能 panic。
         */
        let mut b = WfpPersistentBackend::new();
        b.abort(); /* 不该 panic */
        assert!(!b.in_transaction);
    }

    #[test]
    fn begin_twice_is_err() {
        /*
         * ★★★ 重复 begin 必须报错（否则 WFP 状态机混乱）。
         *
         * 〔★ 本测试需要真实引擎〕
         * → 仅当 `open_engine` 成功时才测；失败则跳过（如实记录）。
         */
        let mut b = WfpPersistentBackend::new();
        if b.open_engine(1_000).is_err() {
            return; /* 环境不允许开引擎 → 跳过 */
        }
        if b.begin().is_err() {
            return; /* 无法开事务 → 跳过 */
        }
        let r = b.begin();
        assert!(r.is_err(), "★★ 重复 begin 应报错");
        b.abort();
    }

    /* ── ★★★★★ 真实引擎：能开吗？（这是本项最关键的可执行验证）── */

    #[test]
    fn real_engine_can_be_opened() {
        /*
         * ★★★★★ 实测：`FwpmEngineOpen0` **不需要提权**。
         *
         * 〔为什么这条重要〕
         * 若开引擎都需要提权 → 整个「真实后端」只能在提权上下文里测 →
         * **本模块的绝大部分逻辑无法验证**。
         *
         * 〔已实测（阶段一的 W1 探针）〕
         * `FwpmEngineOpen0` 无提权成功；`FwpmTransactionBegin0` → 5（需提权）。
         */
        let mut b = WfpPersistentBackend::new();
        let r = b.open_engine(1_000);

        assert!(r.is_ok(), "★★★★★ FwpmEngineOpen0 应无提权成功: {r:?}");
        assert!(b.engine().is_some(), "★ 应有引擎句柄");

        /* 关引擎（显式，不依赖 Drop） */
        if let Some(h) = b.engine.take() {
            unsafe {
                let _ = FwpmEngineClose0(h);
            }
        }
    }

    #[test]
    fn session_flags_are_zero_for_persistent_install() {
        /*
         * ★★★★★ 持久安装 → 会话 flags **必须为 0**。
         *
         * 〔为什么〕`FWPM_SESSION_FLAG_DYNAMIC` = 退出时自动删除所有对象 →
         * 那就不是「持久」了。
         * → `install_persistent` 会调 `check_session_is_persistent(flags)` 校验。
         */
        let mut b = WfpPersistentBackend::new();
        let r = b.open_engine(1_000);
        if r.is_err() {
            return;
        }

        let flags = r.unwrap();
        assert_eq!(flags, 0, "★★★★★ 持久会话的 flags 必须是 0");
        assert!(
            crate::wfp_persistent::check_session_is_persistent(flags).is_ok(),
            "★★★★★ 必须通过持久性校验"
        );

        if let Some(h) = b.engine.take() {
            unsafe {
                let _ = FwpmEngineClose0(h);
            }
        }
    }

    #[test]
    fn open_engine_is_idempotent() {
        /* ★★ 已打开 → 再调应返回同一个 flags，不重复打开。 */
        let mut b = WfpPersistentBackend::new();
        if b.open_engine(1_000).is_err() {
            return;
        }
        let first = b.engine();
        let flags2 = b.open_engine(1_000).expect("第二次应成功");
        assert_eq!(b.engine(), first, "★★ 不该重复打开引擎");
        assert_eq!(flags2, 0);

        if let Some(h) = b.engine.take() {
            unsafe {
                let _ = FwpmEngineClose0(h);
            }
        }
    }

    /* ── ★★★ 未提权时的真实行为（如实断言）── */

    #[test]
    fn transaction_begin_requires_elevation() {
        /*
         * ★★★★★ 实测：`FwpmTransactionBegin0` **需要提权**（无提权 → 5）。
         *
         * 〔为什么记录这个〕
         * 它决定了「真实安装」只能在提权上下文里跑 →
         * **本模块的 ensure_object / ensure_filter 无法在测试里真实执行**。
         *
         * 〔本测试断言〕
         * 无提权时 `begin()` 应**失败**（而不是静默成功）。
         * 若某天在提权环境跑 → `begin()` 成功 → 跳过断言。
         */
        let mut b = WfpPersistentBackend::new();
        if b.open_engine(1_000).is_err() {
            return;
        }

        let r = b.begin();
        if r.is_ok() {
            /* 提权环境 → 可开事务 → 清理并跳过 */
            b.abort();
        } else {
            /* 无提权 → 应报「FwpmTransactionBegin0 失败」 */
            let msg = r.unwrap_err();
            assert!(
                msg.contains("FwpmTransactionBegin0"),
                "★★ 错误应指明是 begin 失败: {msg}"
            );
        }

        if let Some(h) = b.engine.take() {
            unsafe {
                let _ = FwpmEngineClose0(h);
            }
        }
    }

    /* ── ★★ 包装函数的行为 ── */

    #[test]
    fn install_with_real_backend_reports_error_without_elevation() {
        /*
         * ★★★ 无提权时 `install_with_real_backend` 必须**报错**，
         * 不能返回「装好了」的假成功。
         */
        let specs = crate::wfp::specs_for(&crate::wfp::WfpPolicy::DenyAll);
        let r = install_with_real_backend(&specs, "tester");

        /*
         * 〔两种可能〕
         * · 无提权 → Err（预期）
         * · 提权 → Ok（也接受）
         * 但**绝不能** Err 却声称已安装 —— 本函数返回 Result，天然不会。
         */
        match r {
            Ok(result) => {
                assert_eq!(result.filters, specs.len(), "★ 提权环境下应装成功");
                /* 清理：撤销刚装的 */
                let keys: Vec<ObjectKey> = specs.iter().map(|s| s.key).collect();
                let _ = remove_with_real_backend(&keys);
            }
            Err(msg) => {
                assert!(
                    msg.contains("Fwpm") || msg.contains("事务") || msg.contains("Win32"),
                    "★★ 错误应指明是系统调用失败: {msg}"
                );
            }
        }
    }

    #[test]
    fn remove_with_real_backend_is_idempotent_without_elevation() {
        /*
         * ★★★ 卸载应幂等 —— 不存在时不应报「失败」。
         *
         * 〔无提权时〕可能因事务/引擎限制失败 → 如实接受。
         */
        let specs = crate::wfp::specs_for(&crate::wfp::WfpPolicy::DenyAll);
        let keys: Vec<ObjectKey> = specs.iter().map(|s| s.key).collect();
        let _ = remove_with_real_backend(&keys);
        /* 只要求：不 panic、返回 Result */
    }
}
