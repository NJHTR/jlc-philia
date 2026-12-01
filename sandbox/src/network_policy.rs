//! Y3：`network_access` 字段的完整语义与传递链。
//!
//! 〔为什么单独一项〕
//! Y2 定义了策略变体，但 `network_access` **怎么从 TS 传到 Rust、谁负责强制** 没定义。
//! 这一项补齐：
//!   ① 字段类型与默认值
//!   ② `network_enforcement`（**谁在强制**）—— codex 没有
//!   ③ TS → Rust 的映射规则
//!   ④ 旧 policy.json 的兼容
//!
//! 〔源码依据〕
//! codex `protocol/src/protocol.rs`：
//!   · `:1252`（`NetworkAccess` 枚举）
//!   · `:1279`（`ReadOnly.network_access: bool`）
//!   · `:1288`（`ExternalSandbox.network_access: NetworkAccess`）
//!   · `:1303`（`WorkspaceWrite.network_access: bool`）
//!
//! 〔★★★ 从源码读出的一个**真实不一致**〕
//! ```text
//! ReadOnly        { network_access: bool }            // 1279
//! ExternalSandbox { network_access: NetworkAccess }   // 1288  ← 枚举！
//! WorkspaceWrite  { network_access: bool }            // 1303
//! ```
//!
//! → 同一个字段名在不同变体里接受**不同的 JSON 类型**：
//! ```json
//! {"type":"read-only","network_access":true}              // 布尔
//! {"type":"external-sandbox","network_access":"enabled"}  // 字符串！
//! ```
//!
//! **→ 客户端极易写错，且错误信息不清晰（"invalid type: string, expected bool"）。**
//!
//! **〔我方改进：统一为 `NetworkAccess`，同时接受旧布尔形式〕**
//! 通过自定义 `Deserialize` 让两种写法都能解析：
//! ```json
//! {"network_access": true}          // 旧/布尔形式，兼容
//! {"network_access": "enabled"}     // 枚举形式
//! ```
//!
//! 〔★★★ 实测依据（本项最重要的一条）〕
//! `probe_wfp_filter` / `probe_acl_wfp` 已证明：**unelevated 装不了 WFP**
//! （`FwpmFilterAdd0` → **5 = ACCESS_DENIED**）。
//! → **unelevated 时 `network_enforcement` 必须是 `none`**，不能假装 `wfp`。
//!
//! **→ 这就是 `network_enforcement` 字段存在的原因：如实报告「谁在强制」。**

use serde::{Deserialize, Deserializer, Serialize};

use crate::sandbox_policy::NetworkAccess;

/* ────────────────────────────────────────────────────────────
 * 网络强制方式（我方加的，codex 没有）
 * ──────────────────────────────────────────────────────────── */

/// 谁在强制网络策略。
///
/// 〔★★★ 为什么必须有这个字段（codex 没有）〕
/// 实测：**unelevated 装不了 WFP**（`FwpmFilterAdd0` → 5）。
/// 若 Rust 侧不区分「谁在强制」，它可能：
///   · 尝试装 WFP → 失败 → 报错（但网络其实没被强制）
///   · 或者假装装了 → **谎报安全**
///
/// → 传 `network_enforcement` 让执行层知道「该不该尝试装 WFP」。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum NetworkEnforcement {
    /// 不强制（无法强制 / 不需要强制）。
    ///
    /// 〔什么时候用〕
    /// · `deny` → 不装 WFP，靠「不给网络能力」实现（受限令牌无网络 SID）
    /// · `allow-all` → 不需要强制
    /// · `allow-hosts` → **需要 WFP 才能实现白名单，但装不了** → 降级为全禁
    #[default]
    None,
    /// 用 WFP（Windows Filtering Platform）强制。
    ///
    /// 〔需要提权〕实测 unelevated 装不了。
    Wfp,
    /// 未知（调用方没告诉我们）。
    ///
    /// 〔为什么要有这一态〕
    /// 若旧版 TS 不传此字段，Rust 侧不知道该不该尝试 —— 
    /// 标 `Unknown` 比假装 `None` 更诚实。
    Unknown,
}

