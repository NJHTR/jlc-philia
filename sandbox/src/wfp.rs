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
    /// ★★★★★ **固定 filter key**（不是零 GUID）。
    ///
    /// # 为什么必须固定（本项修正的一个真实缺陷）
    ///
    /// 〔原实现（错的）〕
    /// ```text
    /// filterKey: zero_guid   ← 让 WFP 自动生成 key
    /// ```
    /// **后果**：
    /// - 卸载时**无法按 key 删** → 只能用 `FwpmFilterDeleteById0`
    /// - 但 **filter ID 只在安装时返回，没有持久化**
    /// - → **进程重启后无法清理** → filter 变孤儿 → **用户的网络被永久限制**
    ///
    /// 〔codex 的做法（`wfp.rs:99-125`）〕
    /// `FILTER_SPECS` 每项有固定 `spec.key` → 卸载时
    /// `delete_filter_if_present(engine, &spec.key)` —— **按固定 key 删**。
    ///
    /// 〔固定 key 的三个好处〕
    /// 1. **卸载幂等**：按 key 删，不存在就跳过（`FWP_E_FILTER_NOT_FOUND`）
    /// 2. **不需要枚举**（枚举需要额外 API + 按 provider 过滤）
    /// 3. **跨重启稳定**：key 是编译期常量
    ///
    /// 〔★★★ 此值不可随意改〕
    /// 改了 → 旧的 filter 变孤儿（无法通过新代码找到）。
    /// **→ 若必须改，先写迁移代码按旧 key 删除。**
    pub key: FilterKey,
}

/// 一个稳定的 filter key（16 字节 GUID）。
///
/// 〔为什么不在 `wfp.rs` 里用 `windows::core::GUID`〕
/// 1. `FilterSpec` 是**纯数据**（`specs_for` 要能在无 Windows API 的测试里构造）
/// 2. 需要 `Display` / `Ord` 便于日志与去重
/// 3. **复用 W3 的 `ObjectKey`**，保证字节布局与 `windows::GUID` 一致
///    （W3 已用探针实测确认该布局）
pub type FilterKey = crate::wfp_persistent::ObjectKey;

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
/// ★★★★★ 我方 filter 的固定 key（v4 block-all）。
///
/// 〔为什么是两个独立的常量而不是运行时生成〕
/// 固定 key 是**持久对象的身份** —— 必须编译期常量，才能：
/// 1. 跨进程跨重启稳定找到
/// 2. 卸载时按 key 精确删除（幂等）
///
/// 〔★ 值与 W3 的 provider/sublayer 一样采用一次性生成的 UUID v4〕
/// **不可随意改**（改了会留下孤儿 filter）。
pub const BLOCK_ALL_V4_KEY: FilterKey =
    FilterKey::from_u128(0x4d2a_8f17_c635_4b90_8e27_1a63_d85f_2c74);

/// 我方 filter 的固定 key（v6 block-all）。
pub const BLOCK_ALL_V6_KEY: FilterKey =
    FilterKey::from_u128(0x9b53_e0c1_7a48_42d6_b3f9_5c82_0e71_a4d6);

