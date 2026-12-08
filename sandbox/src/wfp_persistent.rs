//! W3：WFP **会话级**持久化语义（与 W1 的对象级 PERSISTENT 区分）。
//!
//! 〔必须先说清 W3 与 W1 的区别，避免重复〕
//!
//! | 层面 | 标志 | 作用 |
//! |---|---|---|
//! | **对象**（W1） | `FWPM_*_FLAG_PERSISTENT` | 对象写入持久存储（跨会话保留） |
//! | **会话**（W3） | `FWPM_SESSION_FLAG_DYNAMIC` | 引擎关闭时**自动删除**本会话加的对象 |
//!
//! 〔★★★ 两者的关系（本项的核心）〕
//! - 若设 `DYNAMIC` → 引擎关闭时**无论对象是否 PERSISTENT** 都可能被清（会话作用域优先）
//! - 若**不设** `DYNAMIC`（codex 的做法）→ 会话不加作用域限制 → `PERSISTENT` 才真正生效
//!
//! **→ 「不设 DYNAMIC」是 `PERSISTENT` 能生效的**前提**。**
//!
//! 〔源码依据〕
//! codex `wfp.rs`（413 行）：
//!   · `:72`（`PROVIDER_KEY` —— 固定 GUID）
//!   · `:73`（`SUBLAYER_KEY` —— 固定 GUID）
//!   · `:68`（★★★★★ 注释："These values are Codex-owned identities; do not
//!     regenerate them unless we intentionally want to orphan old objects
//!     and create a new WFP namespace."）
//!   · `:132`（`Engine::open` —— **只设 `txnWaitTimeoutInMSec`，不设 `flags`**）
//!   · `:102`（`remove_wfp_filters` —— 卸载用 **1_000ms** 短超时）
//!   · `:256`（`ensure_provider` —— `FWPM_PROVIDER_FLAG_PERSISTENT` + 幂等）
//!   · `:275`（`ensure_sublayer` —— `FWPM_SUBLAYER_FLAG_PERSISTENT` + `weight: 0x8000`）
//!   · `:375`（`delete_filter_if_present` —— `NOT_FOUND` 视为成功）
//!
//! 〔★★★ 实测依据（`probe_wfp_filter` / `probe_acl_wfp`，此前已跑）〕
//! `FwpmFilterAdd0` → **5 = ACCESS_DENIED**（unelevated）
//! → 安装/卸载持久对象**都需要提权** → 本项只做**逻辑层**。
//!
//! 〔★★★★★ 实测尝试（设计文档 §八，三条路径全部受阻）〕
//! | 尝试 | 结果 |
//! |---|---|
//! | `netsh wfp show state` | **需要管理员** |
//! | PowerShell 枚举 `HKLM\SYSTEM\...\BFE\Parameters\Policy\Persistent` | **键存在但子键被拒** |
//! | .NET Registry API（绕过 PS 限制） | **同样被拒** |
//!
//! **→ 「持久对象是否跨重启保留」确认无法在本会话验证。**

use std::fmt;

/* ────────────────────────────────────────────────────────────
 * 一、★★★★★ 会话标志（本项的核心）
 * ──────────────────────────────────────────────────────────── */

/// `FWPM_SESSION_FLAG_DYNAMIC` 的值。
///
/// 〔实测确认（设计文档 §一）〕
/// ```text
/// FWPM_SESSION_FLAG_DYNAMIC       = 1
/// FWPM_PROVIDER_FLAG_PERSISTENT   = 1
/// FWPM_FILTER_FLAG_PERSISTENT     = 1
/// FWPM_SUBLAYER_FLAG_PERSISTENT   = 1
/// ```
///
/// 〔★★★ 注意：四个常量值都是 1，但它们是**不同类型/不同结构字段**的标志，
/// 不是同一个位掩码 —— 不要混用。〕
pub const FWPM_SESSION_FLAG_DYNAMIC: u32 = 1;

/// 我方会话标志（**必须是 0**）。
///
/// 〔★★★★★ 为什么绝对不能设 `DYNAMIC`〕
/// 因果链：
/// ```text
/// ① 安装发生在**提权 helper 进程**里（S1）
/// ② 强制发生在**之后的沙箱运行时进程**里
/// ③ 若会话是 DYNAMIC → helper 退出时引擎关闭 → 规则被删 → **沙箱无网络限制**
/// ```
/// **→ 安全完全失效，且用户看不见（只是「网络能用」）。**
pub const OUR_SESSION_FLAGS: u32 = 0;

/// 检查会话标志是否满足持久化要求。
///
/// 〔★★ 为什么需要这个检查函数〕
/// codex 靠「不写 `session.flags`」隐式保证（`zeroed()` = 0）。
/// 但那**没有防护** —— 将来有人加一行 `session.flags = DYNAMIC` 就悄悄破坏了安全。
///
/// **→ 我方把「必须是 0」变成**可测试的显式检查**。**
pub fn check_session_is_persistent(flags: u32) -> Result<(), String> {
    if flags & FWPM_SESSION_FLAG_DYNAMIC != 0 {
        return Err(format!(
            "★★★ WFP 会话被设为 DYNAMIC（flags={flags:#x}）—— \
             这会让提权 helper 退出时**删掉所有防火墙规则** → 沙箱无网络限制。\
             必须保持 flags=0（持久会话）"
        ));
    }
    Ok(())
}

/// 卸载时的事务等待超时（毫秒）。
///
/// 来源：codex `wfp.rs:104`（`Engine::open(1_000)`）
///
/// 〔★ 为什么卸载用短超时（与 W1 的 `UNINSTALL_TXN_TIMEOUT_MS` 同源）〕
/// codex 注释：
/// > "Leave time for other cleanup if a WFP policy writer holds the transaction lock."
///
/// **→ 卸载时不能长时间阻塞**（用户正在卸载）。
pub const UNINSTALL_TXN_TIMEOUT_MS: u32 = 1_000;

/// 安装时的事务等待超时（毫秒）。
///
/// 来源：codex `wfp.rs:93`（`Engine::open(INFINITE)`）
pub const INSTALL_TXN_TIMEOUT_MS: u32 = u32::MAX; /* INFINITE */

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 持久对象身份（固定 GUID）
 * ──────────────────────────────────────────────────────────── */

/// 一个稳定的对象标识（16 字节 GUID）。
///
/// 〔★ 为什么自己定义而不是用 `windows::core::GUID`〕
/// 1. 需要 `Display` 显示成可读形式（便于日志/诊断）
/// 2. 纯数据，可在无 Windows API 的测试里构造
/// 3. 需要 `Ord` 便于放进集合
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ObjectKey {
    bytes: [u8; 16],
}

impl ObjectKey {
    /// 由 `u128` 构造（**与 `windows::core::GUID::from_u128` 二进制兼容**）。
    ///
    /// # ★★★★★ 字节布局（实测确认，`probe_guid_layout`）
    ///
    /// 〔我原本的错误假设〕
    /// `from_u128(x)` = `x.to_le_bytes()` —— **错**。
    /// 这导致 `display()` 输出 `a6496f41-e5d1-9117-...` 而不是期望的
    /// `2e31d31c-3948-4753-...`（字节序被颠倒了两次）。
    ///
    /// 〔实测（探针输出）〕
    /// ```text
    /// 输入 u128 = 0x01020304_0506_0708_090a_0b0c_0d0e_0f10
    /// data1 = 0x01020304   ← 取 u128 的**高 32 位**（大端解释）
    /// data2 = 0x0506       ← 次 16 位
    /// data3 = 0x0708       ← 再 16 位
    /// data4 = [09,0a,...,10]  ← 剩余 8 字节原样
    ///
    /// 内存布局 = [04,03,02,01, 06,05, 08,07, 09,0a,0b,0c,0d,0e,0f,10]
    ///            ← data1/data2/data3 以**小端**存储（x86 上 u32/u16 的自然字节序）
    /// ```
    ///
    /// 〔规律（两条）〕
    /// ① **逻辑值**按**大端**拆分成 4+2+2+8 → `data1/data2/data3/data4`
    /// ② **内存**里 `data1/data2/data3` 按**小端**存储，`data4` **原样**存储
    ///
    /// 〔★ 为什么必须二进制兼容〕
    /// 这个 `ObjectKey` 最终要传给 `FwpmProviderAdd0` / `FwpmSubLayerAdd0`
    /// 的 `providerKey` / `subLayerKey` 字段（那是 `windows::core::GUID`）。
    /// 若字节布局不同 → **传给 WFP 的是另一个 GUID** → 卸载时找不到对象 →
    /// **持久对象变孤儿，永远无法清理**。
    pub const fn from_u128(v: u128) -> Self {
        let be = v.to_be_bytes(); /* 大端：高位在前 */
        let mut bytes = [0u8; 16];

        /* ① data1 = 高 32 位，**小端**存放 */
        bytes[0] = be[3];
        bytes[1] = be[2];
        bytes[2] = be[1];
        bytes[3] = be[0];

        /* ② data2 = 次 16 位，**小端**存放 */
        bytes[4] = be[5];
        bytes[5] = be[4];

        /* ③ data3 = 再 16 位，**小端**存放 */
        bytes[6] = be[7];
        bytes[7] = be[6];

        /* ④ data4 = 剩余 8 字节，**原样**存放 */
        bytes[8] = be[8];
        bytes[9] = be[9];
        bytes[10] = be[10];
        bytes[11] = be[11];
        bytes[12] = be[12];
        bytes[13] = be[13];
        bytes[14] = be[14];
        bytes[15] = be[15];

        Self { bytes }
    }