impl NetworkEnforcement {
    /// 是否是「已确认不强制」。
    pub fn is_none_enforcement(&self) -> bool {
        matches!(self, Self::None)
    }

    /// 是否应该尝试安装 WFP。
    ///
    /// 〔★ `Unknown` 不尝试〕
    /// 若不确定，**不尝试**（避免 unelevated 下必然失败的调用）。
    pub fn should_install_wfp(&self) -> bool {
        matches!(self, Self::Wfp)
    }
}

/* ────────────────────────────────────────────────────────────
 * 兼容的 NetworkAccess 反序列化
 * ──────────────────────────────────────────────────────────── */

/// 同时接受 `bool` 与 `"restricted"/"enabled"` 的网络访问字段。
///
/// 〔★★★ 为什么需要（codex 的不一致导致的现实问题）〕
/// codex 里三个变体的字段类型不同（`bool` vs `NetworkAccess`）。
/// 我方统一为 `NetworkAccess`，但**必须兼容旧的布尔写法** ——
/// 否则已有的配置文件会解析失败。
///
/// 〔接受的形式〕
/// ```json
/// true          → Enabled
/// false         → Restricted
/// "enabled"     → Enabled
/// "restricted"  → Restricted
/// (缺失)        → Restricted   ← fail-safe
/// ```
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct FlexibleNetworkAccess(pub NetworkAccess);

impl Default for FlexibleNetworkAccess {
    fn default() -> Self {
        Self(NetworkAccess::Restricted)
    }
}

impl<'de> Deserialize<'de> for FlexibleNetworkAccess {
    fn deserialize<D>(d: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        use serde::de::Error;

        /*
         * 〔实现方式：先解析成未类型化的 Value，再分派〕
         * 这样两种类型都能接受。
         */
        let v = serde_json::Value::deserialize(d)?;
        match v {
            serde_json::Value::Bool(b) => Ok(Self(if b {
                NetworkAccess::Enabled
            } else {
                NetworkAccess::Restricted
            })),
            serde_json::Value::String(s) => match s.as_str() {
                "enabled" => Ok(Self(NetworkAccess::Enabled)),
                "restricted" => Ok(Self(NetworkAccess::Restricted)),
                other => Err(D::Error::custom(format!(
                    "network_access 字符串必须是 \"enabled\" 或 \"restricted\"，实际 {other:?}"
                ))),
            },
            other => Err(D::Error::custom(format!(
                "network_access 必须是布尔或字符串（enabled/restricted），实际: {other}"
            ))),
        }
    }
}

impl FlexibleNetworkAccess {
    pub fn is_enabled(&self) -> bool {
        self.0.is_enabled()
    }
    pub fn inner(&self) -> NetworkAccess {
        self.0
    }
}

/* ────────────────────────────────────────────────────────────
 * 完整的网络字段组
 * ──────────────────────────────────────────────────────────── */

/// 传给 Rust 侧的网络相关字段。
///
/// 〔对应 TS 的 `networkToRust()` 输出〕
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct NetworkFields {
    /// 出站网络是否允许。默认 `Restricted`（fail-safe）。
    #[serde(default)]
    pub network_access: FlexibleNetworkAccess,

    /// 谁在强制。默认 `None`。
    ///
    /// 〔★ 默认为什么是 `None` 而不是 `Unknown`〕
    /// 若字段缺失（旧配置）→ `None` 意味着「不强制」。
    /// 这与「拒绝网络」的默认值组合是**一致的**：
    ///   · `network_access = Restricted`（意图：禁网）
    ///   · `network_enforcement = None`（现实：没有强制机制）
    /// → 诚实反映「我们想禁但禁不了」。
    #[serde(default)]
    pub network_enforcement: NetworkEnforcement,

    /// 允许的主机列表（预留，仅 `allow-hosts` 用）。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub network_allow_hosts: Vec<String>,

    /// 网络代理的 restricting SID。
    ///
    /// 来源：codex `desktop.rs:114`
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network_proxy_restricting_sid: Option<String>,
}