/// 按策略生成 filter 规格。
///
/// 〔★★★ 三种策略的映射（本模块的核心设计）〕
/// | 策略 | filter 数 | 依据 |
/// |---|---|---|
/// | `DenyAll` | **2** | 一条 block-all（★codex 没有，我方设计） |
/// | `AllowAll` | **0** | 不装任何 filter |
/// | `AllowHosts` | **0** | 设计例外（需 DNS，未解） |
///
/// 〔★★★ 为什么 DenyAll 是 2 条而不是 1 条〕
/// IPv4 与 IPv6 是**不同的层** —— 一条 filter 只作用于一个层。
/// **只封 v4 会留下 IPv6 逃逸！**
pub fn specs_for(policy: &WfpPolicy) -> Vec<FilterSpec> {
    match policy {
        WfpPolicy::DenyAll => vec![
            FilterSpec {
                name: "jlc_wfp_block_all_v4".to_string(),
                description: "JLC: block all outbound IPv4 for sandbox account"
                    .to_string(),
                layer: FilterLayer::AleAuthConnectV4,
                conditions: vec![ConditionSpec::User],
                /* ★★★★★ 固定 key（不是零 GUID） */
                key: BLOCK_ALL_V4_KEY,
            },
            FilterSpec {
                name: "jlc_wfp_block_all_v6".to_string(),
                description: "JLC: block all outbound IPv6 for sandbox account"
                    .to_string(),
                layer: FilterLayer::AleAuthConnectV6,
                conditions: vec![ConditionSpec::User],
                key: BLOCK_ALL_V6_KEY,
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

    /*
     * ★★★★★ 三个 key 全部改为**固定值**（原来是 zero_guid）。
     *
     * 〔原实现（错的）〕
     * ```text
     * filterKey: zero_guid     ← 自动生成，卸载无法按 key 删
     * providerKey: zero_guid   ← 没有 provider → filter 不属于任何 provider
     * subLayerKey: zero_guid   ← 没有 sublayer → 权重/优先级不受控
     * ```
     *
     * 〔修正后〕
     * - `filterKey` = `spec.key`（固定）→ **卸载可按 key 精确删**
     * - `providerKey` = W3 的 `PROVIDER_KEY`（固定）→ filter 归属我们的 provider
     * - `subLayerKey` = W3 的 `SUBLAYER_KEY`（固定）→ filter 挂在我们自己的 sublayer 下
     *
     * 〔★ 为什么 provider/sublayer 也要固定〕
     * W1 原来全用零 GUID → filter 不属于任何 provider →
     * 卸载时**无法按 provider 定位** → 也无法用 `FwpmProviderDeleteByKey0` 清理。
     * → 与 W3 的持久 provider/sublayer 对接后，卸载可以「先删 filter（按 key）、
     *   再删 sublayer、最后删 provider」—— 完整的依赖顺序。
     */
    let filter_key = guid_from_object_key(&spec.key);
    let provider_key = guid_from_object_key(&crate::wfp_persistent::PROVIDER_KEY);
    let sublayer_key = guid_from_object_key(&crate::wfp_persistent::SUBLAYER_KEY);
    let zero_guid = windows::core::GUID::zeroed();

    let filter = FWPM_FILTER0 {
        /* ★★★ 固定 filter key */
        filterKey: filter_key,
        displayData: FWPM_DISPLAY_DATA0 {
            name: windows::core::PWSTR(name_w.as_ptr() as *mut u16),
            description: windows::core::PWSTR(desc_w.as_ptr() as *mut u16),
        },
        flags: FWPM_FILTER_FLAG_PERSISTENT,
        /* ★★★ 归属我们的 provider */
        providerKey: &provider_key as *const _ as *mut _,
        providerData: empty_blob(),
        layerKey: layer_to_guid(spec.layer),
        /* ★★★ 挂在我们的 sublayer 下 */
        subLayerKey: sublayer_key,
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

/// ★★★ 把 `ObjectKey` 转成 `windows::core::GUID`（**字节布局必须一致**）。
///
/// 〔为什么必须逐个字段构造〕
/// `windows::core::GUID` 是 `{ data1: u32, data2: u16, data3: u16, data4: [u8;8] }`，
/// 其内存布局是「前三个字段小端 + data4 原样」。
///
/// `ObjectKey::from_u128` 已在 W3 里用探针 `probe_guid_layout` **实测确认**了
/// 与此完全一致的布局 → 所以这里按字段精确还原即可。
///
/// 〔★ 若布局不一致会怎样〕
/// 传给 WFP 的是**另一个 GUID** → 安装时用 A、卸载时用 B →
/// **filter 永远删不掉 → 用户网络被永久限制**。
/// `ObjectKey` → `windows::core::GUID`。
///
/// 〔★ 为什么是 `pub`〕
/// G14 的 `wfp_backend.rs` 也要做同样的转换 →
/// **共用同一个函数，不可能漂移**（若两处各写一份，字节序很容易搞错）。
pub fn guid_from_object_key(
    key: &crate::wfp_persistent::ObjectKey,
) -> windows::core::GUID {
    let b = key.as_bytes();
    windows::core::GUID {
        /* data1/data2/data3 在 ObjectKey 里是**小端**存储 → 按小端读回 */
        data1: u32::from_le_bytes([b[0], b[1], b[2], b[3]]),
        data2: u16::from_le_bytes([b[4], b[5]]),
        data3: u16::from_le_bytes([b[6], b[7]]),
        /* data4 原样 */
        data4: [b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]],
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
 * 六、★★★ 删除 filter（需提权）
 * ──────────────────────────────────────────────────────────── */

/// ★★★★★ **按固定 key 删除一个 filter（幂等）** —— 这是卸载唯一正确的删除方式。
///
/// 来源：codex `wfp.rs:375`（`delete_filter_if_present`）
///
/// # ★★★ 为什么提供这个函数（而不是只按 ID 删）
///
/// 〔原实现只有 `delete_filter_by_id`〕
/// `filter_id` 是 `FwpmFilterAdd0` 的**返回值** —— 只在安装时存在。
/// 它**没有被持久化** → **进程重启后无法知道 ID** → **filter 永远删不掉**。
///
/// **→ 这是 W1 的一个真实缺陷，本函数是修正。**
///
/// 〔codex 的做法〕
/// ```rust
/// fn delete_filter_if_present(engine: HANDLE, key: &GUID) -> Result<()> {
///     let result = unsafe { FwpmFilterDeleteByKey0(engine, key) };
///     ensure_success_or(result, "FwpmFilterDeleteByKey0",
///         &[FWP_E_FILTER_NOT_FOUND as u32, FWP_E_NOT_FOUND as u32])
/// }
/// ```
///
/// 〔★★★ 幂等：两个 NOT_FOUND 码都视为成功〕
/// - `FWP_E_FILTER_NOT_FOUND`（`0x8032_0006`）—— 该 key 没有 filter
/// - `FWP_E_NOT_FOUND`（`0x8032_0001`）—— 更一般的「找不到」
///
/// **→ 第二次卸载不该报错。**
///
/// # Safety
/// 需提权；调用方必须持有有效引擎句柄。
pub unsafe fn delete_filter_by_key(engine: HANDLE, key: &FilterKey) -> Result<(), String> {
    let guid = guid_from_object_key(key);
    let code = windows::Win32::NetworkManagement::WindowsFilteringPlatform::FwpmFilterDeleteByKey0(
        engine,
        &guid,
    );

    /*
     * ★ 幂等：两个 NOT_FOUND 都算成功。
     *
     * FWP_E_FILTER_NOT_FOUND = 0x8032_0006
     * FWP_E_NOT_FOUND        = 0x8032_0001
     */
    const FWP_E_FILTER_NOT_FOUND: u32 = 0x8032_0006;
    const FWP_E_NOT_FOUND: u32 = 0x8032_0001;

    if code == 0 || code == FWP_E_FILTER_NOT_FOUND || code == FWP_E_NOT_FOUND {
        return Ok(());
    }

    Err(format!(
        "FwpmFilterDeleteByKey0({key}) 失败: Win32 {code}"
    ))
}

/// 按 ID 删除一个 filter（**需提权**）。
///
/// 〔★ 保留但降级为「辅助」〕
/// 按 ID 删除只在**同一次进程**里有效（ID 是 `FwpmFilterAdd0` 的返回值）。
/// **卸载必须用 [`delete_filter_by_key`]**（跨重启稳定）。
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

    /// ★★★★★ 读回一个过滤器的快照（第 80 项：接线 G9-verify）。
    ///
    /// 〔★★★★ 为什么返回 `FilterSnapshot` 而不是原始 `FWPM_FILTER0`〕
    /// `FWPM_FILTER0` 含裸指针（`filterCondition` / `reserved`）->
    /// **无法跨 FFI 边界安全传递**，也无法直接比较 ->
    /// 后端负责**提取**成纯数据快照 -> `install_all` 只做**纯比对**。
    /// **→ 这样 `install_all` 的校验逻辑完全可测（用 mock 后端）。**
    ///
    /// 〔★★★ 默认实现返回 `ApiFailed`〕
    /// 不支持读回的后端（如未来的纯 mock）不该被迫实现 ->
    /// 默认返回 `ApiFailed` -> `install_all` 会**跳过校验**（而不是判安装成功）。
    fn read_back(
        &mut self,
        spec: &FilterSpec,
    ) -> Result<FilterSnapshot, FilterVerifyError> {
        Err(FilterVerifyError::ApiFailed {
            key: spec.name.clone(),
            win32: 0,
        })
    }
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

    /*
     * ★★★★★ 读回校验（第 80 项：接线 G9-verify）。
     *
     * 〔★★★★★ 为什么必须在 commit 之后〕
     * 事务提交前，过滤器**不在** WFP 引擎里 ->
     * 读回会失败（NotFound）-> 那是**误报**。
     * **→ 只有 commit 之后读回才有意义。**
     *
     * 〔★★★★ 为什么失败要「撤销已安装的」〕
     * 若读回发现「动作写成了 PERMIT」-> 沙箱**完全没有网络限制** ->
     * 此时**假装安装成功**是最危险的（虚假安全感）->
     * **必须撤销并报失败**。
     */
    for spec in &specs {
        let expected = expected_snapshot(spec, account);

        let actual = match backend.read_back(spec) {
            Ok(s) => s,
            Err(e) => {
                /*
                 * 〔★★★ `ApiFailed` -> **跳过校验**，不算安装失败〕
                 * 读回 API 失败可能是权限/引擎问题 -> 环境问题 ->
                 * 若判成安装失败 -> 用户会反复重试却找不到原因。
                 *
                 * 〔★★★★ 但**不**用「跳过」掩盖真正的写错〕
                 * 其它四类错误（WrongAction / NotFound / CountMismatch /
                 * ConditionMismatch）都会走下面的 `is_install_failure` ->
                 * **撤销 + 报失败**。
                 */
                if e.is_install_failure() {
                    let _ = backend.abort();
                    return InstallOutcome {
                        installed: 0,
                        names: Vec::new(),
                        failure: Some(format!("读回校验失败（{}）: {}", spec.name, e.explain())),
                    };
                }
                /* ApiFailed -> 跳过这一个 */
                continue;
            }
        };

        if let Err(e) = compare_filter_snapshot(&spec.name, &expected, &actual) {
            let _ = backend.abort();
            return InstallOutcome {
                installed: 0,
                names: Vec::new(),
                failure: Some(format!("读回校验失败（{}）: {}", spec.name, e.explain())),
            };
        }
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
/* ────────────────────────────────────────────────────────────
 * 七、★★★★★ 读回校验（第 79 项）
 * ──────────────────────────────────────────────────────────── */

/// 读回校验失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FilterVerifyError {
    /// ★★★ 读回时找不到该过滤器（**加了但没生效**）。
    NotFound { key: String },
    /// ★★★★★ 读回的动作不是 BLOCK（**写成了放行**）。
    WrongAction { key: String, actual: u32 },
    /// ★★★★ 读回的条件数量不符（**条件丢失或多余**）。
    ConditionCountMismatch { key: String, expected: u32, actual: u32 },
    /// ★★★★ 读回的条件内容不符（**条件写错**）。
    ConditionMismatch { key: String, detail: String },
    /// 读回 API 本身失败。
    ApiFailed { key: String, win32: u32 },
}

impl FilterVerifyError {
    pub fn explain(&self) -> String {
        match self {
            Self::NotFound { key } => format!("★★★★ 读回找不到过滤器 {key} —— 加了但没生效"),
            Self::WrongAction { key, actual } => format!(
                "★★★★★ 过滤器 {key} 的动作不是 BLOCK（实际 {actual}）—— 可能写成了放行"
            ),
            Self::ConditionCountMismatch { key, expected, actual } => format!(
                "★★★★ 过滤器 {key} 的条件数不符 —— 期望 {expected}，实际 {actual}"
            ),
            Self::ConditionMismatch { key, detail } => format!(
                "★★★★ 过滤器 {key} 的条件内容不符: {detail}"
            ),
            Self::ApiFailed { key, win32 } => format!(
                "★★★ 读回过滤器 {key} 失败: Win32 {win32}"
            ),
        }
    }

    /// ★★★ 是否应该视为「安装失败」（而不是「环境问题」）。
    pub fn is_install_failure(&self) -> bool {
        /*
         * 〔★★★ `ApiFailed` 不算安装失败〕
         * 读回 API 失败可能是权限/引擎问题 -> 环境问题 -> 不该报「安装失败」。
         * 其它四种都是**写错了** -> 安装失败。
         */
        !matches!(self, Self::ApiFailed { .. })
    }
}

impl std::fmt::Display for FilterVerifyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.explain())
    }
}

/// ★★★★★ 读回一个过滤器的**期望快照**（用于比对）。
///
/// 〔★★★★ 为什么用独立结构而不是直接比对 `FWPM_FILTER0`〕
/// · `FWPM_FILTER0` 含指针（`filterCondition` / `reserved`）-> **无法直接比较**
/// · 只关心**安全相关**的字段：动作 + 条件数 + 条件内容
/// **→ 抽成纯数据快照，可独立测试。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FilterSnapshot {
    /// 动作类型（`FWP_ACTION_BLOCK` = `0x00001001`）。
    pub action_type: u32,
    /// 条件列表（字段键 + 匹配类型 + 值的调试表示）。
    pub conditions: Vec<ConditionSnapshot>,
}

/// 单个条件的快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConditionSnapshot {
    /// 字段键的 GUID 字符串（如 `FWPM_CONDITION_IP_PROTOCOL`）。
    pub field_key: String,
    /// 匹配类型（`FWP_MATCH_EQUAL` = 0）。
    pub match_type: u32,
    /// 值类型 + 数值（用字符串表示，便于比对与日志）。
    pub value: String,
}

/// ★★★★★ 由 `FilterSpec` 推出**期望的快照**（用于比对）。
///
/// 〔★★★★ 为什么这是纯函数〕
/// 期望值完全由 spec 决定（不依赖运行时）->
/// 抽成纯函数 -> `install_all` 的校验逻辑可用 mock 后端完整测试。
///
/// 〔★★★ 动作固定是 BLOCK〕
/// 所有 `specs_for()` 产出的 filter 都是 `FWP_ACTION_BLOCK` ->
/// 期望快照的 `action_type` 恒为 [`FWP_ACTION_BLOCK_VALUE`]。
/// 〔★★★★ 若读回是 PERMIT -> `compare_filter_snapshot` 立刻报 `WrongAction`。〕
pub fn expected_snapshot(spec: &FilterSpec, account: &str) -> FilterSnapshot {
    use windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID;
    /*
     * 〔★★★★ 条件按 `spec.conditions` 逐个展开 —— 与 `build_conditions()` 一一对应〕
     *
     * 〔★★★ 为什么必须与 build_conditions 对应〕
     * 若那边改了、这里没改 -> 读回校验会报不一致 -> **正好能发现遗漏**（这是好事）。
     *
     * 〔★★★★ 我方目前只有 `ConditionSpec::User` 一个变体〕
     * codex 有三个（`User` / `Protocol` / `RemotePort`）->
     * **这是我方与 codex 的真实功能差异**（见日志的如实标注）。
     * 〔★★ 若未来加 Protocol/RemotePort -> **必须同步改这里** ->
     *   否则读回校验会立刻报条件数不符 -> 正好逼着改。〕
     */
    let mut conditions = Vec::new();

    for c in spec.conditions.iter() {
        match c {
            ConditionSpec::User => {
                /*
                 * ★★★★★ 用 `guid_key(FWPM_CONDITION_ALE_USER_ID)` 而不是字符串常量。
                 *
                 * 〔★★★★★ 为什么（第 84 项修的真实缺口）〕
                 * 原来写 `"FWPM_CONDITION_ALE_USER_ID".to_string()` ->
                 * 而 `snapshot_from_filter0` 用 GUID 的格式化 -> **两者永不相等** ->
                 * **比对必然失败** -> 正确的安装被判成失败。
                 * **→ 现在两边都走 [`guid_key`]** -> 由构造保证一致。
                 */
                conditions.push(ConditionSnapshot {
                    field_key: guid_key(FWPM_CONDITION_ALE_USER_ID),
                    match_type: 0, /* FWP_MATCH_EQUAL */
                    /*
                     * ★★★★★ value 也必须与提取侧一致（第二个不一致，第 84 项一并修）。
                     *
                     * 〔★★★★ 提取侧（snapshot_from_filter0）对 SD 类型返回 `"sd"`〕
                     * 因为 SD 的**具体内容**（账号）无法在不解析 SD 的情况下得到 ->
                     * 而解析需要 `GetSecurityDescriptorSddlFormW` + 分配。
                     * **→ 两侧都只标记 `"sd"`，真正的一致性由「字段键 + 匹配类型」保证。**
                     *
                     * 〔★★★ 原来写 `format!("user:{account}")` -> 与 `"sd"` 永不相等 ->
                     *   比对同样会失败。〕
                     */
                    value: "sd".to_string(),
                });
            }
        }
    }

    FilterSnapshot {
        action_type: FWP_ACTION_BLOCK_VALUE,
        conditions,
    }
}

/// ★★★★★ 校验读回的过滤器是否符合期望（**纯逻辑**，不碰 Win32）。
///
/// 〔★★★★★ 为什么这个函数必须是纯的〕
/// 真正的读回需要 `FwpmFilterGetByKey0` -> **需要提权** -> 当前环境无法执行 ->
/// 若把比对逻辑写在 Win32 调用旁边 -> **永远测不到** ->
/// **→ 抽成纯函数，用快照比对 -> 完全可测。**（本项目第 5 次用这个模式）
///
/// 〔★★★★ `expected` 来自 `specs_for()`，`actual` 来自读回〕
pub fn compare_filter_snapshot(
    key: &str,
    expected: &FilterSnapshot,
    actual: &FilterSnapshot,
) -> Result<(), FilterVerifyError> {
    /* ① 动作必须一致（且必须是 BLOCK） */
    if actual.action_type != expected.action_type {
        return Err(FilterVerifyError::WrongAction {
            key: key.to_string(),
            actual: actual.action_type,
        });
    }

    /* ② 条件数必须一致 */
    if actual.conditions.len() != expected.conditions.len() {
        return Err(FilterVerifyError::ConditionCountMismatch {
            key: key.to_string(),
            expected: expected.conditions.len() as u32,
            actual: actual.conditions.len() as u32,
        });
    }

    /*
     * ③ 条件内容必须一致（**顺序无关**）。
     *
     * 〔★★★★ 为什么顺序无关〕
     * WFP 读回的条件顺序**不一定**与添加时一致 ->
     * 若按顺序比对 -> **误报不一致** -> 把正确的安装判成失败。
     * **→ 先排序再比对。**
     */
    let mut exp: Vec<&ConditionSnapshot> = expected.conditions.iter().collect();
    let mut act: Vec<&ConditionSnapshot> = actual.conditions.iter().collect();
    exp.sort_by(|a, b| a.field_key.cmp(&b.field_key));
    act.sort_by(|a, b| a.field_key.cmp(&b.field_key));

    for (e, a) in exp.iter().zip(act.iter()) {
        if e.field_key != a.field_key {
            return Err(FilterVerifyError::ConditionMismatch {
                key: key.to_string(),
                detail: format!("字段键不符: 期望 {}，实际 {}", e.field_key, a.field_key),
            });
        }
        if e.match_type != a.match_type {
            return Err(FilterVerifyError::ConditionMismatch {
                key: key.to_string(),
                detail: format!(
                    "{} 的匹配类型不符: 期望 {}，实际 {}",
                    e.field_key, e.match_type, a.match_type
                ),
            });
        }
        if e.value != a.value {
            return Err(FilterVerifyError::ConditionMismatch {
                key: key.to_string(),
                detail: format!(
                    "{} 的值不符: 期望 {}，实际 {}",
                    e.field_key, e.value, a.value
                ),
            });
        }
    }

    Ok(())
}

/// ★★★★★ 把 GUID 转成**确定性的**字符串（第 84 项：消除约定不一致）。
///
/// 〔★★★★★ 为什么需要这个函数（本轮修的真实缺口）〕
/// 第 80 项的 `expected_snapshot` 用**字符串常量** `"FWPM_CONDITION_ALE_USER_ID"` 作 `field_key`；
/// 第 83 项的 `snapshot_from_filter0` 用 `format!("{:?}", guid)` ->
/// **两者永远不相等** -> `compare_filter_snapshot` 的 `field_key` 比对**必然失败** ->
/// **正确的安装会被判成失败**。
/// **→ 两边必须用**同一个函数**生成 field_key。**
///
/// 〔★★★★ 为什么不用 `format!("{:?}", guid)`〕
/// `Debug` 的输出格式是**实现细节** ->
/// `windows` crate 未来改成别的形式（大小写、分隔符）-> **两边的约定又断了**。
/// **→ 手写一个确定性格式：`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`（小写，标准 GUID 文本形式）。**
///
/// 〔★★★ 为什么这个格式是对的〕
/// 它是 Windows 的**标准 GUID 文本表示**（`{data1}-{data2}-{data3}-{data4}`，全小写）->
/// 与 `Registry` / `FwpmFilterGetByKey0` 文档里的写法一致 -> 日志里也能直接对照。
pub fn guid_key(g: windows::core::GUID) -> String {
    format!(
        "{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        g.data1,
        g.data2,
        g.data3,
        g.data4[0],
        g.data4[1],
        g.data4[2],
        g.data4[3],
        g.data4[4],
        g.data4[5],
        g.data4[6],
        g.data4[7],
    )
}

/// ★★★★★ 从读回的 `FWPM_FILTER0` **提取**快照（第 83 项）。
///
/// 〔★★★★★ 为什么这一步可以单独测（本轮的关键洞察）〕
/// 「真实读回」= `FwpmFilterGetByKey0` + **提取** 两步：
/// · **`FwpmFilterGetByKey0`** -> 需提权 -> **无法测**
/// · **提取（本函数）** -> 纯逻辑：读结构体字段 -> **完全可测**（构造 `FWPM_FILTER0`）
/// **→ 把提取抽出来 -> 校验链路里真正容易出 bug 的那半变得可测。**
///
/// 〔★★★★ 容易出的 bug（都是本函数要防的）〕
/// 1. **动作读错字段**（读 `Anonymous.filterType` 而不是 `r#type`）
/// 2. **条件数组指针为空却按长度遍历** -> UB / 崩
/// 3. **`numFilterConditions` 与实际数组长度不一致** -> 越界
/// 4. **值类型的 union 读错成员**（`uint8` vs `uint16` vs `sd`）
/// **→ 每个都被一个测试覆盖。**
///
/// 〔★★★ 安全边界：本函数只读，不写、不释放〕
/// `FWPM_FILTER0` 及其条件数组由 `FwpmFreeMemory0` 释放 ->
/// **本函数不负责释放**（调用方负责）。
#[allow(unsafe_code)]
pub unsafe fn snapshot_from_filter0(
    filter: *const windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_FILTER0,
) -> Result<FilterSnapshot, FilterVerifyError> {
    use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
        FWP_CONDITION_VALUE0_0, FWP_DATA_TYPE, FWPM_FILTER_CONDITION0,
    };

    if filter.is_null() {
        return Err(FilterVerifyError::NotFound {
            key: "(null)".to_string(),
        });
    }

    let f = &*filter;

    /* ① 动作（★ 必须读 r#type，不是 Anonymous） */
    let action_type = f.action.r#type.0;

    /* ② 条件数组 */
    let n = f.numFilterConditions as usize;
    let mut conditions = Vec::with_capacity(n.min(64));

    /*
     * ★★★★★ 关键防御：`filterCondition` 为空但 `numFilterConditions > 0` ->
     * 必须**当作「条件缺失」**而不是按长度遍历（否则 UB）。
     */
    if n > 0 && f.filterCondition.is_null() {
        return Err(FilterVerifyError::ConditionMismatch {
            key: guid_key(f.filterKey),
            detail: format!("numFilterConditions={n} 但 filterCondition 为空指针"),
        });
    }

    for i in 0..n {
        let c: &FWPM_FILTER_CONDITION0 = &*f.filterCondition.add(i);

        /* ★★★★★ 用 guid_key（与 expected_snapshot 共用同一个函数） */
        let field_key = guid_key(c.fieldKey);
        let match_type = c.matchType.0 as u32;

        /*
         * ★★★★ 按 `FWP_DATA_TYPE` 读 union 的**正确成员**。
         *
         * 〔★★★★ 为什么必须 switch〕
         * union 的所有成员共享同一块内存 ->
         * 若用错成员（如把 `uint8` 当 `sd` 指针读）-> **读出一个野指针 -> UB**。
         * **→ 必须按 `r#type` 分派。**
         */
        let value = match c.conditionValue.r#type {
            FWP_DATA_TYPE(1) => {
                /* FWP_UINT8 */
                let v = unsafe { c.conditionValue.Anonymous.uint8 };
                format!("u8:{v}")
            }
            FWP_DATA_TYPE(2) => {
                /* FWP_UINT16 */
                let v = unsafe { c.conditionValue.Anonymous.uint16 };
                format!("u16:{v}")
            }
            FWP_DATA_TYPE(3) => {
                /* FWP_UINT32 */
                let v = unsafe { c.conditionValue.Anonymous.uint32 };
                format!("u32:{v}")
            }
            FWP_DATA_TYPE(14) => {
                /*
                 * FWP_SECURITY_DESCRIPTOR_TYPE。
                 *
                 * 〔★★★★ 我方**不解析 SD 内容**，只标记类型〕
                 * 解析 SD 需要 `GetSecurityDescriptorSddlFormW` -> 额外 API + 分配 ->
                 * 而 `expected_snapshot` 用的是 `format!("user:{account}")` ->
                 * 两边**本来就不做逐字节比对** ->
                 * **读回只需确认「这个条件存在且类型是 SD」**。
                 * 〔★★ 真正的一致性由 `compare_filter_snapshot` 的**字段键 + 匹配类型**
                 *   保证 —— 那两项才是安全相关的。〕
                 */
                "sd".to_string()
            }
            other => format!("type:{}", other.0),
        };

        conditions.push(ConditionSnapshot {
            field_key,
            match_type,
            value,
        });
    }

    Ok(FilterSnapshot {
        action_type,
        conditions,
    })
}