    /// 转回 `u128`（`from_u128` 的逆运算）。
    pub const fn to_u128(&self) -> u128 {
        let b = &self.bytes;
        /* 逆运算：先还原大端序列 */
        let be = [
            b[3], b[2], b[1], b[0],
            b[5], b[4],
            b[7], b[6],
            b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15],
        ];
        u128::from_be_bytes(be)
    }

    /// 原始字节。
    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.bytes
    }

    /// 是否为零 GUID。
    ///
    /// 〔★ 为什么需要检查〕
    /// W1 的实现里 `filterKey: zero_guid` —— 意味着**filter 用自动生成的 key**
    /// （不是固定 key）。→ 卸载时**不能按 key 删 filter**，必须按
    /// `provider + sublayer` 或枚举删除。
    /// **→ 这是一个真实的差异，见 §四。**
    pub fn is_zero(&self) -> bool {
        self.bytes.iter().all(|b| *b == 0)
    }
}

impl fmt::Display for ObjectKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        /* GUID 的标准显示格式：按字节大端分组 */
        let b = &self.bytes;
        write!(
            f,
            "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
            b[3], b[2], b[1], b[0],
            b[5], b[4],
            b[7], b[6],
            b[8], b[9],
            b[10], b[11], b[12], b[13], b[14], b[15]
        )
    }
}

/// 我方 provider 的固定 GUID。
///
/// 〔★★★★★ 为什么必须是固定值，且**不能与 codex 相同**〕
///
/// **① 为什么固定**
/// 持久对象跨进程跨重启存在 → 必须能稳定找到它们才能更新/卸载。
///
/// **② 为什么不能复用 codex 的**（codex `:68` 注释的精神）
/// codex 注释：
/// > "These values are Codex-owned identities; do not regenerate them unless
/// >  we intentionally want to orphan old objects and create a new WFP namespace."
///
/// 若我方与 codex 用**相同**的 GUID：
/// - 用户同时装了 codex 与 jlc → **互相删除对方的规则**
/// - 更糟：codex 卸载时删掉 provider → 我方的 filter 变成**孤儿**
///
/// **→ 必须用不同的 GUID。**
///
/// 〔★★★ 此值不可改〕
/// 改了 → 旧的持久对象变成**孤儿**（留在系统里，无法通过新代码找到）。
/// **→ 若必须改，先写迁移代码删除旧 GUID 的对象。**
///
/// 〔★ 值来源〕
/// 这是一次性生成的 UUID v4 值，硬编码在此。
/// **与 codex 的 `0x2e31d31c_3948_4753_9117_e5d1a6496f41` 不同。**
pub const PROVIDER_KEY: ObjectKey = ObjectKey::from_u128(0x7c4a_9e21_b583_4f6d_a8e2_3b91_5d47_c60f);

/// 我方 sublayer 的固定 GUID。
///
/// **与 codex 的 `0xe65054fd_4d32_4c7c_95ef_621f0cf6431a` 不同。**
pub const SUBLAYER_KEY: ObjectKey = ObjectKey::from_u128(0x1f8b_5d3a_c942_47e1_9b60_2fa8_7d35_e4c2);

/// sublayer 权重。
///
/// 来源：codex `wfp.rs:290`（`weight: 0x8000`）
pub const SUBLAYER_WEIGHT: u16 = 0x8000;

/// codex 的 PROVIDER_KEY（**仅用于测试「我方不能与它相同」**）。
pub const CODEX_PROVIDER_KEY: ObjectKey =
    ObjectKey::from_u128(0x2e31_d31c_3948_4753_9117_e5d1_a649_6f41);

/// codex 的 SUBLAYER_KEY（同上）。
pub const CODEX_SUBLAYER_KEY: ObjectKey =
    ObjectKey::from_u128(0xe650_54fd_4d32_4c7c_95ef_621f_0cf6_431a);

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 持久对象清单
 * ──────────────────────────────────────────────────────────── */

/// 持久对象的种类。
///
/// 〔★★★ 删除顺序由这个枚举的**声明顺序**决定〕
/// WFP 的对象有**依赖关系**：
/// ```text
/// provider  ←── sublayer  ←── filter
/// ```
/// **→ 必须先删 filter，再删 sublayer，最后删 provider。**
/// 若顺序错了 → 删 sublayer 时仍有 filter 引用它 → **失败**。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ObjectKind {
    /// filter（依赖 sublayer）。
    Filter,
    /// sublayer（依赖 provider）。
    Sublayer,
    /// provider（无依赖）。
    Provider,
}

