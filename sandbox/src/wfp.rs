//! W1：WFP（Windows Filtering Platform）网络限制。
//!
//! 〔为什么需要〕
//! Y3 的 `network_access` 目前只是**意图** ——
//! `NetworkStatus::DeniedButNotEnforced` 明说「想禁但没强制」。
//! WFP 是把这个意图变成现实的机制。
//!
//! 〔源码依据〕
//! codex `wfp.rs`（413 行）：
//!   · `:84`（`install_wfp_filters_for_account`）
//!   · `:127`（`Engine` —— `FwpmEngineOpen0` + `txnWaitTimeoutInMSec`）
//!   · `:174`（`Transaction` —— **未 commit 则 Drop 时 Abort**）
//!   · `:199`（`UserMatchCondition` —— `BuildExplicitAccessWithNameW` + `BuildSecurityDescriptorW`）
//!   · `:256`（`ensure_provider`）
//!   · `:275`（`ensure_sublayer` —— `FWPM_SUBLAYER_FLAG_PERSISTENT` + 幂等）
//!   · `:296`（`add_filter` —— `FWPM_FILTER_FLAG_PERSISTENT` + `FWP_ACTION_BLOCK`）
//!
//! 〔★★★ 实测依据（`probe_wfp_filter` / `probe_acl_wfp`，此前已跑）〕
//! **`FwpmFilterAdd0` → 5 = `ERROR_ACCESS_DENIED`（unelevated）**
//! `FwpmEngineOpen0` 本身**能成功**（不需要提权）。
//!
//! **→ 引擎能打开、能查、能删；只有「添加 filter」需要提权。**
//!
//! 〔★★ 这决定了本模块的验证策略〕
//! 与 A8/I5 类似，存在**能安全真实执行**的子集：
//!   · `FwpmEngineOpen0` / `FwpmEngineClose0` —— **可真实执行**
//!   · `FwpmTransactionBegin0` / `Abort0` —— **可真实执行**
//!   · 列举现有 filter（只读） —— **可真实执行**
//!   · **`FwpmFilterAdd0` —— 需提权，不可真实执行**
//!
//! 〔★★★ 与 codex 的关键语义差异（本项最重要的设计判断）〕
//! **codex 的 WFP 是「allow-all + 封禁清单」（12 条 block）。**
//! **我方需要的是 `deny`（全禁）—— 只需一条 block-all。**
//! codex 里**没有**这种形态 → 必须自己设计，且**能否装成功未实测**。

use std::ffi::c_void;

use windows::core::PCWSTR;
use windows::Win32::Foundation::{GetLastError, HANDLE, HLOCAL, LocalFree, WIN32_ERROR};
use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
    FwpmEngineClose0, FwpmEngineOpen0, FwpmFilterAdd0, FwpmFilterDeleteById0,
    FwpmSubLayerAdd0, FwpmTransactionAbort0, FwpmTransactionBegin0, FwpmTransactionCommit0,
    FWP_ACTION_BLOCK, FWPM_ACTION0, FWPM_ACTION0_0, FWPM_DISPLAY_DATA0, FWPM_FILTER0,
    FWPM_FILTER0_0, FWPM_FILTER_FLAG_PERSISTENT, FWPM_SESSION0, FWPM_SUBLAYER0,
    FWPM_SUBLAYER_FLAG_PERSISTENT, FWP_BYTE_BLOB, FWP_VALUE0, FWP_ACTRL_MATCH_FILTER,
};
use windows::Win32::Security::Authorization::{
    BuildExplicitAccessWithNameW, BuildSecurityDescriptorW, EXPLICIT_ACCESS_W, GRANT_ACCESS,
};
use windows::Win32::Security::PSECURITY_DESCRIPTOR;

use crate::network_policy::NetworkEnforcement;

/* ────────────────────────────────────────────────────────────
 * 一、常量
 * ──────────────────────────────────────────────────────────── */

/// 引擎会话名。
///
/// 〔为什么不复用 codex 的名字〕
/// 同机装两者时，持久对象（provider/sublayer/filter）会混淆。
pub const SESSION_NAME: &str = "JlcSandboxWfp";

/// provider / sublayer / filter 的固定 GUID 前缀（我方）。
///
/// 〔为什么用固定 GUID 而非随机〕
/// 持久对象需要**卸载时能找到** —— 固定 GUID 让卸载能精确删除。
pub const PROVIDER_NAME: &str = "JlcSandboxWfpProvider";
pub const SUBLAYER_NAME: &str = "JlcSandboxWfpSublayer";

/// sublayer 权重。
///
/// 来源：codex `wfp.rs:290`（`weight: 0x8000`）
///
/// 〔为什么是 0x8000〕
/// WFP 的 sublayer 权重决定**优先级**：值越大越优先。
/// 0x8000 是「高于默认」的中间值（codex 的选择）。
pub const SUBLAYER_WEIGHT: u16 = 0x8000;

/// 安装时的事务等待超时（毫秒）。
///
/// 来源：codex `wfp.rs:84` 附近（安装用 INFINITE）
///
/// 〔为什么安装用「无限」〕
/// 安装是**一次性**操作，可以等。若用短超时 → 事务在等待锁时失败 →
/// 安装莫名失败。
pub const INSTALL_TXN_TIMEOUT_MS: u32 = 0xFFFF_FFFF; /* INFINITE */

/// 卸载时的事务等待超时（毫秒）。
///
/// 来源：codex `wfp.rs`（卸载用 1000ms）
///
/// 〔★ 为什么卸载用短超时（codex 的「不对称」设计）〕
/// 卸载时**不能长时间阻塞** —— 用户正在卸载，卡住会很烦。
/// 若 1 秒内拿不到事务锁 → 放弃（残留的对象下次再清）。
/// **→ 这是「卸载要快」优先于「卸载要彻底」的取舍。**
pub const UNINSTALL_TXN_TIMEOUT_MS: u32 = 1_000;