impl NetworkFields {
    /// 是否允许网络。
    pub fn is_network_allowed(&self) -> bool {
        self.network_access.is_enabled()
    }

    /// 是否**真的**被强制禁网。
    ///
    /// 〔★★★ 核心区分（本模块最重要的语义）〕
    /// 「意图禁网」(`network_access=Restricted`) ≠ 「真的禁网」(`enforcement != None`)。
    ///
    /// 实测：unelevated 装不了 WFP → 意图禁网但**没有强制机制**。
    /// **→ 必须区分这两者，否则是谎报安全。**
    pub fn is_network_actually_enforced(&self) -> bool {
        !self.is_network_allowed() && self.network_enforcement.should_install_wfp()
    }

    /// 诚实的状态描述（供诊断/UI）。
    pub fn honest_status(&self) -> NetworkStatus {
        if self.is_network_allowed() {
            return NetworkStatus::Allowed;
        }
        if self.is_network_actually_enforced() {
            NetworkStatus::DeniedAndEnforced
        } else {
            /*
             * 〔★★★ 这是最重要的状态〕
             * 意图禁网，但**没有强制机制** → 网络其实没被禁。
             * 必须如实报告，不能包装成 "Denied"。
             */
            NetworkStatus::DeniedButNotEnforced
        }
    }
}

/// 网络状态的**诚实地**三态。
///
/// 〔为什么要三态而不是「允许/禁止」两态〕
/// 「禁止」有两种：
///   · **真的禁止**（有强制机制）
///   · **意图禁止但没强制**（无机制 → 实际仍可上网）
/// → 两态会把后者错误地报告成「已禁止」→ **谎报安全**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkStatus {
    /// 允许网络。
    Allowed,
    /// 禁止且真的强制了。
    DeniedAndEnforced,
    /// ★★★ **意图禁止但未强制** —— 网络实际仍可用。
    DeniedButNotEnforced,
}

impl NetworkStatus {
    pub fn is_denied(&self) -> bool {
        matches!(self, Self::DeniedAndEnforced | Self::DeniedButNotEnforced)
    }