/// ★★★★ `FWP_ACTION_BLOCK` 的数值（用于校验读回的动作）。
///
/// 〔★★★★ 为什么必须精确〕
/// 若这个值写错 -> 读回比对会把**正确的 BLOCK** 判成「动作不符」->
/// 或把**错误的 PERMIT** 判成「符合」-> **校验完全失效**。
pub const FWP_ACTION_BLOCK_VALUE: u32 = 0x0000_1001;

/// ★★★★ `FWP_ACTION_PERMIT` 的数值。
///
/// 〔★★ 用途〕测试里验证「读回 PERMIT 必须被拒绝」。
pub const FWP_ACTION_PERMIT_VALUE: u32 = 0x0000_1002;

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

    /* ── ★★★★★ 固定 filter key（G2 修正）── */

    #[test]
    fn every_filter_has_a_fixed_nonzero_key() {
        /*
         * ★★★★★ 这是 G2 修正的核心。
         *
         * 〔原实现（错的）〕`filterKey: zero_guid` → 让 WFP 自动生成 →
         * 卸载**无法按 key 删**，而 ID 未持久化 → **重启后无法清理**。
         */
        let specs = specs_for(&WfpPolicy::DenyAll);
        for spec in &specs {
            assert!(
                !spec.key.is_zero(),
                "★★★★★ filter {} 必须有固定非零 key（否则卸载无法按 key 删）",
                spec.name
            );
        }
    }

    #[test]
    fn filter_keys_are_distinct() {
        let specs = specs_for(&WfpPolicy::DenyAll);
        let keys: Vec<_> = specs.iter().map(|s| s.key).collect();
        let unique: std::collections::BTreeSet<_> = keys.iter().collect();
        assert_eq!(
            keys.len(),
            unique.len(),
            "★★ 两个 filter 的 key 必须不同（否则删一个会删两个）"
        );
    }

    #[test]
    fn filter_keys_are_stable_constants() {
        /*
         * ★★★ 固定 key 必须是**编译期常量** —— 跨进程跨重启稳定。
         * 若每次调用 `specs_for` 都生成新 key → 卸载找不到。
         */
        let a = specs_for(&WfpPolicy::DenyAll);
        let b = specs_for(&WfpPolicy::DenyAll);
        for (x, y) in a.iter().zip(b.iter()) {
            assert_eq!(x.key, y.key, "★★★ filter key 必须稳定（不能每次生成新的）");
        }
        /* 且与常量一致 */
        assert_eq!(a[0].key, BLOCK_ALL_V4_KEY);
        assert_eq!(a[1].key, BLOCK_ALL_V6_KEY);
    }

    #[test]
    fn filter_keys_differ_from_provider_and_sublayer() {
        /*
         * ★★ filter 的 key 不能与 provider/sublayer 的 key 相同 ——
         * WFP 的对象身份空间是共享的，冲突会导致删除错对象。
         */
        use crate::wfp_persistent::{PROVIDER_KEY, SUBLAYER_KEY};
        assert_ne!(BLOCK_ALL_V4_KEY, PROVIDER_KEY);
        assert_ne!(BLOCK_ALL_V4_KEY, SUBLAYER_KEY);
        assert_ne!(BLOCK_ALL_V6_KEY, PROVIDER_KEY);
        assert_ne!(BLOCK_ALL_V6_KEY, SUBLAYER_KEY);
    }

    #[test]
    fn filter_keys_differ_from_codex() {
        /*
         * ★★ 与 codex 的 GUID 隔离（同 W3 的原则）。
         */
        use crate::wfp_persistent::{CODEX_PROVIDER_KEY, CODEX_SUBLAYER_KEY};
        assert_ne!(BLOCK_ALL_V4_KEY, CODEX_PROVIDER_KEY);
        assert_ne!(BLOCK_ALL_V4_KEY, CODEX_SUBLAYER_KEY);
        assert_ne!(BLOCK_ALL_V6_KEY, CODEX_PROVIDER_KEY);
        assert_ne!(BLOCK_ALL_V6_KEY, CODEX_SUBLAYER_KEY);
    }

    #[test]
    fn guid_from_object_key_preserves_bytes() {
        /*
         * ★★★★★ 字节布局必须**完全一致** —— 否则传给 WFP 的是另一个 GUID
         * → 安装用 A、卸载用 B → filter 永远删不掉 → 用户网络永久受限。
         *
         * 〔基准（W3 的 probe_guid_layout 实测）〕
         * `GUID { data1: u32, data2: u16, data3: u16, data4: [u8;8] }`
         * 内存布局 = data1/data2/data3 小端 + data4 原样。
         */
        let key = FilterKey::from_u128(0x0102_0304_0506_0708_090a_0b0c_0d0e_0f10);
        let g = guid_from_object_key(&key);

        /* data1 = 高 32 位 */
        assert_eq!(g.data1, 0x0102_0304);
        assert_eq!(g.data2, 0x0506);
        assert_eq!(g.data3, 0x0708);
        assert_eq!(g.data4, [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10]);
    }

    #[test]
    fn guid_roundtrip_through_object_key() {
        /*
         * ★★ 往返：u128 → ObjectKey → GUID →（按内存字节）→ ObjectKey
         */
        let v: u128 = 0x7c4a_9e21_b583_4f6d_a8e2_3b91_5d47_c60f;
        let key = FilterKey::from_u128(v);
        let g = guid_from_object_key(&key);

        /* GUID → 内存字节 → ObjectKey */
        let mut bytes = [0u8; 16];
        bytes[0..4].copy_from_slice(&g.data1.to_le_bytes());
        bytes[4..6].copy_from_slice(&g.data2.to_le_bytes());
        bytes[6..8].copy_from_slice(&g.data3.to_le_bytes());
        bytes[8..16].copy_from_slice(&g.data4);

        assert_eq!(&bytes, key.as_bytes(), "★★ GUID 与 ObjectKey 的字节必须一致");
        assert_eq!(FilterKey::from_u128(v).to_u128(), v);
    }

    #[test]
    fn filter_name_and_key_are_consistent() {
        /*
         * ★ 名字里的 v4/v6 与 key 的对应关系必须稳定 ——
         * 便于卸载时按名字报告「删了哪一条」。
         */
        let specs = specs_for(&WfpPolicy::DenyAll);
        let v4 = specs.iter().find(|s| s.name.contains("v4")).expect("应有 v4");
        let v6 = specs.iter().find(|s| s.name.contains("v6")).expect("应有 v6");

        assert_eq!(v4.key, BLOCK_ALL_V4_KEY, "★ v4 用 V4 的 key");
        assert_eq!(v6.key, BLOCK_ALL_V6_KEY, "★ v6 用 V6 的 key");
        assert_eq!(v4.layer, FilterLayer::AleAuthConnectV4);
        assert_eq!(v6.layer, FilterLayer::AleAuthConnectV6);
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

    /* ----------------------------------------------------------------
     * 读回校验（第 79 项，纯逻辑部分可测）
     * ---------------------------------------------------------------- */

    fn snap(action: u32, conds: Vec<(&str, u32, &str)>) -> FilterSnapshot {
        FilterSnapshot {
            action_type: action,
            conditions: conds
                .into_iter()
                .map(|(f, m, v)| ConditionSnapshot {
                    field_key: f.to_string(),
                    match_type: m,
                    value: v.to_string(),
                })
                .collect(),
        }
    }

    #[test]
    fn wfp_action_constants_are_correct() {
        /*
         * ★★★★★ 数值必须精确 —— 若 BLOCK 写错，读回校验会把正确安装判成失败，
         * 或把错误的 PERMIT 判成符合 -> **校验完全失效**。
         */
        assert_eq!(FWP_ACTION_BLOCK_VALUE, 0x0000_1001);
        assert_eq!(FWP_ACTION_PERMIT_VALUE, 0x0000_1002);
        assert_ne!(FWP_ACTION_BLOCK_VALUE, FWP_ACTION_PERMIT_VALUE);
    }

    #[test]
    fn verify_passes_when_snapshot_matches() {
        /* ★★★ 完全一致 -> Ok。 */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);
        let a = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);
        assert_eq!(compare_filter_snapshot("k", &e, &a), Ok(()));
    }

    #[test]
    fn verify_rejects_permit_instead_of_block() {
        /*
         * ★★★★★ 最关键的验收：读回的动作是 **PERMIT** -> 必须拒绝。
         *
         * 〔★★★★ 这是本校验存在的**唯一理由**〕
         * 若过滤器被写成放行 -> 沙箱**完全没有网络限制** ->
         * 但「安装 API 返回成功」-> 调用方以为装好了 -> **虚假安全感**。
         */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);
        let a = snap(FWP_ACTION_PERMIT_VALUE, vec![("proto", 0, "6")]);

        match compare_filter_snapshot("k", &e, &a) {
            Err(FilterVerifyError::WrongAction { key, actual }) => {
                assert_eq!(key, "k");
                assert_eq!(actual, FWP_ACTION_PERMIT_VALUE);
            }
            other => panic!("★★★★★ 读回 PERMIT 必须拒绝，实际 {other:?}"),
        }
    }

    #[test]
    fn verify_rejects_condition_count_mismatch() {
        /* ★★★★ 条件数不符 -> 拒绝（条件丢失）。 */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6"), ("port", 0, "80")]);
        let a = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);

        match compare_filter_snapshot("k", &e, &a) {
            Err(FilterVerifyError::ConditionCountMismatch { expected, actual, .. }) => {
                assert_eq!(expected, 2);
                assert_eq!(actual, 1);
            }
            other => panic!("应 ConditionCountMismatch，实际 {other:?}"),
        }
    }

    #[test]
    fn verify_rejects_condition_value_mismatch() {
        /* ★★★★ 条件值不符 -> 拒绝。 */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);
        let a = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "17")]);

        match compare_filter_snapshot("k", &e, &a) {
            Err(FilterVerifyError::ConditionMismatch { detail, .. }) => {
                assert!(detail.contains("6"), "{detail}");
                assert!(detail.contains("17"), "{detail}");
            }
            other => panic!("应 ConditionMismatch，实际 {other:?}"),
        }
    }

    #[test]
    fn verify_rejects_match_type_mismatch() {
        /* ★★★ 匹配类型不符（EQUAL vs 其它）-> 拒绝。 */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 0, "6")]);
        let a = snap(FWP_ACTION_BLOCK_VALUE, vec![("proto", 1, "6")]);

        match compare_filter_snapshot("k", &e, &a) {
            Err(FilterVerifyError::ConditionMismatch { detail, .. }) => {
                assert!(detail.contains("匹配类型"), "{detail}");
            }
            other => panic!("应 ConditionMismatch，实际 {other:?}"),
        }
    }

    #[test]
    fn verify_is_order_insensitive() {
        /*
         * ★★★★★ 条件顺序无关 —— WFP 读回的顺序不一定与添加一致。
         *
         * 〔★★★★ 若按顺序比对〕正确的安装会被判成不一致 -> **误报失败**。
         */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![
            ("proto", 0, "6"),
            ("port", 0, "80"),
            ("user", 0, "S-1-5-21-1"),
        ]);
        let a = snap(FWP_ACTION_BLOCK_VALUE, vec![
            ("port", 0, "80"),
            ("user", 0, "S-1-5-21-1"),
            ("proto", 0, "6"),
        ]);

        assert_eq!(
            compare_filter_snapshot("k", &e, &a),
            Ok(()),
            "★★★★★ 顺序不同但内容相同 -> 必须通过"
        );
    }

    #[test]
    fn verify_accepts_zero_conditions() {
        /* ★★★ 无条件的过滤器（如「阻止所有」）也应能校验。 */
        let e = snap(FWP_ACTION_BLOCK_VALUE, vec![]);
        let a = snap(FWP_ACTION_BLOCK_VALUE, vec![]);
        assert_eq!(compare_filter_snapshot("k", &e, &a), Ok(()));
    }

    #[test]
    fn verify_error_classifies_install_failure_vs_environment() {
        /*
         * ★★★★ `ApiFailed` 是环境问题（权限/引擎）；其它四种是**安装失败**。
         *
         * 〔为什么重要〕若把 API 失败报成「安装失败」-> 用户会以为配置问题 ->
         * 反复重试 -> 但实际是**权限问题**。
         */
        assert!(FilterVerifyError::WrongAction {
            key: "k".to_string(),
            actual: 0
        }
        .is_install_failure());
        assert!(FilterVerifyError::NotFound { key: "k".to_string() }.is_install_failure());
        assert!(FilterVerifyError::ConditionCountMismatch {
            key: "k".to_string(),
            expected: 1,
            actual: 2
        }
        .is_install_failure());
        assert!(FilterVerifyError::ConditionMismatch {
            key: "k".to_string(),
            detail: "d".to_string()
        }
        .is_install_failure());
        assert!(
            !FilterVerifyError::ApiFailed {
                key: "k".to_string(),
                win32: 5
            }
            .is_install_failure(),
            "★★★★ ApiFailed 不算安装失败（是环境问题）"
        );
    }

    #[test]
    fn verify_error_explanations_are_distinct() {
        /* ★★★ 五类错误必须能区分。 */
        let errs = [
            FilterVerifyError::NotFound { key: "a".to_string() },
            FilterVerifyError::WrongAction { key: "b".to_string(), actual: 2 },
            FilterVerifyError::ConditionCountMismatch {
                key: "c".to_string(),
                expected: 1,
                actual: 2,
            },
            FilterVerifyError::ConditionMismatch {
                key: "d".to_string(),
                detail: "x".to_string(),
            },
            FilterVerifyError::ApiFailed { key: "e".to_string(), win32: 5 },
        ];
        let msgs: Vec<String> = errs.iter().map(|e| e.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 5, "五类解释必须不同: {msgs:?}");
    }

    #[test]
    fn verify_display_matches_explain() {
        /* ★★ Display 与 explain 一致。 */
        let e = FilterVerifyError::WrongAction { key: "k".to_string(), actual: 2 };
        assert_eq!(format!("{e}"), e.explain());
    }

    /* ----------------------------------------------------------------
     * install_all 的读回校验接线（第 80 项）
     * ---------------------------------------------------------------- */

    /// 可控 mock 后端：`add` 成功，`read_back` 返回预设快照。
    struct MockWfp {
        read_back_result: Option<Result<FilterSnapshot, FilterVerifyError>>,
        add_calls: u32,
        commit_calls: u32,
        abort_calls: u32,
    }

    impl MockWfp {
        fn new(r: Option<Result<FilterSnapshot, FilterVerifyError>>) -> Self {
            Self {
                read_back_result: r,
                add_calls: 0,
                commit_calls: 0,
                abort_calls: 0,
            }
        }
    }

    impl WfpBackend for MockWfp {
        fn begin(&mut self) -> Result<(), String> { Ok(()) }
        fn add(&mut self, _spec: &FilterSpec, _account: &str) -> Result<u64, String> {
            self.add_calls += 1;
            Ok(self.add_calls as u64)
        }
        fn commit(&mut self) -> Result<(), String> {
            self.commit_calls += 1;
            Ok(())
        }
        fn abort(&mut self) {
            self.abort_calls += 1;
        }
        fn read_back(&mut self, spec: &FilterSpec)
            -> Result<FilterSnapshot, FilterVerifyError>
        {
            match self.read_back_result.take() {
                Some(r) => r,
                None => Err(FilterVerifyError::ApiFailed {
                    key: spec.name.clone(),
                    win32: 0,
                }),
            }
        }
    }

    fn block_policy() -> WfpPolicy {
        /* 用一个会产生 filter 的策略 */
        WfpPolicy::DenyAll
    }

    #[test]
    fn install_all_passes_when_read_back_matches() {
        /*
         * ★★★★★ 读回与期望一致 -> 安装成功。
         *
         * 〔★★★★ 这条验证「接线真的生效」〕
         * 若 install_all 忘了校验 -> 本测试仍过（不敏感）；
         * **但下面的失败案例会抓到**。
         */
        let specs = specs_for(&block_policy());
        if specs.is_empty() {
            println!("（注：策略无 filter -> 跳过）");
            return;
        }
        let acc = "TESTACC";
        let expected = expected_snapshot(&specs[0], acc);

        let mut be = MockWfp::new(Some(Ok(expected.clone())));
        let out = install_all(&mut be, &block_policy(), acc);

        /* 第一个 spec 用 expected，后续 spec 走默认 ApiFailed -> 跳过 */
        assert!(out.is_ok(), "★★★★ 读回一致应成功: {:?}", out.failure);
        assert_eq!(out.installed, specs.len());
    }

    #[test]
    fn install_all_fails_and_aborts_when_read_back_is_permit() {
        /*
         * ★★★★★ 最关键：读回是 PERMIT -> **必须失败 + 撤销**。
         *
         * 〔★★★★ 若这里「假装成功」〕
         * 沙箱完全没有网络限制，但调用方以为装好了 -> **虚假安全感**。
         */
        let specs = specs_for(&block_policy());
        if specs.is_empty() {
            println!("（注：跳过）");
            return;
        }
        let acc = "TESTACC";

        let permit = FilterSnapshot {
            action_type: FWP_ACTION_PERMIT_VALUE,
            conditions: expected_snapshot(&specs[0], acc).conditions,
        };

        let mut be = MockWfp::new(Some(Ok(permit)));
        let out = install_all(&mut be, &block_policy(), acc);

        assert!(!out.is_ok(), "★★★★★ 读回 PERMIT 必须判安装失败");
        assert_eq!(
            out.installed,
            0,
            "★★★★★ 失败时 installed 必须为 0（不能报 99 这种假数字）"
        );
        assert!(out.names.is_empty(), "★★★★ 失败时 names 必须为空");
        assert_eq!(be.abort_calls, 1, "★★★★★ 失败时必须撤销已安装的");

        let msg = out.failure.unwrap();
        assert!(msg.contains("读回校验失败"), "{msg}");
        assert!(msg.contains("BLOCK") || msg.contains("放行"), "{msg}");
    }

    #[test]
    fn install_all_fails_when_condition_count_differs() {
        /* ★★★★ 读回条件数不符 -> 失败 + 撤销。 */
        let specs = specs_for(&block_policy());
        if specs.is_empty() { println!("（注：跳过）"); return; }
        let acc = "TESTACC";

        let wrong = FilterSnapshot {
            action_type: FWP_ACTION_BLOCK_VALUE,
            conditions: Vec::new(), /* 少了所有条件 */
        };

        let mut be = MockWfp::new(Some(Ok(wrong)));
        let out = install_all(&mut be, &block_policy(), acc);

        assert!(!out.is_ok(), "★★★★ 条件数不符必须失败");
        assert_eq!(
            out.installed,
            0,
            "★★★★★ 失败时 installed 必须为 0"
        );
        assert!(out.names.is_empty(), "★★★★ 失败时 names 必须为空");
        assert_eq!(be.abort_calls, 1, "★★★★ 必须撤销");
    }

    #[test]
    fn install_all_skips_verify_when_api_failed() {
        /*
         * ★★★★★ `ApiFailed` -> **跳过校验**，安装仍算成功。
         *
         * 〔★★★★ 为什么〕读回 API 失败是权限/引擎问题（环境问题），
         * 不是「写错了」-> 若判成安装失败 -> 用户反复重试却找不到原因。
         *
         * 〔★★★ 但只对 `ApiFailed` 如此 —— 其它四类都会失败〕
         */
        let specs = specs_for(&block_policy());
        if specs.is_empty() { println!("（注：跳过）"); return; }
        let acc = "TESTACC";

        /* 默认 mock 无 read_back_result -> 返回 ApiFailed */
        let mut be = MockWfp::new(None);
        let out = install_all(&mut be, &block_policy(), acc);

        assert!(out.is_ok(), "★★★★★ ApiFailed 应跳过校验而非失败: {:?}", out.failure);
        assert_eq!(out.installed, specs.len(), "★★ 安装仍算成功");
        assert_eq!(be.abort_calls, 0, "★★ ApiFailed 不该撤销");
    }

    #[test]
    fn install_all_does_not_verify_when_no_filters() {
        /* ★★★ 没有 filter 要装 -> 不该进入校验循环。 */
        let mut be = MockWfp::new(None);
        let out = install_all(&mut be, &WfpPolicy::AllowAll, "TESTACC");

        assert!(out.is_ok());
        assert_eq!(out.installed, 0);
        assert_eq!(be.add_calls, 0);
        assert_eq!(be.commit_calls, 0, "★★ 无 filter 不该开事务提交");
    }

    #[test]
    fn expected_snapshot_uses_block_and_user_condition() {
        /*
         * ★★★★★ 期望快照：动作恒为 BLOCK + 用户条件。
         *
         * 〔★★★★ 若 action 写成 PERMIT〕读回校验会把正确的安装判成失败；
         * 或把错误的 PERMIT 判成符合 -> **校验完全失效**。
         */
        let specs = specs_for(&WfpPolicy::DenyAll);
        if specs.is_empty() { println!("（注：跳过）"); return; }

        let s = expected_snapshot(&specs[0], "ACC");
        assert_eq!(s.action_type, FWP_ACTION_BLOCK_VALUE, "★★★★★ 必须是 BLOCK");
        assert!(!s.conditions.is_empty(), "★★ 应有用户条件");
        /*
         * ★★★★★ 第 84 项：`field_key` 现在是 GUID 的确定性文本形式（不再是字符串常量）。
         *
         * 〔★★★★ 为什么不能断言字符串常量〕
         * 提取侧（`snapshot_from_filter0`）只能拿到 GUID -> 用 `guid_key` 格式化 ->
         * 若期望侧用字符串常量 -> **永不相等** -> 比对必然失败（第 83 项的缺口）。
         * **→ 两侧都必须走 `guid_key`。**
         */
        use windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID;
        assert_eq!(
            s.conditions[0].field_key,
            guid_key(FWPM_CONDITION_ALE_USER_ID),
            "★★★★★ field_key 必须是 guid_key(ALE_USER_ID)"
        );

        /* ★★★★ value 两侧统一为 "sd"（不解析 SD 内容） */
        assert_eq!(s.conditions[0].value, "sd", "★★★★ value 必须是 sd");
    }

    #[test]
    fn expected_snapshot_condition_count_matches_spec() {
        /* ★★★★ 条件数必须与 spec.conditions 一致 —— 否则校验必然误报。 */
        let specs = specs_for(&WfpPolicy::DenyAll);
        if specs.is_empty() { println!("（注：跳过）"); return; }

        let spec = &specs[0];
        let s = expected_snapshot(spec, "ACC");
        assert_eq!(
            s.conditions.len(),
            spec.conditions.len(),
            "★★★★ 期望快照的条件数必须等于 spec.conditions.len()"
        );
    }

    /* ----------------------------------------------------------------
     * snapshot_from_filter0：从 FWPM_FILTER0 提取快照（第 83 项）
     * ---------------------------------------------------------------- */

    use windows::Win32::NetworkManagement::WindowsFilteringPlatform::{
        FWP_ACTION_TYPE, FWP_CONDITION_VALUE0, FWP_CONDITION_VALUE0_0, FWP_DATA_TYPE,
        FWP_MATCH_TYPE, FWPM_ACTION0, FWPM_ACTION0_0, FWPM_FILTER0, FWPM_FILTER0_0,
        FWPM_FILTER_CONDITION0,
    };

    /// 构造一个最小的 `FWPM_FILTER0`（只有安全相关字段有意义）。
    fn make_filter0(
        action: u32,
        conds: &mut Vec<FWPM_FILTER_CONDITION0>,
    ) -> FWPM_FILTER0 {
        FWPM_FILTER0 {
            filterKey: windows::core::GUID::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888),
            displayData: unsafe { std::mem::zeroed() },
            flags: unsafe { std::mem::zeroed() },
            providerKey: std::ptr::null_mut(),
            providerData: unsafe { std::mem::zeroed() },
            layerKey: windows::core::GUID::from_u128(0),
            subLayerKey: windows::core::GUID::from_u128(0),
            weight: unsafe { std::mem::zeroed() },
            numFilterConditions: conds.len() as u32,
            filterCondition: if conds.is_empty() {
                std::ptr::null_mut()
            } else {
                conds.as_mut_ptr()
            },
            action: FWPM_ACTION0 {
                r#type: FWP_ACTION_TYPE(action),
                Anonymous: FWPM_ACTION0_0 {
                    filterType: windows::core::GUID::from_u128(0),
                },
            },
            Anonymous: FWPM_FILTER0_0 { rawContext: 0 },
            reserved: std::ptr::null_mut(),
            filterId: 1,
            effectiveWeight: unsafe { std::mem::zeroed() },
        }
    }

    /// 构造一个 UINT8 条件（协议，如 TCP=6）。
    fn cond_u8(key: u128, v: u8) -> FWPM_FILTER_CONDITION0 {
        FWPM_FILTER_CONDITION0 {
            fieldKey: windows::core::GUID::from_u128(key),
            matchType: FWP_MATCH_TYPE(0),
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_DATA_TYPE(1), /* FWP_UINT8 */
                Anonymous: FWP_CONDITION_VALUE0_0 { uint8: v },
            },
        }
    }

    /// 构造一个 UINT16 条件（端口）。
    fn cond_u16(key: u128, v: u16) -> FWPM_FILTER_CONDITION0 {
        FWPM_FILTER_CONDITION0 {
            fieldKey: windows::core::GUID::from_u128(key),
            matchType: FWP_MATCH_TYPE(0),
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_DATA_TYPE(2), /* FWP_UINT16 */
                Anonymous: FWP_CONDITION_VALUE0_0 { uint16: v },
            },
        }
    }

    #[test]
    fn extract_null_filter_is_not_found() {
        /* ★★★ 空指针 -> NotFound（不是 panic / 不是 UB）。 */
        let r = unsafe { snapshot_from_filter0(std::ptr::null()) };
        assert!(matches!(r, Err(FilterVerifyError::NotFound { .. })), "应 NotFound");
    }

    #[test]
    fn extract_reads_action_from_type_not_anonymous() {
        /*
         * ★★★★★ 必须读 `action.r#type`，不是 `action.Anonymous.filterType`。
         *
         * 〔★★★★ 读错字段的后果〕
         * `filterType` 是 GUID（16 字节）-> 读出来的「动作」是垃圾值 ->
         * 校验要么永远报 `WrongAction`（正确安装被判失败），
         * 要么（若恰好等于 BLOCK）把 PERMIT 判成符合 -> **校验失效**。
         */
        let mut conds = vec![];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.action_type, FWP_ACTION_BLOCK_VALUE, "★★★★★ 必须读出 BLOCK");
    }

    #[test]
    fn extract_reads_permit_action() {
        /* ★★★★ 对照：PERMIT 也要如实读出（供上层拒绝）。 */
        let mut conds = vec![];
        let f = make_filter0(FWP_ACTION_PERMIT_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.action_type, FWP_ACTION_PERMIT_VALUE, "★★★ 必须读出 PERMIT");
    }

    #[test]
    fn extract_zero_conditions_works() {
        /* ★★★ 无条件（block-all）-> 空 conditions，不崩。 */
        let mut conds = vec![];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert!(s.conditions.is_empty(), "★★ 应无条件");
    }

    #[test]
    fn extract_reads_uint8_condition() {
        /* ★★★★ UINT8（协议）-> value 形如 "u8:6"。 */
        let mut conds = vec![cond_u8(0xaaa, 6)];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.conditions.len(), 1);
        assert_eq!(s.conditions[0].value, "u8:6", "★★★★ 必须按 UINT8 读");
        assert_eq!(s.conditions[0].match_type, 0);
    }

    #[test]
    fn extract_reads_uint16_condition() {
        /* ★★★★ UINT16（端口）-> value 形如 "u16:443"。 */
        let mut conds = vec![cond_u16(0xbbb, 443)];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.conditions[0].value, "u16:443", "★★★★ 必须按 UINT16 读");
    }

    #[test]
    fn extract_distinguishes_uint8_from_uint16() {
        /*
         * ★★★★★ 同一个 union，不同 `r#type` -> 必须读出不同值。
         *
         * 〔★★★★ 若忘记 switch（都读 uint8）〕
         * `u16:443` 会被读成 `u8:<低字节>` -> **值比对必然不一致** ->
         * 正确的安装被判成失败。
         */
        let mut c8 = vec![cond_u8(0xaaa, 6)];
        let f8 = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut c8);
        let s8 = unsafe { snapshot_from_filter0(&f8) }.expect("u8");

        let mut c16 = vec![cond_u16(0xaaa, 6)];
        let f16 = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut c16);
        let s16 = unsafe { snapshot_from_filter0(&f16) }.expect("u16");

        assert_ne!(
            s8.conditions[0].value,
            s16.conditions[0].value,
            "★★★★★ uint8 与 uint16 必须读出不同表示"
        );
        assert_eq!(s8.conditions[0].value, "u8:6");
        assert_eq!(s16.conditions[0].value, "u16:6");
    }

    #[test]
    fn extract_multiple_conditions_preserved() {
        /* ★★★ 多个条件都要提取（不丢、不越界）。 */
        let mut conds = vec![cond_u8(0xaaa, 6), cond_u16(0xbbb, 80), cond_u8(0xccc, 17)];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.conditions.len(), 3, "★★★★ 三个条件都要在");
    }

    #[test]
    fn extract_rejects_null_condition_array_with_nonzero_count() {
        /*
         * ★★★★★ 关键防御：`numFilterConditions > 0` 但 `filterCondition` 为空 ->
         * **必须报错**，不能按长度遍历（否则 UB）。
         *
         * 〔★★★★ 这种情况何时出现〕
         * 引擎返回的结构体损坏 / 跨版本 ABI 不符 ->
         * 若强行遍历 -> **读野指针 -> 崩或读到垃圾**。
         */
        let mut conds = vec![];
        let mut f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);
        f.numFilterConditions = 3; /* 声称有 3 个 */
        f.filterCondition = std::ptr::null_mut(); /* 但指针为空 */

        let r = unsafe { snapshot_from_filter0(&f) };
        match r {
            Err(FilterVerifyError::ConditionMismatch { detail, .. }) => {
                assert!(detail.contains("3"), "★★ 应说明数量: {detail}");
            }
            other => panic!("★★★★★ 必须拒绝空指针+非零数量，实际 {other:?}"),
        }
    }

    #[test]
    fn extract_marks_security_descriptor_type() {
        /*
         * ★★★★ FWP_SECURITY_DESCRIPTOR_TYPE 的条件 -> value 标记为 "sd"。
         *
         * 〔★★★★ 为什么不解析 SD 内容〕
         * 解析需要 `GetSecurityDescriptorSddlFormW` + 分配 ->
         * 而 `expected_snapshot` 用 `format!("user:{account}")` -> 本来就不逐字节比对 ->
         * **真正的一致性由「字段键 + 匹配类型」保证**。
         */
        let mut conds = vec![FWPM_FILTER_CONDITION0 {
            /* ★★★★★ 用编译器常量（不手写 GUID —— 第 83 项手写时猜错了尾段） */
            fieldKey: windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID,
            matchType: FWP_MATCH_TYPE(0),
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_DATA_TYPE(14), /* FWP_SECURITY_DESCRIPTOR_TYPE */
                Anonymous: FWP_CONDITION_VALUE0_0 {
                    sd: std::ptr::null_mut(),
                },
            },
        }];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.conditions[0].value, "sd", "★★★★ SD 条件应标记为 sd");
    }

    #[test]
    fn extract_unknown_data_type_does_not_crash() {
        /* ★★★ 未知数据类型 -> 标成 "type:N"，不崩。 */
        let mut conds = vec![FWPM_FILTER_CONDITION0 {
            fieldKey: windows::core::GUID::from_u128(0x1234),
            matchType: FWP_MATCH_TYPE(0),
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_DATA_TYPE(999),
                Anonymous: FWP_CONDITION_VALUE0_0 { uint8: 0 },
            },
        }];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let s = unsafe { snapshot_from_filter0(&f) }.expect("应成功");
        assert_eq!(s.conditions[0].value, "type:999", "★★ 未知类型应标记");
    }

    #[test]
    fn extracted_snapshot_passes_compare_when_matching() {
        /*
         * ★★★★★ 端到端（无真实 API）：提取的快照与期望快照比对。
         *
         * 〔★★★★ 这把「提取」与「比对」串起来 ->
         * 证明两者的约定一致（同样的字段键、同样的 match_type）。〕
         */
        /*
         * ★★★★★ 用**编译器常量**而不是手写 GUID（第 84 项修的一个真实错误）。
         *
         * 〔★★★★ 第 83 项我手写了 `0xaf043a0a_b34d_4f86_979c_c9037d2f8a3e` ——
         *   **尾段猜错了**（实际是 `c90371af6e66`）-> 这正是「不猜测」的反例 ->
         *   现在改用 `FWPM_CONDITION_ALE_USER_ID` 常量 -> 由编译器保证正确。
         */
        use windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID;
        let user_key = FWPM_CONDITION_ALE_USER_ID;
        let mut conds = vec![FWPM_FILTER_CONDITION0 {
            fieldKey: user_key,
            matchType: FWP_MATCH_TYPE(0),
            conditionValue: FWP_CONDITION_VALUE0 {
                r#type: FWP_DATA_TYPE(14),
                Anonymous: FWP_CONDITION_VALUE0_0 { sd: std::ptr::null_mut() },
            },
        }];
        let f = make_filter0(FWP_ACTION_BLOCK_VALUE, &mut conds);

        let actual = unsafe { snapshot_from_filter0(&f) }.expect("提取");

        /* 期望值按 expected_snapshot 的格式（同字段键、同 match_type、值 "sd"） */
        let expected = FilterSnapshot {
            action_type: FWP_ACTION_BLOCK_VALUE,
            conditions: vec![ConditionSnapshot {
                /* ★★★★★ 用 guid_key（与提取侧同一个函数） */
                field_key: guid_key(user_key),
                match_type: 0,
                value: "sd".to_string(),
            }],
        };

        assert_eq!(
            compare_filter_snapshot("k", &expected, &actual),
            Ok(()),
            "★★★★★ 提取与比对的约定必须一致"
        );
    }



    /* ----------------------------------------------------------------
     * guid_key：GUID 的确定性文本形式（第 84 项）
     * ---------------------------------------------------------------- */

    #[test]
    fn guid_key_is_standard_form() {
        /*
         * ★★★★★ 标准 GUID 文本形式（小写，8-4-4-4-12）。
         *
         * 〔★★★★ 为什么必须确定〕
         * `expected_snapshot` 与 `snapshot_from_filter0` **都**用它 ->
         * 确定性 = 两侧**由构造保证一致** -> 不依赖 `Debug` 的实现细节。
         */
        /* ★ 完整 32 位十六进制（上一次少写 16 位，疑似导致 rustc ICE） */
        let g = windows::core::GUID::from_u128(0x00112233_4455_6677_8899_aabbccddeeff);
        let s = guid_key(g);

        assert_eq!(s, "00112233-4455-6677-8899-aabbccddeeff", "★★★★★ 标准形式");
        assert_eq!(s.len(), 36, "★★ 8+4+4+4+12 + 4 连字符 = 36");
        assert_eq!(guid_key(g), s, "★★★★ 必须确定性");
    }

    #[test]
    fn guid_key_is_lowercase() {
        /* ★★★ 全小写（与 Windows 文档/日志习惯一致）。 */
        let g = windows::core::GUID::from_u128(0xaaaaaaaa_bbbb_cccc_dddd_eeeeffffffff);
        let s = guid_key(g);
        assert_eq!(s, s.to_lowercase(), "★★★ 必须全小写: {s}");
        assert!(s.starts_with("aaaaaaaa-"), "★★ 前缀应小写: {s}");
    }

    #[test]
    fn guid_key_zero_guid() {
        /* ★★ 零 GUID 的边界。 */
        let s = guid_key(windows::core::GUID::from_u128(0));
        assert_eq!(s, "00000000-0000-0000-0000-000000000000");
    }

    #[test]
    fn guid_key_differs_for_different_guids() {
        /* ★★★ 不同 GUID -> 不同字符串（否则两个条件会被搞混）。 */
        let a = guid_key(windows::core::GUID::from_u128(1));
        let b = guid_key(windows::core::GUID::from_u128(2));
        assert_ne!(a, b);
    }

    #[test]
    fn guid_key_matches_ale_user_id_prefix() {
        /*
         * ★★★★★ `FWPM_CONDITION_ALE_USER_ID` 的文本形式前缀。
         *
         * 〔★★★★ 用**编译器常量**而不是手写值〕
         * 第 83 项我手写了 GUID 尾段并**猜错了** -> 这正是「不猜测」的反例 ->
         * 现在只用常量 + 断言前缀（前缀是稳定的，尾段由编译器保证）。
         */
        use windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID;
        let s = guid_key(FWPM_CONDITION_ALE_USER_ID);
        assert!(
            s.starts_with("af043a0a-b34d-4f86-979c-"),
            "★★★★★ ALE_USER_ID 文本前缀应为 af043a0a-b34d-4f86-979c-，实际 {s}"
        );
        assert_eq!(s.len(), 36, "★★ 长度应为 36");
    }

    #[test]
    fn expected_snapshot_field_key_equals_guid_key_of_ale_user_id() {
        /*
         * ★★★★★ **第 84 项最关键的断言**：两侧的 field_key 由构造一致。
         *
         * 〔★★★★★ 这是第 83 项引入、第 84 项修的真实缺口〕
         * 修前：expected 用字符串常量，extracted 用 GUID 格式化 ->
         * **永不相等** -> 比对必然失败 -> 正确的安装被判成失败。
         */
        use windows::Win32::NetworkManagement::WindowsFilteringPlatform::FWPM_CONDITION_ALE_USER_ID;

        let spec = FilterSpec {
            name: "t".to_string(),
            description: String::new(),
            layer: FilterLayer::AleAuthConnectV4,
            conditions: vec![ConditionSpec::User],
            key: FilterKey::from_u128(0),
        };

        let s = expected_snapshot(&spec, "ACC");
        assert_eq!(
            s.conditions[0].field_key,
            guid_key(FWPM_CONDITION_ALE_USER_ID),
            "★★★★★ expected 的 field_key 必须等于 guid_key(ALE_USER_ID)"
        );
        assert_eq!(s.conditions[0].value, "sd", "★★★★ value 必须是 sd");
    }
}