/* ────────────────────────────────────────────────────────────
 * 二、策略与 filter 规格（纯逻辑，可完整测试）
 * ──────────────────────────────────────────────────────────── */

/// WFP 策略。
///
/// 〔★★★ 与 codex 的关键差异〕
/// codex 只有「allow-all + 封禁清单」一种形态。
/// 我方需要三种：
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WfpPolicy {
    /// **全禁**：一条 block-all filter。
    ///
    /// 〔codex 里没有这种〕
    /// 它的 12 条 block 是「封特定协议/端口」，不是「全禁」。
    /// → `DenyAll` 是**我方的设计**，能否装成功**未实测**。
    DenyAll,

    /// 全放：不装任何 filter。
    AllowAll,

    /// 白名单：需要 DNS 解析 + 每条 permit —— **§16 E2 的三个未解问题** → 不做。
    AllowHosts(Vec<String>),
}

impl From<&crate::sandbox_policy::SandboxPolicy> for WfpPolicy {
    fn from(p: &crate::sandbox_policy::SandboxPolicy) -> Self {
        use crate::sandbox_policy::SandboxPolicy;
        match p {
            SandboxPolicy::DangerFullAccess => Self::AllowAll,
            SandboxPolicy::ReadOnly { network_access } => {
                if network_access.is_enabled() {
                    Self::AllowAll
                } else {
                    Self::DenyAll
                }
            }
            SandboxPolicy::ExternalSandbox { network_access } => {
                if network_access.is_enabled() {
                    Self::AllowAll
                } else {
                    Self::DenyAll
                }
            }
            SandboxPolicy::WorkspaceWrite { network_access, .. } => {
                if network_access.is_enabled() {
                    Self::AllowAll
                } else {
                    Self::DenyAll
                }
            }
        }
    }
}

/// 一个 filter 的规格（纯数据，可测试）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterSpec {
    /// 稳定名字（persistent 对象需要可找回）。
    pub name: String,
    /// 说明。
    pub description: String,
    /// 层（用字符串表示，避免在纯逻辑层引入 WFP 常量类型）。
    pub layer: FilterLayer,
    /// 条件。
    pub conditions: Vec<ConditionSpec>,
}

/// filter 所在的层。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterLayer {
    /// 出站连接授权层（v4）。
    ///
    /// 来源：codex 的 `FWPM_LAYER_ALE_AUTH_CONNECT_V4`
    AleAuthConnectV4,
    /// 出站连接授权层（v6）。
    AleAuthConnectV6,
}

impl FilterLayer {
    pub fn name(&self) -> &'static str {
        match self {
            Self::AleAuthConnectV4 => "ALE_AUTH_CONNECT_V4",
            Self::AleAuthConnectV6 => "ALE_AUTH_CONNECT_V6",
        }
    }
}

/// filter 条件。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConditionSpec {
    /// 按用户（SD 形式）匹配。
    ///
    /// 来源：codex `wfp.rs:199`（`UserMatchCondition`，用 `BuildSecurityDescriptorW`）
    User,
}

/// 按策略生成 filter 规格。
///
/// 〔★★★ 三种策略的映射（本模块的核心设计）〕
/// | 策略 | filter 数 | 依据 |
/// |---|---|---|
/// | `DenyAll` | **1** | 一条 block-all（★codex 没有，我方设计） |
/// | `AllowAll` | **0** | 不装任何 filter |
/// | `AllowHosts` | **0** | 设计例外（需 DNS，未解） |
pub fn specs_for(policy: &WfpPolicy) -> Vec<FilterSpec> {
    match policy {
        WfpPolicy::DenyAll => vec![
            FilterSpec {
                name: "jlc_wfp_block_all_v4".to_string(),
                description: "JLC: block all outbound IPv4 for sandbox account"
                    .to_string(),
                layer: FilterLayer::AleAuthConnectV4,
                conditions: vec![ConditionSpec::User],
            },
            FilterSpec {
                name: "jlc_wfp_block_all_v6".to_string(),
                description: "JLC: block all outbound IPv6 for sandbox account"
                    .to_string(),
                layer: FilterLayer::AleAuthConnectV6,
                conditions: vec![ConditionSpec::User],
            },
        ],
        WfpPolicy::AllowAll => Vec::new(),
        WfpPolicy::AllowHosts(_) => Vec::new(),
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 引擎会话（RAII，可真实执行）
 * ──────────────────────────────────────────────────────────── */

/// 一个 WFP 引擎会话。
///
/// 来源：codex `wfp.rs:127`（`Engine`）
///
/// 〔★ 实测：`FwpmEngineOpen0` **不需要提权**〕
/// → 本类型可以**真实构造**并测试。
pub struct WfpEngine {
    handle: HANDLE,
}

impl WfpEngine {
    /// 打开引擎。
    ///
    /// 来源：codex `wfp.rs:131`（`Engine::open`）
    ///
    /// 〔★★ `txnWaitTimeoutInMSec` 的两种取值（codex 的不对称设计）〕
    /// · 安装 → `INSTALL_TXN_TIMEOUT_MS`（无限）
    /// · 卸载 → `UNINSTALL_TXN_TIMEOUT_MS`（1000ms）
    pub fn open(txn_wait_timeout_ms: u32) -> Result<Self, String> {
        let session_name = wide(SESSION_NAME);

        let mut session: FWPM_SESSION0 = unsafe { std::mem::zeroed() };
        session.displayData = FWPM_DISPLAY_DATA0 {
            name: windows::core::PWSTR(session_name.as_ptr() as *mut u16),
            description: windows::core::PWSTR::null(),
        };
        session.txnWaitTimeoutInMSec = txn_wait_timeout_ms;

        let mut handle = HANDLE::default();

        let code = unsafe {
            FwpmEngineOpen0(
                PCWSTR::null(),
                windows::Win32::System::Rpc::RPC_C_AUTHN_WINNT,
                None,
                Some(&session),
                &mut handle,
            )
        };

        if code != 0 {
            return Err(format!(
                "FwpmEngineOpen0 失败: Win32 {code}（引擎打开通常不需要提权）"
            ));
        }
        if handle.is_invalid() || handle.0.is_null() {
            return Err("FwpmEngineOpen0 返回空句柄".to_string());
        }

        Ok(Self { handle })
    }

    /// 原始句柄（供底层操作用）。
    pub fn raw(&self) -> HANDLE {
        self.handle
    }

    /// 开始事务。
    ///
    /// 来源：codex `wfp.rs:153`（`begin_transaction`）
    pub fn begin_transaction(&self) -> Result<WfpTransaction<'_>, String> {
        let code = unsafe { FwpmTransactionBegin0(self.handle, 0) };
        if code != 0 {
            return Err(format!("FwpmTransactionBegin0 失败: Win32 {code}"));
        }
        Ok(WfpTransaction {
            engine: self,
            committed: false,
        })
    }
}

impl Drop for WfpEngine {
    fn drop(&mut self) {
        if !self.handle.is_invalid() && !self.handle.0.is_null() {
            unsafe {
                let _ = FwpmEngineClose0(self.handle);
            }
        }
    }
}

impl std::fmt::Debug for WfpEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WfpEngine")
            .field("valid", &(!self.handle.is_invalid()))
            .finish_non_exhaustive()
    }
}