    /// 是否**真的**禁网。
    pub fn is_actually_denied(&self) -> bool {
        matches!(self, Self::DeniedAndEnforced)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Allowed => "网络访问已允许".to_string(),
            Self::DeniedAndEnforced => "网络访问已禁止，且已由 WFP 强制".to_string(),
            Self::DeniedButNotEnforced => {
                "⚠️ 网络访问**意图**被禁止，但**没有强制机制**（WFP 未安装）—— \
                 命令实际上仍可访问网络。"
                    .to_string()
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * TS → Rust 映射规则（纯逻辑）
 * ──────────────────────────────────────────────────────────── */

/// TS 侧的 `NetworkPolicy` 三种形态。
///
/// 〔与 design/Y3.md §4.3 对应〕
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TsNetworkPolicy {
    /// 全禁。
    Deny,
    /// 全允许。
    AllowAll,
    /// 只允许指定主机（需要 WFP）。
    AllowHosts { hosts: Vec<String> },
}

impl TsNetworkPolicy {
    /// 映射到 Rust 侧的网络字段。
    ///
    /// 〔★★★ 三条关键规则（逐条说明理由）〕
    ///
    /// **规则 1：`Deny` → `access=Restricted, enforcement=None`**
    /// 不装 WFP（因为 unelevated 装不了），靠「受限令牌没有网络能力」实现。
    ///
    /// **规则 2：`AllowAll` → `access=Enabled, enforcement=None`**
    /// 允许网络，不需要强制。
    ///
    /// **规则 3：`AllowHosts` → `access=Restricted`（★ 不是 Enabled！）,
    /// enforcement=None, allow_hosts=[...]`**
    /// ```text
    /// 为什么 access 是 Restricted 而不是 Enabled：
    ///   白名单需要 WFP 才能实现（按主机过滤）。
    ///   WFP 装不了 → 白名单无法实现。
    ///   → 保守降级为「全禁」（不是「全允许」）。
    ///
    /// 为什么 enforcement 标 None 而不是 Wfp：
    ///   标 Wfp 会谎报「已强制」，而实际没装。
    ///   实测 unelevated 装不了（FwpmFilterAdd0 → 5）。
    ///
    /// → 若标 access=Enabled 且 enforcement=None：
    ///   那是**谎报**「网络开着但没强制白名单」。
    /// → 若标 access=Restricted 且 enforcement=None：
    ///   诚实地说明「我想禁但没强制」—— 见 NetworkStatus::DeniedButNotEnforced。
    /// ```
    pub fn to_rust(&self) -> NetworkFields {
        match self {
            Self::Deny => NetworkFields {
                network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
                network_enforcement: NetworkEnforcement::None,
                network_allow_hosts: Vec::new(),
                network_proxy_restricting_sid: None,
            },
            Self::AllowAll => NetworkFields {
                network_access: FlexibleNetworkAccess(NetworkAccess::Enabled),
                network_enforcement: NetworkEnforcement::None,
                network_allow_hosts: Vec::new(),
                network_proxy_restricting_sid: None,
            },
            Self::AllowHosts { hosts } => NetworkFields {
                /* ★ 关键：Restricted（保守降级），不是 Enabled */
                network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
                network_enforcement: NetworkEnforcement::None,
                network_allow_hosts: hosts.clone(),
                network_proxy_restricting_sid: None,
            },
        }
    }
}

/// 「未提供网络策略」时的映射。
///
/// 〔★★ 为什么是 Restricted + None 而不是全部省略〕
/// 省略 → `Default` → `Restricted + None` → 同样结果。
/// 显式给出一致，避免依赖 Default 的隐式行为。
pub fn default_network_fields() -> NetworkFields {
    NetworkFields::default()
}

/* ────────────────────────────────────────────────────────────
 * 旧 policy.json 兼容
 * ──────────────────────────────────────────────────────────── */

/// 一个最小化的 `Policy` 片段：只含网络字段。
///
/// 〔用于验证「旧 policy.json 喂给新代码」的兼容性〕
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct PolicyNetworkSlice {
    #[serde(default)]
    pub network_access: FlexibleNetworkAccess,
    #[serde(default)]
    pub network_enforcement: NetworkEnforcement,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub network_allow_hosts: Vec<String>,
}

/// 解析一个 policy JSON（只看网络部分）。
///
/// 〔★★ 兼容性核心〕
/// 旧 policy 没有这些字段 → 全部走 `default` →
/// `network_access = Restricted`（更严，安全方向正确）。
pub fn parse_policy_network(json: &str) -> Result<PolicyNetworkSlice, String> {
    serde_json::from_str(json).map_err(|e| format!("解析 policy 网络字段失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── NetworkEnforcement ── */

    #[test]
    fn enforcement_default_is_none() {
        assert_eq!(NetworkEnforcement::default(), NetworkEnforcement::None);
        assert!(NetworkEnforcement::default().is_none_enforcement());
    }

    #[test]
    fn enforcement_should_install_wfp_only_for_wfp() {
        assert!(NetworkEnforcement::Wfp.should_install_wfp());
        assert!(
            !NetworkEnforcement::None.should_install_wfp(),
            "★ None 不该尝试装 WFP"
        );
        assert!(
            !NetworkEnforcement::Unknown.should_install_wfp(),
            "★★ Unknown 也不该尝试（避免 unelevated 下必然失败）"
        );
    }

    #[test]
    fn enforcement_serde_kebab() {
        assert_eq!(
            serde_json::to_string(&NetworkEnforcement::None).unwrap(),
            "\"none\""
        );
        assert_eq!(
            serde_json::to_string(&NetworkEnforcement::Wfp).unwrap(),
            "\"wfp\""
        );
        assert_eq!(
            serde_json::to_string(&NetworkEnforcement::Unknown).unwrap(),
            "\"unknown\""
        );
    }

    /* ── ★★★ FlexibleNetworkAccess：兼容 bool 与字符串 ── */

    #[test]
    fn flexible_accepts_bool_true() {
        let v: FlexibleNetworkAccess = serde_json::from_str("true").expect("应接受 bool true");
        assert_eq!(v.inner(), NetworkAccess::Enabled);
        assert!(v.is_enabled());
    }

    #[test]
    fn flexible_accepts_bool_false() {
        let v: FlexibleNetworkAccess = serde_json::from_str("false").expect("应接受 bool false");
        assert_eq!(v.inner(), NetworkAccess::Restricted);
        assert!(!v.is_enabled());
    }

    #[test]
    fn flexible_accepts_string_enabled() {
        let v: FlexibleNetworkAccess = serde_json::from_str("\"enabled\"").expect("应接受");
        assert_eq!(v.inner(), NetworkAccess::Enabled);
    }

    #[test]
    fn flexible_accepts_string_restricted() {
        let v: FlexibleNetworkAccess = serde_json::from_str("\"restricted\"").expect("应接受");
        assert_eq!(v.inner(), NetworkAccess::Restricted);
    }

    #[test]
    fn flexible_rejects_unknown_string() {
        /*
         * ★★ 未知字符串必须报错，不能默认成 Restricted 或 Enabled。
         * 静默默认 = 用户以为设了，实际不是。
         */
        let r: Result<FlexibleNetworkAccess, _> = serde_json::from_str("\"maybe\"");
        assert!(r.is_err(), "★★ 未知字符串必须报错");
        let msg = r.unwrap_err().to_string();
        assert!(msg.contains("enabled") || msg.contains("restricted"), "错误应提示合法值: {msg}");
    }

    #[test]
    fn flexible_rejects_number() {
        let r: Result<FlexibleNetworkAccess, _> = serde_json::from_str("1");
        assert!(r.is_err(), "数字必须报错");
    }

    #[test]
    fn flexible_rejects_null() {
        let r: Result<FlexibleNetworkAccess, _> = serde_json::from_str("null");
        assert!(r.is_err(), "null 必须报错（不是「省略」）");
    }

    #[test]
    fn flexible_default_is_restricted() {
        assert_eq!(
            FlexibleNetworkAccess::default().inner(),
            NetworkAccess::Restricted,
            "★ 默认必须 Restricted（fail-safe）"
        );
    }

    #[test]
    fn flexible_serializes_as_string() {
        /* 序列化统一输出字符串形式（消除 codex 的不一致） */
        let v = FlexibleNetworkAccess(NetworkAccess::Enabled);
        assert_eq!(serde_json::to_string(&v).unwrap(), "\"enabled\"");
    }

    /* ── ★★★ NetworkFields 的核心语义 ── */

    #[test]
    fn allowed_network_is_allowed_status() {
        let f = NetworkFields {
            network_access: FlexibleNetworkAccess(NetworkAccess::Enabled),
            ..Default::default()
        };
        assert_eq!(f.honest_status(), NetworkStatus::Allowed);
        assert!(f.is_network_allowed());
        assert!(!f.is_network_actually_enforced());
    }

    #[test]
    fn restricted_without_enforcement_is_honest() {
        /*
         * ★★★ 这是本模块最重要的测试。
         *
         * 意图禁网（Restricted）+ 没有强制（None）
         * → 必须报告 DeniedButNotEnforced（网络实际仍可用）
         * → **不能报告成 DeniedAndEnforced（那是谎报）**
         */
        let f = NetworkFields {
            network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
            network_enforcement: NetworkEnforcement::None,
            ..Default::default()
        };
        assert_eq!(
            f.honest_status(),
            NetworkStatus::DeniedButNotEnforced,
            "★★★ 意图禁网但无强制 → 必须如实报告「未强制」"
        );
        assert!(f.honest_status().is_denied(), "从「意图」看是 denied");
        assert!(
            !f.honest_status().is_actually_denied(),
            "★★★ 但从「现实」看**没有真的禁网**"
        );
    }

    #[test]
    fn restricted_with_wfp_is_actually_enforced() {
        let f = NetworkFields {
            network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
            network_enforcement: NetworkEnforcement::Wfp,
            ..Default::default()
        };
        assert_eq!(f.honest_status(), NetworkStatus::DeniedAndEnforced);
        assert!(f.is_network_actually_enforced());
        assert!(f.honest_status().is_actually_denied());
    }

    #[test]
    fn restricted_with_unknown_is_not_enforced() {
        /*
         * ★★ Unknown 不能当作「已强制」。
         * 「不确定」必须偏向「未强制」（诚实方向）。
         */
        let f = NetworkFields {
            network_access: FlexibleNetworkAccess(NetworkAccess::Restricted),
            network_enforcement: NetworkEnforcement::Unknown,
            ..Default::default()
        };
        assert_eq!(f.honest_status(), NetworkStatus::DeniedButNotEnforced);
    }

    #[test]
    fn denied_but_not_enforced_explain_is_honest() {
        let s = NetworkStatus::DeniedButNotEnforced;
        let e = s.explain();
        assert!(e.contains("⚠️"), "★★ 必须醒目");
        assert!(e.contains("没有强制机制"), "★★ 必须说明无强制");
        assert!(e.contains("仍可访问网络"), "★★★ 必须说明实际仍可上网");
    }

    #[test]
    fn enforced_explain_is_positive() {
        let e = NetworkStatus::DeniedAndEnforced.explain();
        assert!(e.contains("已禁止"));
        assert!(!e.contains("⚠️"), "真禁网不需要警告");
    }

    /* ── ★★★ TS → Rust 映射 ── */

    #[test]
    fn ts_deny_maps_to_restricted() {
        let f = TsNetworkPolicy::Deny.to_rust();
        assert!(!f.is_network_allowed());
        assert_eq!(f.network_enforcement, NetworkEnforcement::None);
        assert!(f.network_allow_hosts.is_empty());
    }

    #[test]
    fn ts_allow_all_maps_to_enabled() {
        let f = TsNetworkPolicy::AllowAll.to_rust();
        assert!(f.is_network_allowed());
        assert_eq!(f.network_enforcement, NetworkEnforcement::None);
    }

    #[test]
    fn ts_allow_hosts_maps_to_restricted_not_enabled() {
        /*
         * ★★★ 本项最重要的映射规则。
         *
         * allow-hosts 需要 WFP 才能实现白名单。
         * 实测 unelevated 装不了 WFP（FwpmFilterAdd0 → 5）。
         * → 白名单无法实现 → 保守降级为**全禁**（不是全允许）。
         */
        let f = TsNetworkPolicy::AllowHosts {
            hosts: vec!["example.com".to_string()],
        }
        .to_rust();

        assert!(
            !f.is_network_allowed(),
            "★★★ allow-hosts 必须映射为 Restricted（不是 Enabled）—— 否则谎报白名单生效"
        );
        assert_eq!(
            f.network_enforcement,
            NetworkEnforcement::None,
            "★★★ 必须标 None（不能标 Wfp —— 那是谎报已强制）"
        );
        assert_eq!(f.network_allow_hosts, vec!["example.com".to_string()]);
    }

    #[test]
    fn ts_allow_hosts_status_is_honest() {
        let f = TsNetworkPolicy::AllowHosts {
            hosts: vec!["a.com".to_string()],
        }
        .to_rust();
        assert_eq!(
            f.honest_status(),
            NetworkStatus::DeniedButNotEnforced,
            "★★★ 白名单未实现 → 诚实报告「禁网但未强制」"
        );
    }

    #[test]
    fn default_network_fields_is_restricted() {
        let f = default_network_fields();
        assert!(!f.is_network_allowed(), "★ 默认必须禁网");
        assert_eq!(f.network_enforcement, NetworkEnforcement::None);
    }

    /* ── ★★ 旧 policy.json 兼容 ── */

    #[test]
    fn old_policy_without_network_fields_parses() {
        /*
         * ★★ 旧 policy.json 没有网络字段 → 全部走 default。
         * 结果：network_access = Restricted（更严，安全方向正确）。
         */
        let old = r#"{"workspace":"C:\\ws","write_scope":"workspace"}"#;
        let slice = parse_policy_network(old).expect("旧格式应能解析");

        assert!(
            !slice.network_access.is_enabled(),
            "★★ 旧 policy 应默认禁网（更严 = 安全方向正确）"
        );
        assert_eq!(slice.network_enforcement, NetworkEnforcement::None);
    }

    #[test]
    fn old_policy_with_bool_network_access_parses() {
        /*
         * ★★★ 兼容 codex 的布尔形式（codex 的 read-only/workspace-write 用 bool）。
         */
        let j = r#"{"network_access":true}"#;
        let slice = parse_policy_network(j).expect("布尔形式应能解析");
        assert!(slice.network_access.is_enabled());

        let j2 = r#"{"network_access":false}"#;
        let slice2 = parse_policy_network(j2).expect("布尔形式应能解析");
        assert!(!slice2.network_access.is_enabled());
    }

    #[test]
    fn new_policy_with_string_network_access_parses() {
        /* 我方统一后的字符串形式 */
        let j = r#"{"network_access":"enabled","network_enforcement":"wfp"}"#;
        let slice = parse_policy_network(j).expect("字符串形式应能解析");
        assert!(slice.network_access.is_enabled());
        assert_eq!(slice.network_enforcement, NetworkEnforcement::Wfp);
    }

    #[test]
    fn policy_with_allow_hosts_parses() {
        let j = r#"{"network_access":"restricted","network_allow_hosts":["a.com","b.com"]}"#;
        let slice = parse_policy_network(j).expect("应能解析");
        assert_eq!(slice.network_allow_hosts.len(), 2);
        assert_eq!(slice.network_allow_hosts[0], "a.com");
    }

    #[test]
    fn policy_slice_roundtrip() {
        let slice = PolicyNetworkSlice {
            network_access: FlexibleNetworkAccess(NetworkAccess::Enabled),
            network_enforcement: NetworkEnforcement::Wfp,
            network_allow_hosts: vec!["x.com".to_string()],
        };
        let j = serde_json::to_string(&slice).unwrap();
        let back: PolicyNetworkSlice = serde_json::from_str(&j).expect("往返应成功");
        assert_eq!(back, slice);
    }

    /* ── NetworkFields serde ── */

    #[test]
    fn network_fields_default_roundtrip() {
        let f = NetworkFields::default();
        let j = serde_json::to_string(&f).unwrap();
        let back: NetworkFields = serde_json::from_str(&j).expect("往返应成功");
        assert_eq!(back, f);
    }

    #[test]
    fn network_fields_omits_empty_allow_hosts() {
        let f = NetworkFields::default();
        let j = serde_json::to_string(&f).unwrap();
        assert!(
            !j.contains("network_allow_hosts"),
            "空列表应省略（避免噪音），实际: {j}"
        );
    }

    #[test]
    fn network_fields_omits_none_proxy_sid() {
        let f = NetworkFields::default();
        let j = serde_json::to_string(&f).unwrap();
        assert!(!j.contains("network_proxy_restricting_sid"));
    }

    /* ── 端到端：TS 策略 → 序列化 → 解析 ── */

    #[test]
    fn ts_policy_end_to_end() {
        for (ts, expected_allowed) in [
            (TsNetworkPolicy::Deny, false),
            (TsNetworkPolicy::AllowAll, true),
            (
                TsNetworkPolicy::AllowHosts {
                    hosts: vec!["a.com".to_string()],
                },
                false, /* ★ 保守降级 */
            ),
        ] {
            let fields = ts.to_rust();
            let j = serde_json::to_string(&fields).unwrap();
            let back: NetworkFields = serde_json::from_str(&j).expect("往返应成功");

            assert_eq!(
                back.is_network_allowed(),
                expected_allowed,
                "★ {ts:?} 往返后 allowed 应为 {expected_allowed}"
            );
            assert_eq!(back, fields, "往返应完全一致");
        }
    }
}