impl ObjectKind {
    /// 删除顺序（**filter → sublayer → provider**）。
    ///
    /// 来源：codex `wfp.rs:102`（`remove_wfp_filters` 的实际顺序）
    pub const fn removal_order() -> &'static [ObjectKind] {
        &[Self::Filter, Self::Sublayer, Self::Provider]
    }

    /// 安装顺序（**provider → sublayer → filter**，与删除相反）。
    ///
    /// 来源：codex `wfp.rs:93`（`install_wfp_filters_for_account` 的实际顺序）
    pub const fn install_order() -> &'static [ObjectKind] {
        &[Self::Provider, Self::Sublayer, Self::Filter]
    }

    pub const fn name(&self) -> &'static str {
        match self {
            Self::Filter => "filter",
            Self::Sublayer => "sublayer",
            Self::Provider => "provider",
        }
    }

    /// 对应的「未找到」错误码（幂等的关键）。
    ///
    /// 来源：codex `wfp.rs:112-121` / `:375-384`
    pub const fn not_found_code(&self) -> u32 {
        match self {
            /* FWP_E_FILTER_NOT_FOUND */
            Self::Filter => 0x8032_0006,
            /* FWP_E_SUBLAYER_NOT_FOUND */
            Self::Sublayer => 0x8032_0003,
            /* FWP_E_PROVIDER_NOT_FOUND */
            Self::Provider => 0x8032_0002,
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★★★ 一个真实差异：filter 用固定 key 还是自动 key
 * ──────────────────────────────────────────────────────────── */

/// filter 的 key 策略。
///
/// 〔★★★★★ 这是一个真实的差异，必须明确〕
///
/// **codex 的做法**（`wfp.rs:99-125`）：
/// - `FILTER_SPECS` 的每一项有**固定的 `spec.key`**
/// - 卸载时 `delete_filter_if_present(engine, &spec.key)` —— **按固定 key 删**
///
/// **我方 W1 的做法**（`sandbox/src/wfp.rs` 的 `add_filter`）：
/// - `filterKey: zero_guid` —— **让 WFP 自动生成 key**
/// - 卸载时**无法按 key 删**
///
/// 〔★★★ 后果〕
/// | 策略 | 卸载方式 | 优点 | 缺点 |
/// |---|---|---|---|
/// | **固定 key**（codex） | 按 key 精确删 | 简单、幂等 | 需要预先定义 key 列表 |
/// | **自动 key**（我方 W1） | **必须枚举/按 provider 删** | 安装简单 | 卸载复杂 |
///
/// **→ 本项必须给出结论：改成固定 key 更正确。**
///
/// 〔为什么固定 key 更好〕
/// 1. **卸载幂等**：按 key 删，不存在就跳过（`FWP_E_FILTER_NOT_FOUND`）
/// 2. **不需要枚举**（枚举需要额外 API + 过滤 provider）
/// 3. **跨重启稳定**：key 是编译期常量
///
/// 〔★ 这是我方 W1 的一个真实缺陷〕
/// W1 用 `zero_guid` → 卸载只能用 `delete_filter_by_id`（需要先知道 ID，
/// 但 ID 只在安装时返回，**没有持久化**）→ **重启后无法删除**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterKeyStrategy {
    /// 固定 key（推荐，codex 的做法）。
    Fixed,
    /// 自动生成 key（W1 的做法 —— **已知缺陷**）。
    Auto,
}

impl FilterKeyStrategy {
    /// 卸载是否可按 key 精确删除。
    pub fn supports_key_deletion(&self) -> bool {
        matches!(self, Self::Fixed)
    }

    /// 说明（用于诊断）。
    pub fn explain(&self) -> &'static str {
        match self {
            Self::Fixed => "固定 key：卸载可按 key 精确删除（幂等）",
            Self::Auto => {
                "★★ 自动 key：卸载无法按 key 删除（ID 未持久化）→ 重启后无法清理"
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 五、★★ 后端抽象（便于测试）
 * ──────────────────────────────────────────────────────────── */

/// 持久对象操作的后端。
///
/// 〔★★ 为什么用 trait〕
/// 真实安装/卸载需要**提权**（实测 `FwpmFilterAdd0` → 5）→ 无法在本会话真实执行。
/// → 抽象后：**顺序/幂等/事务**逻辑可完整测试。
pub trait PersistentBackend {
    /// 打开引擎会话（返回实际使用的 flags，供校验）。
    fn open_engine(&mut self, txn_timeout_ms: u32) -> Result<u32, String>;
    /// 确保对象存在（幂等：已存在算成功）。
    fn ensure_object(&mut self, kind: ObjectKind, key: ObjectKey) -> Result<(), String>;
    /// 删除对象（幂等：不存在算成功）。
    fn delete_object(&mut self, kind: ObjectKind, key: ObjectKey) -> Result<(), String>;
    /// 开始事务。
    fn begin(&mut self) -> Result<(), String>;
    /// 提交事务。
    fn commit(&mut self) -> Result<(), String>;
    /// 回滚事务。
    fn abort(&mut self);
    /// ★★★★★ 确保 **filter** 存在（幂等：已存在则先删再装）。
    ///
    /// 〔★★★ G11：为什么需要这个方法〕
    /// 原来的 `ensure_object(ObjectKind::Filter, key)` **只接受 key** →
    /// 无法创建带**条件**的真实 filter（需要用户 SD、层、动作等）。
    /// → 真实 filter 必须传完整 [`FilterSpec`]。
    ///
    /// 〔★ 为什么是「先删再装」而不是「已存在就跳过」〕
    /// 来源：codex `wfp.rs:93`（`delete_filter_if_present` → `add_filter`）
    /// codex 每次都先按 key 删掉旧 filter 再重建 ——
    /// 因为 filter 的**条件可能变了**（账号变了、策略变了），
    /// 只跳过会留下**旧条件**的 filter → 网络限制作用于错误的账号。
    ///
    /// 〔★★ 但「删除不存在」必须幂等〕
    /// 首次安装时 filter 不存在 → `FWP_E_FILTER_NOT_FOUND` 视为成功。
    /// 见 [`crate::wfp::delete_filter_by_key`]。
    fn ensure_filter(
        &mut self,
        spec: &crate::wfp::FilterSpec,
        account: &str,
        provider_key: ObjectKey,
        sublayer_key: ObjectKey,
    ) -> Result<(), String>;
}

/// 安装的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallResult {
    /// 安装的 filter 数。
    pub filters: usize,
    /// 会话 flags（必须为 0）。
    pub session_flags: u32,
}

/// ★ 安装所有持久对象（**provider → sublayer → filter**，事务性）。
///
/// 来源：codex `wfp.rs:93`（`install_wfp_filters_for_account`）
///
/// # ★★★ 三个必须照抄的点
///
/// **① 会话必须持久（flags = 0）**
/// 见 [`check_session_is_persistent`]。
///
/// **② 安装顺序：provider → sublayer → filter**
/// 依赖关系决定的 —— 后建的引用先建的。
///
/// **③ 事务性：全部成功才 commit**
/// 若只装了一半 → 网络限制**部分生效** → 用户看到「有时能连有时不能」。
pub fn install_persistent(
    backend: &mut dyn PersistentBackend,
    specs: &[crate::wfp::FilterSpec],
    account: &str,
) -> Result<InstallResult, String> {
    /*
     * ★★★★★ G11：合并 W1 的真实 filter 规格 + W3 的依赖顺序。
     *
     * 〔原来两个函数各缺一半〕
     * · W1 的 `install_all` 有真实 `FilterSpec`（含条件/层/动作），
     *   但**不建 provider/sublayer** → `FwpmFilterAdd0` 可能失败。
     * · W3 的 `install_persistent` 有正确依赖顺序（provider → sublayer → filter），
     *   但 `ensure_object(Filter, key)` **只接受 key** → 无法创建带条件的 filter。
     *
     * **→ 本函数把两者合并：W3 的顺序 + W1 的规格。**
     */

    /* ① 打开**持久**会话 */
    let flags = backend.open_engine(INSTALL_TXN_TIMEOUT_MS)?;
    check_session_is_persistent(flags)?;

    /* ② 开事务（全或无） */
    backend.begin()?;

    /*
     * ③ 按**依赖顺序**安装。
     *
     * 〔★ 顺序为什么不能变〕
     * filter 引用 provider 与 sublayer →
     * 先建 filter 会因「引用的对象不存在」而失败。
     */
    let mut step = || -> Result<(), String> {
        /* ③-1 provider（被 sublayer 与 filter 引用） */
        backend.ensure_object(ObjectKind::Provider, PROVIDER_KEY)?;
        /* ③-2 sublayer（被 filter 引用） */
        backend.ensure_object(ObjectKind::Sublayer, SUBLAYER_KEY)?;
        /* ③-3 filter（**带完整规格**，先删再装） */
        for spec in specs {
            backend.ensure_filter(spec, account, PROVIDER_KEY, SUBLAYER_KEY)?;
        }
        Ok(())
    };

    if let Err(e) = step() {
        /* ★ 中途失败 → 回滚（不提交） */
        backend.abort();
        return Err(e);
    }

    /* ④ 提交 */
    if let Err(e) = backend.commit() {
        return Err(format!("提交事务失败: {e}"));
    }

    Ok(InstallResult {
        filters: specs.len(),
        session_flags: flags,
    })
}

/// ★ 卸载所有持久对象（**filter → sublayer → provider**，幂等）。
///
/// 来源：codex `wfp.rs:102`（`remove_wfp_filters`）
///
/// # ★★★ 三个必须照抄的点
///
/// **① 卸载用 1_000ms 短超时**（不能长时间阻塞）
///
/// **② 删除顺序与安装相反：filter → sublayer → provider**
/// WFP 对象有依赖关系 → 先删被依赖的会失败。
///
/// **③ 幂等：`NOT_FOUND` 视为成功**
/// 第二次卸载不该报错。
pub fn remove_persistent(
    backend: &mut dyn PersistentBackend,
    filter_keys: &[ObjectKey],
) -> Result<usize, String> {
    /* ① 打开会话（短超时） */
    let flags = backend.open_engine(UNINSTALL_TXN_TIMEOUT_MS)?;
    check_session_is_persistent(flags)?;

    /* ② 开事务 */
    backend.begin()?;

    /* ③ 按依赖顺序删除 */
    let mut removed = 0usize;
    for key in filter_keys {
        match backend.delete_object(ObjectKind::Filter, *key) {
            Ok(()) => removed += 1,
            Err(e) => {
                backend.abort();
                return Err(format!("删 filter {} 失败: {e}", key));
            }
        }
    }
    for (kind, key) in [
        (ObjectKind::Sublayer, SUBLAYER_KEY),
        (ObjectKind::Provider, PROVIDER_KEY),
    ] {
        if let Err(e) = backend.delete_object(kind, key) {
            backend.abort();
            return Err(format!("删 {} 失败: {e}", kind.name()));
        }
    }

    /* ④ 提交 */
    if let Err(e) = backend.commit() {
        return Err(format!("提交事务失败: {e}"));
    }

    Ok(removed)
}

/* ────────────────────────────────────────────────────────────
 * 六、★★ 一致性检查（启动时校验）
 * ──────────────────────────────────────────────────────────── */

/// 持久对象的存在状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ObjectPresence {
    Present,
    Absent,
}

/// 一致性检查的结果。
///
/// 〔为什么需要〕
/// 场景：用户手动删了 WFP 规则（或第三方安全软件删了）→
/// 我方以为「已安装」→ 沙箱运行时**以为网络被限制，实际没有** →
/// **静默的安全失效**。
///
/// **→ 启动时必须检查，发现不一致就告警/重装。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConsistencyReport {
    /// provider 是否在。
    pub provider: ObjectPresence,
    /// sublayer 是否在。
    pub sublayer: ObjectPresence,
    /// 缺失的 filter key。
    pub missing_filters: Vec<ObjectKey>,
    /// **期望的 filter 总数**。
    ///
    /// 〔★ 为什么必须记录总数〕
    /// 判断「全部缺失」需要 `missing_filters.len() == total`。
    /// 若不存总数，`is_all_absent` 只能用「至少一个缺失」→ **误判部分缺失**。
    /// **→ 这是修正一个真实缺陷后新增的字段。**
    pub total_filters: usize,
}

impl ConsistencyReport {
    /// 是否完全一致（全部存在）。
    pub fn is_consistent(&self) -> bool {
        self.provider == ObjectPresence::Present
            && self.sublayer == ObjectPresence::Present
            && self.missing_filters.is_empty()
    }

    /// 是否「全部缺失」（= 从未安装，或已被完整卸载）。
    ///
    /// 〔★ 为什么需要区分〕
    /// · 全部缺失 → 正常（未安装）
    /// · **部分缺失** → **异常**（被外部破坏）→ 必须告警
    ///
    /// # ★★★★★ 一个已修正的真实缺陷
    ///
    /// 〔原实现（错的）〕
    /// ```rust
    /// self.provider == Absent && self.sublayer == Absent && self.missing_filters.len() > 0
    /// ```
    /// **`missing_filters.len() > 0` 只要求「至少一个」filter 缺失。**
    ///
    /// 〔后果〕
    /// 若只有**一个** filter 存在、其余全缺、provider/sublayer 也缺 →
    /// `is_all_absent` 返回 **true** → 被当成「未安装」→
    /// **那个残留的 filter（可能还在限制网络）被静默忽略**。
    ///
    /// 〔修正〕
    /// 必须要求 **所有** filter 都缺失 —— 即 `missing_filters.len() == total_filters`。
    /// 而 `total_filters` 只能由调用方提供（报告里不存总数）→
    /// **给本方法加上 `total_filters` 参数**。
    ///
    /// 〔为什么不用 `missing_filters.is_empty()`〕
    /// 那会退化成「无 filter 缺失」→ 与 `is_consistent` 重复。
    pub fn is_all_absent(&self) -> bool {
        self.provider == ObjectPresence::Absent
            && self.sublayer == ObjectPresence::Absent
            && self.missing_filters.len() == self.total_filters
    }

    /// 诊断信息。
    pub fn diagnose(&self) -> String {
        if self.is_consistent() {
            return "WFP 持久对象完整".to_string();
        }
        if self.is_all_absent() {
            return "WFP 持久对象全部缺失（未安装或已卸载）".to_string();
        }
        let mut s = String::from("★★ WFP 持久对象不一致（可能被外部删除）：");
        if self.provider == ObjectPresence::Absent {
            s.push_str(" provider 缺失;");
        }
        if self.sublayer == ObjectPresence::Absent {
            s.push_str(" sublayer 缺失;");
        }
        if !self.missing_filters.is_empty() {
            s.push_str(&format!(" {} 个 filter 缺失;", self.missing_filters.len()));
        }
        s
    }
}

/// 检查一致性。
///
/// 来源：设计文档 §4.4（我方新增，codex 没有这一节）
pub fn check_consistency(
    backend: &mut dyn PersistentBackend,
    filter_keys: &[ObjectKey],
    present: &dyn Fn(ObjectKind, ObjectKey) -> bool,
) -> ConsistencyReport {
    let _ = backend; /* 本函数只做查询，不需要写操作 */

    let provider = if present(ObjectKind::Provider, PROVIDER_KEY) {
        ObjectPresence::Present
    } else {
        ObjectPresence::Absent
    };
    let sublayer = if present(ObjectKind::Sublayer, SUBLAYER_KEY) {
        ObjectPresence::Present
    } else {
        ObjectPresence::Absent
    };
    let missing_filters = filter_keys
        .iter()
        .copied()
        .filter(|k| !present(ObjectKind::Filter, *k))
        .collect();

    ConsistencyReport {
        provider,
        sublayer,
        missing_filters,
        total_filters: filter_keys.len(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── Mock 后端 ── */

    #[derive(Default)]
    struct MockPersistent {
        session_flags: u32,
        existing: std::collections::BTreeSet<(ObjectKind, ObjectKey)>,
        calls: Vec<(String, ObjectKind, ObjectKey)>,
        fail_on: Option<ObjectKind>,
        commit_fails: bool,
        aborted: bool,
        committed: bool,
        /// 「未找到」模拟：这些对象删除时返回 NOT_FOUND。
        not_found_on_delete: std::collections::BTreeSet<(ObjectKind, ObjectKey)>,
        /* ★ G11 新增：记录真实 filter 规格（用于验证规格真的传进来了） */
        filter_names: Vec<String>,
        filter_accounts: Vec<String>,
        filter_providers: Vec<ObjectKey>,
        filter_sublayers: Vec<ObjectKey>,
    }

    impl MockPersistent {
        fn new() -> Self {
            Self::default()
        }

        fn with_flags(mut self, flags: u32) -> Self {
            self.session_flags = flags;
            self
        }

        fn failing_on(mut self, kind: ObjectKind) -> Self {
            self.fail_on = Some(kind);
            self
        }

        fn not_found(mut self, kind: ObjectKind, key: ObjectKey) -> Self {
            self.not_found_on_delete.insert((kind, key));
            self
        }
    }

    impl PersistentBackend for MockPersistent {
        fn open_engine(&mut self, _txn_timeout_ms: u32) -> Result<u32, String> {
            Ok(self.session_flags)
        }
        fn ensure_object(&mut self, kind: ObjectKind, key: ObjectKey) -> Result<(), String> {
            self.calls.push(("ensure".to_string(), kind, key));
            if self.fail_on == Some(kind) {
                return Err(format!("ensure {} 失败", kind.name()));
            }
            self.existing.insert((kind, key));
            Ok(())
        }
        fn delete_object(&mut self, kind: ObjectKind, key: ObjectKey) -> Result<(), String> {
            self.calls.push(("delete".to_string(), kind, key));
            if self.fail_on == Some(kind) {
                return Err(format!("delete {} 失败", kind.name()));
            }
            if self.not_found_on_delete.contains(&(kind, key)) {
                /* ★ 幂等：未找到算成功 */
                return Ok(());
            }
            self.existing.remove(&(kind, key));
            Ok(())
        }
        /// ★★★ G11：真实 filter 的安装（带完整规格）。
        ///
        /// 〔★ Mock 记录什么〕
        /// · 调用序列（验证「先删再装」）
        /// · filter 的名字（验证**规格真的传进来了**，不是只传 key）
        /// · account / provider_key / sublayer_key（验证参数透传）
        fn ensure_filter(
            &mut self,
            spec: &crate::wfp::FilterSpec,
            account: &str,
            provider_key: ObjectKey,
            sublayer_key: ObjectKey,
        ) -> Result<(), String> {
            /* ★ 照 codex `wfp.rs:93`：先按 key 删（幂等），再装 */
            self.calls.push(("delete".to_string(), ObjectKind::Filter, spec.key));
            self.calls.push(("ensure".to_string(), ObjectKind::Filter, spec.key));

            self.filter_names.push(spec.name.clone());
            self.filter_accounts.push(account.to_string());
            self.filter_providers.push(provider_key);
            self.filter_sublayers.push(sublayer_key);

            if self.fail_on == Some(ObjectKind::Filter) {
                return Err("ensure Filter 失败".to_string());
            }
            self.existing.insert((ObjectKind::Filter, spec.key));
            Ok(())
        }

        fn begin(&mut self) -> Result<(), String> {
            self.calls.push(("begin".to_string(), ObjectKind::Provider, PROVIDER_KEY));
            Ok(())
        }
        fn commit(&mut self) -> Result<(), String> {
            self.calls.push(("commit".to_string(), ObjectKind::Provider, PROVIDER_KEY));
            if self.commit_fails {
                Err("commit 失败".to_string())
            } else {
                self.committed = true;
                Ok(())
            }
        }
        fn abort(&mut self) {
            self.calls.push(("abort".to_string(), ObjectKind::Provider, PROVIDER_KEY));
            self.aborted = true;
        }
    }

    /// ★ G11：样例 filter 规格（含真实名字与 key）。
    ///
    /// 〔为什么不再是 `sample_keys`〕
    /// 因为 `install_persistent` 现在接受 **`&[FilterSpec]`** ——
    /// filter 必须带**条件**（层/动作/账号 SD），不能只有 key。
    fn sample_specs() -> Vec<crate::wfp::FilterSpec> {
        crate::wfp::specs_for(&crate::wfp::WfpPolicy::DenyAll)
    }

    /// 样例 filter **key**（供 `remove_persistent` / `check_consistency`）。
    ///
    /// 〔★ 为什么还需要它〕
    /// `remove_persistent` 与 `check_consistency` 只关心 **key**
    /// （删除不需要条件）→ 保持 `&[ObjectKey]` 签名更简洁。
    fn sample_keys() -> Vec<ObjectKey> {
        sample_specs().iter().map(|s| s.key).collect()
    }

    /* ── ★★★★★ 会话标志 ── */

    #[test]
    fn dynamic_flag_value_is_one() {
        /*
         * 实测确认（设计文档 §一）：FWPM_SESSION_FLAG_DYNAMIC = 1。
         */
        assert_eq!(FWPM_SESSION_FLAG_DYNAMIC, 1, "实测值");
        assert_eq!(OUR_SESSION_FLAGS, 0, "★★ 我方必须不设任何标志");
    }

    #[test]
    fn persistent_session_passes_check() {
        assert!(check_session_is_persistent(0).is_ok(), "flags=0 是持久会话");
    }

    #[test]
    fn dynamic_session_is_rejected() {
        /*
         * ★★★★★ 本项最关键的安全检查。
         *
         * 若设 DYNAMIC → 提权 helper 退出时引擎关闭 → 规则被删 →
         * **沙箱无网络限制，且用户看不见**。
         */
        let r = check_session_is_persistent(FWPM_SESSION_FLAG_DYNAMIC);
        assert!(r.is_err(), "★★★★★ DYNAMIC 必须被拒");
        let msg = r.unwrap_err();
        assert!(msg.contains("DYNAMIC"), "错误应指出标志: {msg}");
        assert!(msg.contains("删掉所有防火墙规则"), "★ 应说明后果: {msg}");
        assert!(msg.contains("必须保持 flags=0"), "★ 应说明正确做法: {msg}");
    }

    #[test]
    fn dynamic_bit_combined_with_others_is_rejected() {
        /* DYNAMIC 位只要置位就必须拒（不管还有别的位） */
        assert!(check_session_is_persistent(FWPM_SESSION_FLAG_DYNAMIC | 0x10).is_err());
        assert!(check_session_is_persistent(0x10).is_ok(), "★ 只有非 DYNAMIC 位 → 可以");
    }

    #[test]
    fn install_rejects_dynamic_session() {
        /*
         * ★★★ 集成层面：安装时若会话是 DYNAMIC → 必须失败（不能静默继续）。
         */
        let mut backend = MockPersistent::new().with_flags(FWPM_SESSION_FLAG_DYNAMIC);
        let r = install_persistent(&mut backend, &sample_specs(), "tester");

        assert!(r.is_err(), "★★★★★ DYNAMIC 会话下安装必须失败");
        assert!(
            !backend.calls.iter().any(|(op, _, _)| op == "ensure"),
            "★★ 不该安装任何对象"
        );
    }

    #[test]
    fn remove_rejects_dynamic_session() {
        let mut backend = MockPersistent::new().with_flags(FWPM_SESSION_FLAG_DYNAMIC);
        let r = remove_persistent(&mut backend, &sample_keys());
        assert!(r.is_err(), "★★★ 卸载也必须拒绝 DYNAMIC");
    }

    /* ── ★★★ 对象身份与 GUID 隔离 ── */

    #[test]
    fn our_guids_differ_from_codex() {
        /*
         * ★★★★★ 这是一个真实风险：
         * 若我们与 codex 用相同 GUID → 用户同时装两者时**互相删除对方的规则**，
         * 且 codex 卸载会让我方的 filter 变成孤儿。
         */
        assert_ne!(
            PROVIDER_KEY, CODEX_PROVIDER_KEY,
            "★★★★★ provider GUID 不能与 codex 相同"
        );
        assert_ne!(
            SUBLAYER_KEY, CODEX_SUBLAYER_KEY,
            "★★★★★ sublayer GUID 不能与 codex 相同"
        );
        assert_ne!(PROVIDER_KEY, SUBLAYER_KEY, "★ provider 与 sublayer 不同");
    }

    #[test]
    fn guids_are_not_zero() {
        /*
         * ★ 零 GUID 保留给「自动生成」（-W1 的 filter 就是这么做的）。
         * 持久对象**必须**有非零固定 GUID。
         */
        assert!(!PROVIDER_KEY.is_zero(), "★★ provider key 不能是零 GUID");
        assert!(!SUBLAYER_KEY.is_zero(), "★★ sublayer key 不能是零 GUID");
    }

    #[test]
    fn guid_display_is_stable() {
        let k = ObjectKey::from_u128(
            0x2e31_d31c_3948_4753_9117_e5d1_a649_6f41,
        );
        /* GUID 标准格式：前 4 字节大端，其余按字节序分组 */
        assert_eq!(k.to_string(), "2e31d31c-3948-4753-9117-e5d1a6496f41");
    }

    #[test]
    fn guid_bytes_roundtrip() {
        let v: u128 = 0x0123_4567_89ab_cdef_fedc_ba98_7654_3210;
        let k = ObjectKey::from_u128(v);
        assert_eq!(k.to_u128(), v, "★★ from_u128 / to_u128 必须互逆");
    }

    #[test]
    fn guid_bytes_match_windows_guid_layout() {
        /*
         * ★★★★★ 这是本项最关键的一个测试。
         *
         * 〔验证什么〕
         * `ObjectKey::from_u128(v).as_bytes()` 必须与
         * `windows::core::GUID::from_u128(v)` 的**内存布局完全相同**。
         *
         * 〔为什么必须〕
         * 这个 bytes 最终要当 `GUID` 传给 WFP API。
         * 若布局不同 → 传给 WFP 的是**另一个 GUID** → 卸载找不到 → 孤儿对象。
         *
         * 〔实测基准（probe_guid_layout）〕
         * ```text
         * 输入 u128 = 0x01020304_0506_0708_090a_0b0c_0d0e_0f10
         * data1 = 0x01020304  data2 = 0x0506  data3 = 0x0708
         * data4 = [09,0a,0b,0c,0d,0e,0f,10]
         * 内存布局 = [04,03,02,01, 06,05, 08,07, 09,0a,0b,0c,0d,0e,0f,10]
         * ```
         */
        let v: u128 = 0x0102_0304_0506_0708_090a_0b0c_0d0e_0f10;
        let k = ObjectKey::from_u128(v);

        let expected: [u8; 16] = [
            0x04, 0x03, 0x02, 0x01, /* data1 小端 */
            0x06, 0x05, /* data2 小端 */
            0x08, 0x07, /* data3 小端 */
            0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, /* data4 原样 */
        ];

        assert_eq!(
            *k.as_bytes(),
            expected,
            "★★★★★ ObjectKey 的字节布局必须与 windows::GUID 一致"
        );
    }

    /* ── ★★★ 删除/安装顺序（依赖关系）── */

    #[test]
    fn removal_order_is_filter_then_sublayer_then_provider() {
        /*
         * ★★★ WFP 对象有依赖关系：provider ← sublayer ← filter
         * → 必须先删 filter，否则删 sublayer 时还有 filter 引用它 → 失败。
         */
        assert_eq!(
            ObjectKind::removal_order(),
            &[ObjectKind::Filter, ObjectKind::Sublayer, ObjectKind::Provider]
        );
    }

    #[test]
    fn install_order_is_reverse_of_removal() {
        assert_eq!(
            ObjectKind::install_order(),
            &[ObjectKind::Provider, ObjectKind::Sublayer, ObjectKind::Filter]
        );
        /* 验证「确实是相反」 */
        let mut rev = ObjectKind::removal_order().to_vec();
        rev.reverse();
        assert_eq!(rev, ObjectKind::install_order().to_vec());
    }

    #[test]
    fn install_follows_dependency_order() {
        /*
         * ★★★ 断言实际调用顺序：provider → sublayer → filter。
         */
        let mut backend = MockPersistent::new();
        install_persistent(&mut backend, &sample_specs(), "tester").expect("应成功");

        let ensures: Vec<ObjectKind> = backend
            .calls
            .iter()
            .filter(|(op, _, _)| op == "ensure")
            .map(|(_, k, _)| *k)
            .collect();

        assert_eq!(ensures[0], ObjectKind::Provider, "★★ 先装 provider");
        assert_eq!(ensures[1], ObjectKind::Sublayer, "★★ 再装 sublayer");
        assert!(
            ensures[2..].iter().all(|k| *k == ObjectKind::Filter),
            "★★ 最后装 filter"
        );
    }

    #[test]
    fn removal_follows_dependency_order() {
        let mut backend = MockPersistent::new();
        install_persistent(&mut backend, &sample_specs(), "tester").expect("先装");
        backend.calls.clear();

        remove_persistent(&mut backend, &sample_keys()).expect("再卸");

        let deletes: Vec<ObjectKind> = backend
            .calls
            .iter()
            .filter(|(op, _, _)| op == "delete")
            .map(|(_, k, _)| *k)
            .collect();

        assert_eq!(deletes[0], ObjectKind::Filter, "★★ 先删 filter");
        assert_eq!(
            deletes[deletes.len() - 2],
            ObjectKind::Sublayer,
            "★★ 再删 sublayer"
        );
        assert_eq!(
            deletes[deletes.len() - 1],
            ObjectKind::Provider,
            "★★ 最后删 provider"
        );
    }

    /* ── ★★ 幂等 ── */

    #[test]
    fn removal_is_idempotent_when_not_found() {
        /*
         * ★★ codex `:375`：`NOT_FOUND` 视为成功。
         * 第二次卸载不该报错。
         */
        let mut backend = MockPersistent::new();
        for k in sample_specs() {
            backend = backend.not_found(ObjectKind::Filter, k.key);
        }
        backend = backend
            .not_found(ObjectKind::Sublayer, SUBLAYER_KEY)
            .not_found(ObjectKind::Provider, PROVIDER_KEY);

        let r = remove_persistent(&mut backend, &sample_keys());
        assert!(r.is_ok(), "★★ 全部 NOT_FOUND 时卸载应成功（幂等）");
    }

    #[test]
    fn double_removal_succeeds() {
        /*
         * ★★ 连续两次卸载都应成功（第一次真删，第二次 NOT_FOUND）。
         */
        let mut backend = MockPersistent::new();
        install_persistent(&mut backend, &sample_specs(), "tester").expect("装");

        remove_persistent(&mut backend, &sample_keys()).expect("第一次卸");
        remove_persistent(&mut backend, &sample_keys()).expect("★★ 第二次卸也应成功");
    }

    #[test]
    fn removal_asks_backend_to_delete_every_object_exactly_once() {
        /*
         * ★★★ 补的是破坏验证场景⑤ 暴露的缺口。
         *
         * 〔缺口本质〕
         * 场景⑤ 破坏的是 `MockPersistent::delete_object` 里的 NOT_FOUND 处理 ——
         * 那是**测试辅助代码**，不是被测代码。
         * 真正被测的「NOT_FOUND 视为成功」在后端实现里（逻辑层看不到）。
         *
         * 〔那逻辑层能保证什么〕
         * **它必须调用后端的 delete 来删每一个对象** —— 若漏调用 →
         * 那个对象永远不会被删 → 孤儿持久对象。
         *
         * → 本测试断言「每个对象都被 delete 恰好一次」。
         *   若逻辑层少了某个 delete 调用 → 抓到。
         */
        let specs = sample_specs();
        let keys: Vec<ObjectKey> = specs.iter().map(|s| s.key).collect();
        let mut backend = MockPersistent::new();
        install_persistent(&mut backend, &specs, "tester").expect("装");
        backend.calls.clear();

        remove_persistent(&mut backend, &keys).expect("卸");

        /* 收集所有 delete 调用 */
        let deletes: Vec<(ObjectKind, ObjectKey)> = backend
            .calls
            .iter()
            .filter(|(op, _, _)| op == "delete")
            .map(|(_, k, key)| (*k, *key))
            .collect();

        /* ★ 每个 filter 恰好一次 */
        for key in &keys {
            let count = deletes
                .iter()
                .filter(|(k, key2)| *k == ObjectKind::Filter && key2 == key)
                .count();
            assert_eq!(count, 1, "★★★ filter {key} 必须被 delete 恰好一次");
        }

        /* ★ sublayer 与 provider 各恰好一次 */
        for (kind, key) in [
            (ObjectKind::Sublayer, SUBLAYER_KEY),
            (ObjectKind::Provider, PROVIDER_KEY),
        ] {
            let count = deletes
                .iter()
                .filter(|(k, key2)| *k == kind && *key2 == key)
                .count();
            assert_eq!(count, 1, "★★★ {} 必须被 delete 恰好一次", kind.name());
        }

        /* ★ 总数 = filter 数 + 2 */
        assert_eq!(deletes.len(), keys.len() + 2, "★★ 不多不少");
    }

    #[test]
    fn removal_reports_when_backend_says_not_found() {
        /*
         * ★★★ 逻辑层如何处理「后端说 NOT_FOUND」。
         *
         * 〔codex 的语义（wfp.rs:375）〕
         * `delete_filter_if_present` 把 `FWP_E_FILTER_NOT_FOUND` 视为**成功**。
         *
         * 〔我方后端契约〕
         * `delete_object` 对「不存在」返回 `Ok(())`（由后端实现负责区分）。
         * → **逻辑层不该因 NOT_FOUND 而失败。**
         *
         * → 本测试用「全部 NOT_FOUND」的 mock 验证：卸载仍成功。
         *   若逻辑层错误地把 NOT_FOUND 当失败 → 抓到。
         */
        let keys = sample_keys();
        let mut backend = MockPersistent::new();
        for k in &keys {
            backend = backend.not_found(ObjectKind::Filter, *k);
        }
        backend = backend
            .not_found(ObjectKind::Sublayer, SUBLAYER_KEY)
            .not_found(ObjectKind::Provider, PROVIDER_KEY);

        let r = remove_persistent(&mut backend, &keys);
        assert!(
            r.is_ok(),
            "★★★ 全部 NOT_FOUND 时卸载必须成功（幂等语义）"
        );
        assert!(backend.committed, "★ 应提交事务");
        assert!(!backend.aborted, "★ 不该 abort");
    }

    #[test]
    fn not_found_codes_are_distinct() {
        /*
         * ★ 三种对象有不同的「未找到」码，不能混用。
         */
        let codes = [
            ObjectKind::Filter.not_found_code(),
            ObjectKind::Sublayer.not_found_code(),
            ObjectKind::Provider.not_found_code(),
        ];
        let unique: std::collections::BTreeSet<_> = codes.iter().collect();
        assert_eq!(unique.len(), 3, "★★ 三个码必须不同");
    }

    /* ── ★★★ 事务性 ── */

    #[test]
    fn install_aborts_on_failure() {
        /*
         * ★★★ 若只装了一半 → 网络限制**部分生效** →
         * 用户看到「有时能连有时不能」→ 必须回滚。
         */
        let mut backend = MockPersistent::new().failing_on(ObjectKind::Sublayer);
        let r = install_persistent(&mut backend, &sample_specs(), "tester");

        assert!(r.is_err(), "★★ 中途失败应报错");
        assert!(backend.aborted, "★★★ 必须 abort（不能部分生效）");
        assert!(!backend.committed, "★★★ 不能提交");
    }

    #[test]
    fn remove_aborts_on_failure() {
        let mut backend = MockPersistent::new();
        install_persistent(&mut backend, &sample_specs(), "tester").expect("装");

        let mut backend2 = MockPersistent::new().failing_on(ObjectKind::Provider);
        let r = remove_persistent(&mut backend2, &sample_keys());
        assert!(r.is_err());
        assert!(backend2.aborted, "★★ 卸载失败也必须 abort");
    }

    #[test]
    fn install_reports_commit_failure() {
        let mut backend = MockPersistent::new();
        backend.commit_fails = true;
        let r = install_persistent(&mut backend, &sample_specs(), "tester");
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("提交事务失败"));
    }

    /* ── ★ 超时设定 ── */

    #[test]
    fn timeouts_match_codex() {
        assert_eq!(UNINSTALL_TXN_TIMEOUT_MS, 1_000, "照 codex wfp.rs:104");
        assert_eq!(INSTALL_TXN_TIMEOUT_MS, u32::MAX, "照 codex wfp.rs:93（INFINITE）");
        assert!(
            UNINSTALL_TXN_TIMEOUT_MS < INSTALL_TXN_TIMEOUT_MS,
            "★ 卸载超时必须小于安装（卸载要快）"
        );
    }

    #[test]
    fn sublayer_weight_matches_codex() {
        assert_eq!(SUBLAYER_WEIGHT, 0x8000, "照 codex wfp.rs:290");
    }

    /* ── ★★★ 一致性检查 ── */

    #[test]
    fn consistency_all_present() {
        let keys = sample_keys();
        let report = check_consistency(
            &mut MockPersistent::new(),
            &keys,
            &|_, _| true,
        );
        assert!(report.is_consistent());
        assert!(!report.is_all_absent());
        assert!(report.diagnose().contains("完整"));
    }

    #[test]
    fn consistency_all_absent() {
        let keys = sample_keys();
        let report = check_consistency(
            &mut MockPersistent::new(),
            &keys,
            &|_, _| false,
        );
        assert!(!report.is_consistent());
        assert!(report.is_all_absent(), "★ 全部缺失 = 未安装/已卸载（正常）");
        assert!(report.diagnose().contains("全部缺失"));
    }

    #[test]
    fn consistency_partial_is_anomaly() {
        /*
         * ★★★ 部分缺失 = **异常**（被外部破坏）→ 必须告警。
         *
         * 〔为什么这个区分很重要〕
         * 若 provider 在但 filter 缺失 → 我方以为「已安装」→
         * 沙箱运行时**以为网络被限制，实际没有** → 静默的安全失效。
         */
        let keys = sample_keys();
        let report = check_consistency(
            &mut MockPersistent::new(),
            &keys,
            &|kind, _| kind != ObjectKind::Filter, /* provider/sublayer 在，filter 缺 */
        );
        assert!(!report.is_consistent());
        assert!(!report.is_all_absent(), "★★ 部分缺失不是「全部缺失」");
        assert_eq!(report.missing_filters.len(), 2, "★ 两个 filter 都缺");

        let d = report.diagnose();
        assert!(d.contains("不一致"), "★★ 必须报不一致: {d}");
        assert!(d.contains("可能被外部删除"), "★ 应提示原因: {d}");
    }

    #[test]
    fn consistency_provider_absent_but_sublayer_present_is_not_all_absent() {
        /*
         * ★★★ 补的是破坏验证场景⑨ 暴露的缺口。
         *
         * 〔缺口本质〕
         * 场景⑨ 把 `is_all_absent` 改成「只要 provider 缺失就算全部缺失」。
         * 原有测试的两个场景都是「provider 缺失 ⟺ 全缺」→ 改完仍通过。
         *
         * 〔怎么区分〕
         * 造一个 **provider 缺失但 sublayer 存在** 的状态：
         *   · 正确实现：`is_all_absent` = false（因为 sublayer 还在）→ 判为「不一致」
         *   · 破坏后：`is_all_absent` = true → **误判成「未安装」** → 静默忽略异常
         *
         * 〔为什么这个状态是可能的〕
         * WFP 的对象是独立持久化的 —— 外部工具（或半途失败）可能只删了 provider。
         * 这种「残缺状态」比「全缺」更危险：**看起来像没装，实际留了孤儿 sublayer**。
         */
        let keys = sample_keys();
        let report = check_consistency(
            &mut MockPersistent::new(),
            &keys,
            /* provider 缺、sublayer 在、filter 全缺 */
            &|kind, _| kind == ObjectKind::Sublayer,
        );

        assert_eq!(report.provider, ObjectPresence::Absent);
        assert_eq!(report.sublayer, ObjectPresence::Present);
        assert!(
            !report.is_all_absent(),
            "★★★ provider 缺失但 sublayer 还在 → **不是**「全部缺失」"
        );
        assert!(!report.is_consistent(), "★ 也不是一致");
        assert!(
            report.diagnose().contains("不一致"),
            "★★ 这种残缺状态必须报「不一致」: {}",
            report.diagnose()
        );
    }

    #[test]
    fn consistency_sublayer_absent_but_provider_present_is_not_all_absent() {
        /*
         * ★★★ 另一个方向的残缺状态：provider 在、sublayer 缺。
         *
         * 这是最常见的「注入失败」残留：provider 建好了，sublayer 失败 →
         * 事务应该回滚，但若回滚也失败 → 留下孤儿 provider。
         *
         * → 必须报「不一致」，**不能**当成「未安装」。
         */
        let keys = sample_keys();
        let report = check_consistency(
            &mut MockPersistent::new(),
            &keys,
            &|kind, _| kind == ObjectKind::Provider,
        );

        assert_eq!(report.provider, ObjectPresence::Present);
        assert_eq!(report.sublayer, ObjectPresence::Absent);
        assert!(
            !report.is_all_absent(),
            "★★★ provider 在但 sublayer 缺 → **不是**「全部缺失」"
        );
        assert!(
            report.diagnose().contains("不一致"),
            "★★ 必须报不一致: {}",
            report.diagnose()
        );
    }

    #[test]
    fn consistency_all_absent_requires_all_three_groups_absent() {
        /*
         * ★★★ 严格定义「全部缺失」：provider + sublayer + **所有 filter** 都缺。
         *
         * 〔为什么必须严格〕
         * 若放宽 → 把「部分缺失」误判成「未安装」→
         * 沙箱运行时以为「没装 = 不需要网络限制」或
         * 以为「装了但被删了 = 安全」→ **静默的安全失效**。
         */
        let keys = sample_keys();

        /* 情形 A：三者全缺 → 是「全部缺失」 */
        let a = check_consistency(&mut MockPersistent::new(), &keys, &|_, _| false);
        assert!(a.is_all_absent(), "★ 三者全缺才是「全部缺失」");

        /* 情形 B：只有一个 filter 在 → 不是「全部缺失」 */
        let mut only_one = keys.clone();
        only_one.truncate(1);
        let present_key = only_one[0];
        let b = check_consistency(
            &mut MockPersistent::new(),
            &keys,
            &|kind, key| kind == ObjectKind::Filter && key == present_key,
        );
        assert!(
            !b.is_all_absent(),
            "★★★ 只要有一个 filter 在，就不是「全部缺失」"
        );
    }

    /* ── ★★★★★ W1 的缺陷（filter key 策略）── */

    #[test]
    fn fixed_key_supports_deletion_auto_does_not() {
        /*
         * ★★★★★ 这是一个真实缺陷的记录。
         *
         * codex 用**固定 key** → 卸载可按 key 精确删（幂等）。
         * 我方 W1 用 `zero_guid`（自动 key）→ 卸载只能按 ID 删，
         * 而 ID **没有持久化** → **重启后无法清理**。
         */
        assert!(
            FilterKeyStrategy::Fixed.supports_key_deletion(),
            "★ 固定 key 支持按 key 删除"
        );
        assert!(
            !FilterKeyStrategy::Auto.supports_key_deletion(),
            "★★★ 自动 key 不支持按 key 删除 —— 这是 W1 的缺陷"
        );
    }

    #[test]
    fn auto_key_explanation_admits_defect() {
        let e = FilterKeyStrategy::Auto.explain();
        assert!(e.contains("无法按 key 删除"), "★★ 必须如实说明缺陷: {e}");
        assert!(e.contains("重启后无法清理"), "★★ 必须说明后果: {e}");
    }

    /* ── ★ 参数完整性 ── */

    #[test]
    fn install_returns_filter_count() {
        let mut backend = MockPersistent::new();
        let r = install_persistent(&mut backend, &sample_specs(), "tester").expect("应成功");
        assert_eq!(r.filters, 2);
        assert_eq!(r.session_flags, 0, "★ 会话必须是持久会话");
    }

    #[test]
    fn install_with_no_filters_still_sets_up_provider_and_sublayer() {
        /*
         * ★ 即使没有 filter，provider/sublayer 仍要建（供将来使用）。
         */
        let mut backend = MockPersistent::new();
        let r = install_persistent(&mut backend, &[], "tester").expect("应成功");
        assert_eq!(r.filters, 0);

        let ensures: Vec<ObjectKind> = backend
            .calls
            .iter()
            .filter(|(op, _, _)| op == "ensure")
            .map(|(_, k, _)| *k)
            .collect();
        assert_eq!(ensures, vec![ObjectKind::Provider, ObjectKind::Sublayer]);
    }

    /* ── ★★★★★ G11：安装编排合并（W1 规格 + W3 顺序）── */

    #[test]
    fn install_creates_provider_and_sublayer_before_filters() {
        /*
         * ★★★★★ 这是 G11 的**核心断言**。
         *
         * 〔缺口是什么〕
         * W1 的 `install_all` 只做 `begin → add filter → commit`，
         * **不建 provider/sublayer**。
         * 但 G2 之后 `add_filter` 用了**固定的 providerKey/subLayerKey** →
         * 若 provider 不存在，`FwpmFilterAdd0` **可能失败**（错误码未实测）。
         *
         * 〔本测试断言什么〕
         * 调用序列中，Provider 与 Sublayer 的 ensure **必须早于**任何 Filter 的 ensure。
         */
        let mut backend = MockPersistent::new();
        let specs = sample_specs();
        install_persistent(&mut backend, &specs, "tester").expect("装");

        /* 找各类对象第一次 ensure 的索引 */
        let first = |kind: ObjectKind| -> Option<usize> {
            backend
                .calls
                .iter()
                .position(|(op, k, _)| op == "ensure" && *k == kind)
        };

        let p_idx = first(ObjectKind::Provider).expect("★★ 必须建 provider");
        let s_idx = first(ObjectKind::Sublayer).expect("★★ 必须建 sublayer");
        let f_idx = first(ObjectKind::Filter).expect("★ 必须建 filter");

        assert!(p_idx < s_idx, "★★★★★ provider 必须先于 sublayer（实际 {p_idx} vs {s_idx}）");
        assert!(s_idx < f_idx, "★★★★★ sublayer 必须先于 filter（实际 {s_idx} vs {f_idx}）");
    }

    #[test]
    fn install_passes_full_specs_not_just_keys() {
        /*
         * ★★★★★ G11 的第二个核心断言。
         *
         * 〔缺口是什么〕
         * W3 的旧 `ensure_object(Filter, key)` **只接受 key** →
         * 无法创建带**条件**的真实 filter。
         *
         * 〔本测试断言什么〕
         * filter 的**名字**真的传进了后端（说明拿到的是完整 `FilterSpec`）。
         */
        let mut backend = MockPersistent::new();
        let specs = sample_specs();
        install_persistent(&mut backend, &specs, "tester").expect("装");

        assert_eq!(
            backend.filter_names.len(),
            specs.len(),
            "★★★★★ 每个 spec 都应传给后端"
        );
        let expected: Vec<String> = specs.iter().map(|s| s.name.clone()).collect();
        assert_eq!(backend.filter_names, expected, "★★★★★ 必须传完整规格（名字一致）");
    }

    #[test]
    fn install_passes_account_and_keys_to_backend() {
        /*
         * ★★★ 三个关键参数必须透传到后端：
         * · account（用于构造用户 SD 条件）
         * · provider_key / sublayer_key（filter 必须挂在这两个下面）
         */
        let mut backend = MockPersistent::new();
        let specs = sample_specs();
        install_persistent(&mut backend, &specs, "sandbox-user").expect("装");

        assert!(
            backend.filter_accounts.iter().all(|a| a == "sandbox-user"),
            "★★★ account 必须透传"
        );
        assert!(
            backend.filter_providers.iter().all(|k| *k == PROVIDER_KEY),
            "★★★ provider_key 必须是持久 provider"
        );
        assert!(
            backend.filter_sublayers.iter().all(|k| *k == SUBLAYER_KEY),
            "★★★ sublayer_key 必须是持久 sublayer"
        );
    }

    #[test]
    fn install_deletes_before_adding_each_filter() {
        /*
         * ★★★ 照 codex `wfp.rs:93`：每个 filter **先删（幂等）再装**。
         *
         * 〔为什么必须删〕
         * filter 的**条件可能变了**（账号变了、策略变了）→
         * 只跳过会留下**旧条件**的 filter → 网络限制作用于错误的账号。
         */
        let mut backend = MockPersistent::new();
        let specs = sample_specs();
        install_persistent(&mut backend, &specs, "tester").expect("装");

        /* filter 的调用序列应是 delete → ensure 交替 */
        let filter_ops: Vec<&str> = backend
            .calls
            .iter()
            .filter(|(_, k, _)| *k == ObjectKind::Filter)
            .map(|(op, _, _)| op.as_str())
            .collect();

        assert_eq!(
            filter_ops.len(),
            specs.len() * 2,
            "★★ 每个 filter 两次调用（delete + ensure）"
        );
        for i in 0..specs.len() {
            assert_eq!(filter_ops[i * 2], "delete", "★★★ 第 {i} 个应先 delete");
            assert_eq!(filter_ops[i * 2 + 1], "ensure", "★★★ 第 {i} 个应后 ensure");
        }
    }

    #[test]
    fn install_rolls_back_when_provider_fails() {
        /* ★★★ provider 失败 → abort（不提交）→ 不留半装状态。 */
        let mut backend = MockPersistent::new().failing_on(ObjectKind::Provider);
        let r = install_persistent(&mut backend, &sample_specs(), "tester");

        assert!(r.is_err(), "★★ provider 失败应报错");
        assert!(backend.aborted, "★★★ 必须 abort");
        assert!(!backend.committed, "★★★ 不能 commit");
    }

    #[test]
    fn install_rolls_back_when_sublayer_fails() {
        /* ★★★ sublayer 失败 → abort。 */
        let mut backend = MockPersistent::new().failing_on(ObjectKind::Sublayer);
        let r = install_persistent(&mut backend, &sample_specs(), "tester");

        assert!(r.is_err(), "★★ sublayer 失败应报错");
        assert!(backend.aborted, "★★★ 必须 abort");
        assert!(!backend.committed);
    }

    #[test]
    fn install_rolls_back_when_filter_fails() {
        /* ★★★ filter 失败 → abort（这是最常见的中途失败）。 */
        let mut backend = MockPersistent::new().failing_on(ObjectKind::Filter);
        let r = install_persistent(&mut backend, &sample_specs(), "tester");

        assert!(r.is_err(), "★★ filter 失败应报错");
        assert!(backend.aborted, "★★★ 必须 abort");
        assert!(!backend.committed);
    }

    #[test]
    fn install_with_empty_specs_still_creates_provider_and_sublayer() {
        /*
         * ★★ 空 specs（AllowAll / AllowHosts 策略）→
         * 仍应建 provider/sublayer（便于后续一致性检查）。
         */
        let mut backend = MockPersistent::new();
        let r = install_persistent(&mut backend, &[], "tester").expect("装");

        assert_eq!(r.filters, 0);
        assert!(
            backend.existing.contains(&(ObjectKind::Provider, PROVIDER_KEY)),
            "★★ 空策略也要建 provider"
        );
        assert!(
            backend.existing.contains(&(ObjectKind::Sublayer, SUBLAYER_KEY)),
            "★★ 空策略也要建 sublayer"
        );
    }

    #[test]
    fn install_result_reports_spec_count() {
        /* ★ 返回的 filters 数应等于 specs 数。 */
        let specs = sample_specs();
        let mut backend = MockPersistent::new();
        let r = install_persistent(&mut backend, &specs, "tester").expect("装");
        assert_eq!(r.filters, specs.len());
    }

}