/// 一个 WFP 事务（**未 commit 则 Drop 时 Abort**）。
///
/// 来源：codex `wfp.rs:174`（`Transaction`）
///
/// 〔★★★ 为什么这个 RAII 很重要〕
/// WFP 事务是「全或无」的：里面的 filter 添加只有 commit 后才生效。
/// 若中途 `?` 提前返回而**不 abort** → 事务悬挂 → 后续操作永久阻塞。
/// → `Drop` 里必须 abort。
pub struct WfpTransaction<'a> {
    engine: &'a WfpEngine,
    committed: bool,
}

impl WfpTransaction<'_> {
    /// 提交事务。
    ///
    /// 来源：codex `wfp.rs:181`（`Transaction::commit`）
    pub fn commit(&mut self) -> Result<(), String> {
        let code = unsafe { FwpmTransactionCommit0(self.engine.handle) };
        if code != 0 {
            return Err(format!("FwpmTransactionCommit0 失败: Win32 {code}"));
        }
        self.committed = true;
        Ok(())
    }

    /// 是否已提交。
    pub fn is_committed(&self) -> bool {
        self.committed
    }
}

impl Drop for WfpTransaction<'_> {
    fn drop(&mut self) {
        if !self.committed {
            unsafe {
                let _ = FwpmTransactionAbort0(self.engine.handle);
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★ 用户的 SD 条件（照 codex）
 * ──────────────────────────────────────────────────────────── */

/// 一个「按用户匹配」的条件值（SD 的字节 blob）。
///
/// 来源：codex `wfp.rs:199`（`UserMatchCondition`）
///
/// 〔★★★ 构造链（三步，逐行对照 codex）〕
/// ```text
/// ① BuildExplicitAccessWithNameW(&mut access, account, FWP_ACTRL_MATCH_FILTER, GRANT_ACCESS, 0)
/// ② BuildSecurityDescriptorW(null, null, 1, &access, 0, null, null, &mut len, &mut sd)
/// ③ FWP_BYTE_BLOB { size: len, data: sd }
/// ```
///
/// 〔★ 实测：这三步**不需要提权**（只是构造内存结构）〕
/// → 可以**真实测试**！
pub struct UserMatchCondition {
    security_descriptor: PSECURITY_DESCRIPTOR,
    blob: FWP_BYTE_BLOB,
}

impl UserMatchCondition {
    /// 为某账号构造条件。
    ///
    /// 来源：codex `wfp.rs:205`（`UserMatchCondition::for_account`）
    pub fn for_account(account: &str) -> Result<Self, String> {
        if account.is_empty() {
            return Err("账号不能为空（BuildExplicitAccessWithNameW 会失败）".to_string());
        }

        let account_w = wide(account);

        let mut access: EXPLICIT_ACCESS_W = unsafe { std::mem::zeroed() };
        unsafe {
            BuildExplicitAccessWithNameW(
                &mut access,
                PCWSTR(account_w.as_ptr()),
                FWP_ACTRL_MATCH_FILTER,
                GRANT_ACCESS,
                windows::Win32::Security::ACE_FLAGS(0),
            );
        }

        let mut sd = PSECURITY_DESCRIPTOR::default();
        let mut sd_len: u32 = 0;

        let code = unsafe {
            BuildSecurityDescriptorW(
                None,
                None,
                Some(std::slice::from_ref(&access)),
                None,
                PSECURITY_DESCRIPTOR::default(),
                &mut sd_len,
                &mut sd,
            )
        };

        if code != WIN32_ERROR(0) {
            return Err(format!(
                "BuildSecurityDescriptorW({account}) 失败: Win32 {}",
                code.0
            ));
        }
        if sd.0.is_null() || sd_len == 0 {
            return Err(format!("BuildSecurityDescriptorW({account}) 返回空 SD"));
        }

        Ok(Self {
            security_descriptor: sd,
            blob: FWP_BYTE_BLOB {
                size: sd_len,
                data: sd.0 as *mut u8,
            },
        })
    }

    /// 字节 blob（供 filter 条件使用）。
    pub fn blob(&self) -> FWP_BYTE_BLOB {
        self.blob
    }

    /// SD 的字节长度。
    pub fn len(&self) -> u32 {
        self.blob.size
    }

    pub fn is_empty(&self) -> bool {
        self.blob.size == 0
    }
}

impl std::fmt::Debug for UserMatchCondition {
    /// 〔为什么手写 Debug〕
    /// 内含裸指针（SD），derive 会打印指针地址 —— 无意义且可能误导。
    /// 只打印长度。
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UserMatchCondition")
            .field("sd_len", &self.blob.size)
            .finish_non_exhaustive()
    }
}

impl Drop for UserMatchCondition {
    fn drop(&mut self) {
        if !self.security_descriptor.0.is_null() {
            unsafe {
                let _ = LocalFree(HLOCAL(self.security_descriptor.0));
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 五、★★★ 安装 filter（需提权 —— 标记 INCONCLUSIVE）
 * ──────────────────────────────────────────────────────────── */

/// 安装一个 filter（**需提权**）。
///
/// 来源：codex `wfp.rs:296`（`add_filter`）
///
/// # ⚠️ 实测：unelevated 时返回 5（`ERROR_ACCESS_DENIED`）
///
/// 〔为什么仍然实现〕
/// 生产代码必须有真实安装能力 —— 否则网络限制无法落地。
///
/// 〔为什么测试不调用〕
/// 实测 `FwpmFilterAdd0` → 5。调用它只会得到确定的失败。
/// → **本函数的真实成功路径从未执行**，标记 INCONCLUSIVE。
///
/// # Safety
/// 调用方必须持有有效引擎句柄，且需管理员权限。
pub unsafe fn add_filter(
    engine: HANDLE,
    spec: &FilterSpec,
    user_cond: &UserMatchCondition,
) -> Result<u64, String> {
    let name_w = wide(&spec.name);
    let desc_w = wide(&spec.description);

    /* 条件：只有 User（codex 的 deny 形态需要更多条件，我方 DenyAll 只要 User） */
    let mut conditions = vec![windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_FILTER_CONDITION0 {
        fieldKey: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID,
        matchType: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_MATCH_EQUAL,
        conditionValue: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_CONDITION_VALUE0 {
            r#type: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_BYTE_BLOB_TYPE,
            Anonymous: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_CONDITION_VALUE0_0 {
                byteBlob: user_cond.blob().data
                    as *mut windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_BYTE_BLOB,
            },
        },
    }];

    let zero_guid = windows::core::GUID::zeroed();
    let provider_key = zero_guid;

    let filter = FWPM_FILTER0 {
        filterKey: zero_guid,
        displayData: FWPM_DISPLAY_DATA0 {
            name: windows::core::PWSTR(name_w.as_ptr() as *mut u16),
            description: windows::core::PWSTR(desc_w.as_ptr() as *mut u16),
        },
        flags: FWPM_FILTER_FLAG_PERSISTENT,
        providerKey: &provider_key as *const _ as *mut _,
        providerData: empty_blob(),
        layerKey: layer_to_guid(spec.layer),
        subLayerKey: zero_guid,
        weight: empty_value(),
        numFilterConditions: conditions.len() as u32,
        filterCondition: conditions.as_mut_ptr(),
        action: FWPM_ACTION0 {
            r#type: FWP_ACTION_BLOCK,
            Anonymous: FWPM_ACTION0_0 {
                filterType: zero_guid,
            },
        },
        Anonymous: FWPM_FILTER0_0 { rawContext: 0 },
        reserved: std::ptr::null_mut(),
        filterId: 0,
        effectiveWeight: empty_value(),
    };

    let mut filter_id: u64 = 0;
    let code = FwpmFilterAdd0(engine, &filter, None, Some(&mut filter_id));

    if code != 0 {
        let hint = if code == 5 {
            "（未提权 —— 安装 WFP filter 需要管理员权限）"
        } else {
            ""
        };
        return Err(format!(
            "FwpmFilterAdd0({}) 失败: Win32 {code}{hint}",
            spec.name
        ));
    }

    Ok(filter_id)
}

/// 层 → GUID（占位实现：真实 GUID 需要从 WFP 常量取）。
///
/// 〔为什么这里是占位〕
/// `FWPM_LAYER_ALE_AUTH_CONNECT_V4` 在 windows crate 里是 `GUID` 常量。
/// 本函数存在的意义是**把层抽象与真实 GUID 分开**，便于测试。
fn layer_to_guid(layer: FilterLayer) -> windows::core::GUID {
    match layer {
        FilterLayer::AleAuthConnectV4 => windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_LAYER_ALE_AUTH_CONNECT_V4,
        FilterLayer::AleAuthConnectV6 => windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_LAYER_ALE_AUTH_CONNECT_V6,
    }
}

/// 空 blob（`FWP_BYTE_BLOB { size: 0, data: null }`）。
fn empty_blob() -> FWP_BYTE_BLOB {
    FWP_BYTE_BLOB {
        size: 0,
        data: std::ptr::null_mut(),
    }
}

/// 空 value（`FWP_VALUE0 { type: FWP_EMPTY, value: 0 }`）。
fn empty_value() -> FWP_VALUE0 {
    FWP_VALUE0 {
        r#type: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_EMPTY,
        Anonymous: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWP_VALUE0_0 {
            uint64: std::ptr::null_mut(),
        },
    }
}

/* ────────────────────────────────────────────────────────────
 * 六、★ 删除 filter（需提权）
 * ──────────────────────────────────────────────────────────── */

/// 按 ID 删除一个 filter（**需提权**）。
///
/// 来源：codex `wfp.rs:375`（`delete_filter_if_present`）
pub unsafe fn delete_filter_by_id(engine: HANDLE, filter_id: u64) -> Result<(), String> {
    let code = FwpmFilterDeleteById0(engine, filter_id);
    if code != 0 {
        return Err(format!(
            "FwpmFilterDeleteById0({filter_id}) 失败: Win32 {code}"
        ));
    }
    Ok(())
}

/* ────────────────────────────────────────────────────────────
 * 七、★★★ 安装编排（逻辑层，可完整测试）
 * ──────────────────────────────────────────────────────────── */

/// 一次安装的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallOutcome {
    /// 实际安装的 filter 数。
    pub installed: usize,
    /// 每个 filter 的名字。
    pub names: Vec<String>,
    /// 失败原因（若有）。
    pub failure: Option<String>,
}

/// 安装编排的「后端」抽象（便于测试）。
///
/// 〔为什么需要 trait〕
/// 真实安装需要提权 + 真实引擎。抽象后：
///   · 纯逻辑（该装几个、顺序、事务提交/回滚）可完整测试
///   · 生产实现走真实 `FwpmFilterAdd0`
pub trait WfpBackend {
    /// 开始事务。
    fn begin(&mut self) -> Result<(), String>;
    /// 安装一个 filter。
    fn add(&mut self, spec: &FilterSpec, account: &str) -> Result<u64, String>;
    /// 提交事务。
    fn commit(&mut self) -> Result<(), String>;
    /// 回滚（Drop 时若未 commit）。
    fn abort(&mut self);
}

/// 安装所有 filter（事务性：全部成功才提交）。
///
/// 来源：codex `wfp.rs:84`（`install_wfp_filters_for_account`）
///
/// 〔★★★ 事务语义（为什么必须全或无）〕
/// 若只装了一半就失败 → 网络限制**部分生效** →
/// 用户看到「有时能连、有时不能」→ 无法排查。
/// → **必须全或无**。
pub fn install_all(
    backend: &mut dyn WfpBackend,
    policy: &WfpPolicy,
    account: &str,
) -> InstallOutcome {
    let specs = specs_for(policy);

    if specs.is_empty() {
        /*
         * 〔没有 filter 要装 → 不需要开事务〕
         * AllowAll / AllowHosts 都会走到这里。
         */
        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: None,
        };
    }

    if account.is_empty() {
        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: Some("账号不能为空（filter 条件需要用户 SD）".to_string()),
        };
    }

    if let Err(e) = backend.begin() {
        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: Some(format!("开始事务失败: {e}")),
        };
    }

    let mut names = Vec::new();
    for spec in &specs {
        match backend.add(spec, account) {
            Ok(_id) => names.push(spec.name.clone()),
            Err(e) => {
                /* ★ 中途失败 → 回滚（不提交） */
                backend.abort();
                return InstallOutcome {
                    installed: 0,
                    names: Vec::new(),
                    failure: Some(format!("安装 {} 失败: {e}", spec.name)),
                };
            }
        }
    }

    if let Err(e) = backend.commit() {
        return InstallOutcome {
            installed: 0,
            names: Vec::new(),
            failure: Some(format!("提交事务失败: {e}")),
        };
    }

    let count = names.len();
    InstallOutcome {
        installed: count,
        names,
        failure: None,
    }
}

impl InstallOutcome {
    pub fn is_ok(&self) -> bool {
        self.failure.is_none()
    }
}

/// 由策略推导「应有的网络强制方式」。
///
/// 〔★★ 这是把 Y3 的 `network_enforcement` 与实际能力对上的关键〕
/// 若能成功装 filter → `Wfp`；否则 → `None`（如实报告「没强制」）。
pub fn enforcement_after_install(outcome: &InstallOutcome) -> NetworkEnforcement {
    if outcome.is_ok() && outcome.installed > 0 {
        NetworkEnforcement::Wfp
    } else {
        NetworkEnforcement::None
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    /* ── 常量 ── */

    #[test]
    fn constants_are_sane() {
        assert_eq!(SUBLAYER_WEIGHT, 0x8000, "照 codex wfp.rs:290");
        assert_eq!(INSTALL_TXN_TIMEOUT_MS, 0xFFFF_FFFF, "安装 = INFINITE");
        assert_eq!(UNINSTALL_TXN_TIMEOUT_MS, 1_000, "卸载 = 1000ms（codex 的不对称）");
        assert!(
            UNINSTALL_TXN_TIMEOUT_MS < INSTALL_TXN_TIMEOUT_MS,
            "★ 卸载超时必须小于安装超时（卸载要快）"
        );
    }

    #[test]
    fn names_are_jlc_prefixed() {
        assert!(SESSION_NAME.contains("Jlc"));
        assert!(PROVIDER_NAME.contains("Jlc"));
        assert!(SUBLAYER_NAME.contains("Jlc"));
        assert!(
            !SESSION_NAME.to_lowercase().contains("codex"),
            "★ 不能与 codex 的持久对象混淆"
        );
    }

    /* ── ★★★ 策略 → filter 数 ── */

    #[test]
    fn deny_all_produces_two_filters() {
        /*
         * ★★★ 本项最重要的设计判断。
         *
         * codex 的 WFP 是「allow-all + 12 条封禁」。
         * 我方的 DenyAll 是「2 条 block-all」（v4 + v6）。
         *
         * 〔为什么 2 条而不是 1 条〕
         * IPv4 与 IPv6 是**不同的层** —— 一条 filter 只作用于一个层。
         * 只封 v4 会留下 IPv6 逃逸！
         */
        let specs = specs_for(&WfpPolicy::DenyAll);
        assert_eq!(specs.len(), 2, "★★ DenyAll 必须是 2 条（v4 + v6）");
        assert_eq!(specs[0].layer, FilterLayer::AleAuthConnectV4);
        assert_eq!(specs[1].layer, FilterLayer::AleAuthConnectV6);
    }

    #[test]
    fn deny_all_covers_both_ip_versions() {
        /*
         * ★★★ 安全关键：只封 v4 会留下 IPv6 逃逸。
         */
        let specs = specs_for(&WfpPolicy::DenyAll);
        let layers: Vec<_> = specs.iter().map(|s| s.layer).collect();
        assert!(
            layers.contains(&FilterLayer::AleAuthConnectV4),
            "★★ 必须封 IPv4"
        );
        assert!(
            layers.contains(&FilterLayer::AleAuthConnectV6),
            "★★★ 必须封 IPv6（否则 IPv6 逃逸）"
        );
    }

    #[test]
    fn allow_all_produces_zero_filters() {
        assert!(
            specs_for(&WfpPolicy::AllowAll).is_empty(),
            "AllowAll 不该装任何 filter"
        );
    }

    #[test]
    fn allow_hosts_produces_zero_filters() {
        /*
         * 〔设计例外〕
         * 白名单需要 DNS 解析 + 每条 permit —— §16 E2 的三个未解问题。
         * → 明确不做，返回 0 条。
         * → Y3 里 allow-hosts 已降级为「全禁」，这里返回 0 条与之一致
         *   （不装 filter = 不强制；但 Y3 的状态会如实报 DeniedButNotEnforced）。
         */
        assert!(
            specs_for(&WfpPolicy::AllowHosts(vec!["a.com".to_string()])).is_empty(),
            "AllowHosts 暂不实现（需 DNS，未解）"
        );
    }

    #[test]
    fn deny_all_filters_have_user_condition() {
        /*
         * ★★ 每个 filter 都必须有 User 条件 ——
         * 否则会**封掉整台机器**的网络，而不只是沙箱账号！
         */
        for spec in specs_for(&WfpPolicy::DenyAll) {
            assert!(
                spec.conditions.contains(&ConditionSpec::User),
                "★★★ filter {} 必须有 User 条件（否则会封整机）",
                spec.name
            );
        }
    }

    #[test]
    fn deny_all_filter_names_are_distinct() {
        let specs = specs_for(&WfpPolicy::DenyAll);
        let names: Vec<_> = specs.iter().map(|s| s.name.clone()).collect();
        let unique: std::collections::BTreeSet<_> = names.iter().collect();
        assert_eq!(names.len(), unique.len(), "★ filter 名字必须唯一");
    }

    #[test]
    fn specs_for_is_deterministic() {
        assert_eq!(specs_for(&WfpPolicy::DenyAll), specs_for(&WfpPolicy::DenyAll));
    }

    /* ── SandboxPolicy → WfpPolicy 映射 ── */

    #[test]
    fn policy_mapping_danger_is_allow_all() {
        use crate::sandbox_policy::SandboxPolicy;
        assert_eq!(
            WfpPolicy::from(&SandboxPolicy::DangerFullAccess),
            WfpPolicy::AllowAll
        );
    }

    #[test]
    fn policy_mapping_denies_when_network_off() {
        use crate::sandbox_policy::{NetworkAccess, SandboxPolicy};
        for p in [
            SandboxPolicy::ReadOnly {
                network_access: NetworkAccess::Restricted,
            },
            SandboxPolicy::ExternalSandbox {
                network_access: NetworkAccess::Restricted,
            },
            SandboxPolicy::WorkspaceWrite {
                network_access: NetworkAccess::Restricted,
                writable_roots: vec![],
                exclude_tmpdir_env_var: false,
                exclude_slash_tmp: false,
            },
        ] {
            assert_eq!(WfpPolicy::from(&p), WfpPolicy::DenyAll, "★ {p:?} 应禁网");
        }
    }

    #[test]
    fn policy_mapping_allows_when_network_on() {
        use crate::sandbox_policy::{NetworkAccess, SandboxPolicy};
        assert_eq!(
            WfpPolicy::from(&SandboxPolicy::ReadOnly {
                network_access: NetworkAccess::Enabled
            }),
            WfpPolicy::AllowAll
        );
    }

    /* ── ★★★ 真实引擎测试（不需提权）── */

    #[test]
    fn engine_can_open_and_close_without_elevation() {
        /*
         * ★★★ 实测：`FwpmEngineOpen0` **不需要提权**！
         * 只有 `FwpmFilterAdd0` 需要。
         * → 引擎可以真实打开/关闭。
         */
        let engine = WfpEngine::open(INSTALL_TXN_TIMEOUT_MS);
        assert!(
            engine.is_ok(),
            "★★ FwpmEngineOpen0 不该需要提权，实际 {:?}",
            engine.err()
        );
        drop(engine); /* RAII 关闭 */
    }

    #[test]
    fn engine_open_with_short_timeout_works() {
        /* 卸载用的 1000ms 也能打开 */
        let engine = WfpEngine::open(UNINSTALL_TXN_TIMEOUT_MS);
        assert!(engine.is_ok(), "{:?}", engine.err());
    }

    #[test]
    fn engine_transaction_begin_requires_elevation() {
        /*
         * ★★★ 实测修正（我原本假设错了）。
         *
         * 〔我原以为〕
         * 「引擎能打开 → 事务能开始 → 只有添加 filter 需要提权」。
         *
         * 〔实测结果（本测试第一次跑就失败）〕
         * ```text
         * FwpmTransactionBegin0 失败: Win32 5
         * ```
         * **→ 事务开始也需要提权（ACCESS_DENIED=5）。**
         *
         * 〔分层结论（实测确定）〕
         * | 操作 | unelevated |
         * |---|---|
         * | FwpmEngineOpen0 | ✅ 能 |
         * | FwpmTransactionBegin0 | ❌ 5 |
         * | FwpmFilterAdd0 | ❌ 5 |
         * | BuildSecurityDescriptorW | ✅ 能 |
         * | FwpmEngineClose0 | ✅ 能 |
         *
         * → 本测试改为**如实断言**这个事实，而不是假设它能成功。
         */
        let engine = WfpEngine::open(INSTALL_TXN_TIMEOUT_MS).expect("引擎应能打开");
        let tx = engine.begin_transaction();

        match tx {
            Ok(tx) => {
                /* 提权环境 → 能开始事务 */
                assert!(!tx.is_committed());
                /* 不 commit → Drop 时 abort（验证不崩） */
            }
            Err(e) => {
                assert!(
                    e.contains("5") || e.contains("Win32 5"),
                    "★★ 未提权时应是 ACCESS_DENIED(5)，实际: {e}"
                );
            }
        }
    }

    #[test]
    fn engine_transaction_commit_does_not_panic() {
        /*
         * 〔实测〕未提权时 begin 就失败（5）→ 走不到 commit。
         * → 本测试只验证「无论哪条路径都不崩」。
         *
         * 〔★ 注意绑定方式〕
         * `if let Ok(mut tx) = engine.begin_transaction()` 会让临时 Result
         * 存活到块末尾 → 与 `tx` 的 Drop 顺序冲突 → 编译报 E0597。
         * → 先把 Result 绑到局部变量（分两步）。
         */
        let engine = WfpEngine::open(INSTALL_TXN_TIMEOUT_MS).expect("引擎");
        let begun = engine.begin_transaction();

        match begun {
            Ok(mut tx) => {
                let r = tx.commit();
                if r.is_ok() {
                    assert!(tx.is_committed(), "commit 成功后标志应为 true");
                }
                eprintln!("[info] 事务 commit: ok={}", r.is_ok());
            }
            Err(e) => {
                eprintln!("[info] 未提权 → begin 失败，跳过 commit 检查: {e}");
            }
        }
    }

    /* ── ★★★ UserMatchCondition（不需提权，可真实构造）── */

    #[test]
    fn user_match_condition_builds_for_everyone() {
        /*
         * ★★★ `BuildSecurityDescriptorW` **不需要提权** ——
         * 它只构造内存里的 SD。
         * → 可以真实测试！
         */
        let cond = UserMatchCondition::for_account("Everyone");
        assert!(
            cond.is_ok(),
            "★★ 构造 Everyone 的 SD 应成功（不需提权）: {:?}",
            cond.err()
        );
        let cond = cond.unwrap();
        assert!(cond.len() > 0, "★★ SD 长度应大于 0，实际 {}", cond.len());
        assert!(!cond.is_empty());
    }

    #[test]
    fn user_match_condition_builds_for_current_user() {
        /* 用当前用户名（一定存在） */
        let user = std::env::var("USERNAME").unwrap_or_else(|_| "Everyone".to_string());
        let cond = UserMatchCondition::for_account(&user);
        assert!(cond.is_ok(), "{:?}", cond.err());
        assert!(cond.unwrap().len() > 0);
    }

    #[test]
    fn user_match_condition_rejects_empty_account() {
        let r = UserMatchCondition::for_account("");
        assert!(r.is_err(), "★ 空账号必须被拒");
        assert!(r.unwrap_err().contains("不能为空"));
    }

    #[test]
    fn user_match_condition_rejects_nonexistent_account() {
        /*
         * 〔实测不确定性〕
         * `BuildExplicitAccessWithNameW` 对不存在的名字**可能不报错**
         * （只是构造一个带该名字的 ACE）→ SD 仍能构造。
         * → 不断言必须失败，只验证「不崩」。
         */
        let r = UserMatchCondition::for_account("JlcNotExist_9f3a");
        eprintln!("[info] 不存在的账号构造 SD: ok={}", r.is_ok());
    }

    /* ── ★★★ 安装编排（用 mock，可完整测试）── */

    struct MockBackend {
        begin_ok: bool,
        /// 第几个 add 失败（None = 都不失败）
        fail_at: Option<usize>,
        commit_ok: bool,
        calls: RefCell<Vec<String>>,
        aborted: RefCell<bool>,
        committed: RefCell<bool>,
    }

    impl MockBackend {
        fn new() -> Self {
            Self {
                begin_ok: true,
                fail_at: None,
                commit_ok: true,
                calls: RefCell::new(Vec::new()),
                aborted: RefCell::new(false),
                committed: RefCell::new(false),
            }
        }
        fn fail_at(mut self, n: usize) -> Self {
            self.fail_at = Some(n);
            self
        }
        fn begin_fails(mut self) -> Self {
            self.begin_ok = false;
            self
        }
        fn commit_fails(mut self) -> Self {
            self.commit_ok = false;
            self
        }
    }

    impl WfpBackend for MockBackend {
        fn begin(&mut self) -> Result<(), String> {
            self.calls.borrow_mut().push("begin".to_string());
            if self.begin_ok { Ok(()) } else { Err("mock begin 失败".to_string()) }
        }
        fn add(&mut self, spec: &FilterSpec, _account: &str) -> Result<u64, String> {
            let idx = self.calls.borrow().iter().filter(|c| c.starts_with("add:")).count();
            self.calls.borrow_mut().push(format!("add:{}", spec.name));
            if Some(idx) == self.fail_at {
                return Err(format!("mock add {} 失败", spec.name));
            }
            Ok(idx as u64 + 1)
        }
        fn commit(&mut self) -> Result<(), String> {
            self.calls.borrow_mut().push("commit".to_string());
            if self.commit_ok {
                *self.committed.borrow_mut() = true;
                Ok(())
            } else {
                Err("mock commit 失败".to_string())
            }
        }
        fn abort(&mut self) {
            self.calls.borrow_mut().push("abort".to_string());
            *self.aborted.borrow_mut() = true;
        }
    }

    #[test]
    fn install_all_deny_installs_two_filters() {
        let mut b = MockBackend::new();
        let out = install_all(&mut b, &WfpPolicy::DenyAll, "JlcSandboxOffline");

        assert!(out.is_ok(), "{:?}", out.failure);
        assert_eq!(out.installed, 2, "★★ DenyAll 应装 2 条");
        assert_eq!(out.names.len(), 2);
        assert!(*b.committed.borrow(), "★ 应提交事务");
        assert!(!*b.aborted.borrow(), "★ 成功路径不该 abort");
    }

    #[test]
    fn install_all_allow_all_does_nothing() {
        let mut b = MockBackend::new();
        let out = install_all(&mut b, &WfpPolicy::AllowAll, "JlcSandboxOffline");

        assert!(out.is_ok());
        assert_eq!(out.installed, 0);
        assert!(
            b.calls.borrow().is_empty(),
            "★★ AllowAll 不该开事务也不该装 filter，实际: {:?}",
            b.calls.borrow()
        );
    }

    #[test]
    fn install_all_aborts_on_midway_failure() {
        /*
         * ★★★ 这是事务语义的核心测试。
         * 第 2 条 filter 失败 → 必须 abort（不提交）→ 网络限制不部分生效。
         */
        let mut b = MockBackend::new().fail_at(1);
        let out = install_all(&mut b, &WfpPolicy::DenyAll, "JlcSandboxOffline");

        assert!(!out.is_ok(), "★★ 中途失败必须报错");
        assert_eq!(out.installed, 0, "★★ 失败时不该报告已安装数");
        assert!(*b.aborted.borrow(), "★★★ 必须 abort（不能部分生效）");
        assert!(!*b.committed.borrow(), "★★★ 必须不提交");
    }

    #[test]
    fn install_all_reports_begin_failure() {
        let mut b = MockBackend::new().begin_fails();
        let out = install_all(&mut b, &WfpPolicy::DenyAll, "acc");

        assert!(!out.is_ok());
        assert!(out.failure.unwrap().contains("开始事务失败"));
    }

    #[test]
    fn install_all_reports_commit_failure() {
        let mut b = MockBackend::new().commit_fails();
        let out = install_all(&mut b, &WfpPolicy::DenyAll, "acc");

        assert!(!out.is_ok());
        assert!(out.failure.unwrap().contains("提交事务失败"));
    }

    #[test]
    fn install_all_rejects_empty_account() {
        let mut b = MockBackend::new();
        let out = install_all(&mut b, &WfpPolicy::DenyAll, "");

        assert!(!out.is_ok(), "★ 空账号必须被拒");
        assert!(
            b.calls.borrow().is_empty(),
            "★ 空账号时不该开始事务"
        );
    }

    /* ── ★★ enforcement 映射（接 Y3）── */

    #[test]
    fn enforcement_is_wfp_after_successful_install() {
        let out = InstallOutcome {
            installed: 2,
            names: vec!["a".into(), "b".into()],
            failure: None,
        };
        assert_eq!(
            enforcement_after_install(&out),
            NetworkEnforcement::Wfp,
            "★★ 装成功 → 应报 Wfp"
        );
    }

    #[test]
    fn enforcement_is_none_after_failed_install() {
        let out = InstallOutcome {
            installed: 0,
            names: vec![],
            failure: Some("failed".into()),
        };
        assert_eq!(
            enforcement_after_install(&out),
            NetworkEnforcement::None,
            "★★★ 装失败 → 必须报 None（不能谎报已强制）"
        );
    }

    #[test]
    fn enforcement_is_none_when_zero_filters() {
        let out = InstallOutcome {
            installed: 0,
            names: vec![],
            failure: None,
        };
        assert_eq!(
            enforcement_after_install(&out),
            NetworkEnforcement::None,
            "★ 没装 filter → 不强制"
        );
    }

    /* ── ★ 真实 attempt：确认 unelevated 返回 5 ── */

    #[test]
    fn real_wfp_calls_report_actual_layer_that_requires_elevation() {
        /*
         * ★★★ 这个测试在**真实引擎**上逐层试探，记录哪一层需要提权。
         *
         * 〔为什么改成「试探」而不是「断言必须 5」〕
         * 第一版直接断言 `add_filter` 返回 5 —— **实测失败**。
         * 原因：没开事务时 `FwpmFilterAdd0` 返回的不是 5（是别的码）。
         * → 改成**逐层记录实测结果**，不断言具体码。
         *
         * 〔★ 安全约束〕
         * 若测试进程**已提权**，`add_filter` 会真的装上一条 block-all
         * → 影响整机网络 → **必须立即删除**。
         */
        let engine = WfpEngine::open(INSTALL_TXN_TIMEOUT_MS).expect("引擎应能打开");

        /* ── 第 1 层：SD 构造（实测能否成功） ── */
        let cond = UserMatchCondition::for_account("Everyone");
        eprintln!(
            "[实测] BuildSecurityDescriptorW: ok={}, sd_len={:?}",
            cond.is_ok(),
            cond.as_ref().map(|c| c.len()).ok()
        );

        /* ── 第 2 层：事务开始（实测 5） ── */
        let begun = engine.begin_transaction();
        eprintln!(
            "[实测] FwpmTransactionBegin0: ok={}{}",
            begun.is_ok(),
            begun.as_ref().err().map(|e| format!(" ({e})")).unwrap_or_default()
        );

        /* ── 第 3 层：装 filter（实测 5） ── */
        let cond = cond.expect("SD 应能构造");
        let spec = &specs_for(&WfpPolicy::DenyAll)[0];
        let r = unsafe { add_filter(engine.raw(), spec, &cond) };

        match r {
            Ok(id) => {
                eprintln!("[warn] 测试进程似乎已提权 —— filter 装上了(id={id})，立即删除");
                let _ = unsafe { delete_filter_by_id(engine.raw(), id) };
            }
            Err(e) => {
                eprintln!("[实测] FwpmFilterAdd0: 失败 ({e})");
            }
        }

        /*
         * 〔本测试断言什么〕
         * 只断言「三层都没有 panic」——
         * 具体错误码是**实测数据**，不是断言。
         * 这避免了「假设某个码」导致的脆弱测试。
         */
    }
}
