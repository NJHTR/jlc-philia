//! Y2：external-sandbox 策略变体。
//!
//! 〔为什么需要〕
//! 用户可能在**外部已经隔离好的环境**里跑我们（Docker / VM / Windows Sandbox）。
//! 此时：
//!   · 我们再套 `CreateRestrictedToken` → **可能失败**（容器缺令牌功能）
//!   · 我们再改 ACL → **污染容器内的权限模型**
//! → 需要一种「不套文件限制，但保留网络意图」的模式。
//!
//! 〔源码依据（逐行）〕
//! codex `protocol/src/protocol.rs`：
//!   · `:1285-1290`（`ExternalSandbox` 变体 + 注释）
//!   · `:1252-1256`（`NetworkAccess` 枚举）
//!   · `:1419-1430`（两个映射方法）
//!   · `:1442`（`get_writable_roots_with_cwd`）
//!
//! 〔★★★ codex 的注释就是本模式的完整定义〕
//! ```rust
//! /// Indicates the process is already in an external sandbox. Allows full
//! /// disk access while honoring the provided network setting.
//! #[serde(rename = "external-sandbox")]
//! ExternalSandbox { network_access: NetworkAccess },
//! ```
//!
//! 〔★★★ 与 `danger-full-access` 的唯一区别（源码逐行对照）〕
//!
//! | 方法 | `DangerFullAccess` | `ExternalSandbox` |
//! |---|---|---|
//! | `has_full_disk_write_access` | `true` | `true`（**相同**） |
//! | `has_full_network_access` | **`true`（恒）** | **`network_access.is_enabled()`**（尊重配置） |
//! | `get_writable_roots_with_cwd` | `Vec::new()` | `Vec::new()`（相同） |
//!
//! **→ 两者在磁盘上完全相同，唯一区别是网络。**
//!
//! 〔★★★ 诚实标注：我方目前这个区别是「空的」〕
//! 我们的网络限制（W1/WFP）**尚未实现**，且 unelevated 装不了 WFP。
//! → 现在 `external-sandbox` 与 `danger-full-access` **行为上等价**。
//! → 它的价值是「**保留网络意图**」，一旦 W1 落地立刻生效。
//!
//! **→ 必须如实告知用户：选了 external-sandbox 就是放弃我们的隔离。**

use serde::{Deserialize, Serialize};

/* ────────────────────────────────────────────────────────────
 * 网络访问枚举（照 codex）
 * ──────────────────────────────────────────────────────────── */

/// 网络访问设置。
///
/// 来源：codex `protocol.rs:1252`（`NetworkAccess`）
///
/// 〔★★ 为什么是枚举而不是 `bool`〕
/// 1. **默认值更安全**：`#[default] Restricted` —— 忘写就是「限制」。
///    若用 `bool`，`#[serde(default)]` 会得到 `false`（也是限制），
///    但语义不如枚举清晰。
/// 2. **可扩展**：将来可加 `ProxyOnly` 等变体而不破坏兼容。
/// 3. **序列化更明确**：`"restricted"` / `"enabled"` 比 `false` / `true` 更易读。
///
/// **〔`Restricted` 是默认 —— fail-safe〕**
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum NetworkAccess {
    /// 限制网络（默认）。
    #[default]
    Restricted,
    /// 允许网络。
    Enabled,
}

impl NetworkAccess {
    /// 是否允许网络。
    ///
    /// 来源：codex `protocol.rs:1257`（`is_enabled`）
    pub fn is_enabled(self) -> bool {
        matches!(self, Self::Enabled)
    }
}

/* ────────────────────────────────────────────────────────────
 * 沙箱策略（照 codex 的四变体）
 * ──────────────────────────────────────────────────────────── */

/// 沙箱策略。
///
/// 来源：codex `protocol.rs:1266`（`SandboxPolicy`）
///
/// 〔serde 表示：内部标签 `type`，kebab-case〕
/// 来源：codex `:1265`（`#[serde(tag = "type", rename_all = "kebab-case")]`）
/// ```json
/// { "type": "read-only", "network_access": "restricted" }
/// { "type": "external-sandbox", "network_access": "enabled" }
/// ```
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum SandboxPolicy {
    /// 完全不限制。**危险**。
    ///
    /// 来源：codex `:1272`（`DangerFullAccess`）
    #[serde(rename = "danger-full-access")]
    DangerFullAccess,

    /// 只读。
    ///
    /// 来源：codex `:1275`（`ReadOnly`）
    #[serde(rename = "read-only")]
    ReadOnly {
        #[serde(default)]
        network_access: NetworkAccess,
    },

    /// 已在外部沙箱中：**完全磁盘访问**，但**尊重网络设置**。
    ///
    /// 来源：codex `:1285`（`ExternalSandbox`）
    ///
    /// 〔这是本模块的核心变体〕
    #[serde(rename = "external-sandbox")]
    ExternalSandbox {
        #[serde(default)]
        network_access: NetworkAccess,
    },

    /// 工作区可写。
    ///
    /// 来源：codex `:1293`（`WorkspaceWrite`）
    #[serde(rename = "workspace-write")]
    WorkspaceWrite {
        #[serde(default)]
        network_access: NetworkAccess,
        #[serde(default)]
        writable_roots: Vec<String>,
        #[serde(default)]
        exclude_tmpdir_env_var: bool,
        #[serde(default)]
        exclude_slash_tmp: bool,
    },
}

impl SandboxPolicy {
    /// 是否有**完整磁盘写权限**。
    ///
    /// 来源：codex `protocol.rs:1419`（`has_full_disk_write_access`）
    ///
    /// 〔★★ 逐行对照：`ExternalSandbox` 与 `DangerFullAccess` 都返回 `true`〕
    pub fn has_full_disk_write_access(&self) -> bool {
        match self {
            Self::DangerFullAccess => true,
            Self::ExternalSandbox { .. } => true,
            Self::ReadOnly { .. } => false,
            Self::WorkspaceWrite { .. } => false,
        }
    }

    /// 是否有**完整网络访问**。
    ///
    /// 来源：codex `protocol.rs:1425`（`has_full_network_access`）
    ///
    /// 〔★★★ 这是本模块最重要的区分〕
    /// `DangerFullAccess` → **恒 true**（不读配置）
    /// `ExternalSandbox` → **读配置**（`network_access.is_enabled()`）
    pub fn has_full_network_access(&self) -> bool {
        match self {
            Self::DangerFullAccess => true,
            Self::ExternalSandbox { network_access } => network_access.is_enabled(),
            Self::ReadOnly { network_access } => network_access.is_enabled(),
            Self::WorkspaceWrite { network_access, .. } => network_access.is_enabled(),
        }
    }

    /// 可写根列表。
    ///
    /// 来源：codex `protocol.rs:1436`（`get_writable_roots_with_cwd`）
    ///
    /// 〔★ `ExternalSandbox` 返回 `Vec::new()` —— 与 `DangerFullAccess` 相同〕
    /// 因为「完全磁盘访问」不需要列出根。
    pub fn writable_roots(&self) -> Vec<String> {
        match self {
            Self::DangerFullAccess => Vec::new(),
            Self::ExternalSandbox { .. } => Vec::new(),
            Self::ReadOnly { .. } => Vec::new(),
            Self::WorkspaceWrite { writable_roots, .. } => writable_roots.clone(),
        }
    }

    /// 是否「不套文件限制」（即不施加 ACL / 受限令牌）。
    ///
    /// 〔本章我方加的派生方法〕
    /// 用于决定「是否需要走 ACL 授权流程」。
    pub fn skips_file_confinement(&self) -> bool {
        matches!(self, Self::DangerFullAccess | Self::ExternalSandbox { .. })
    }

    /// 是否允许网络。
    pub fn network_allowed(&self) -> bool {
        self.has_full_network_access()
    }

    /// 策略名（kebab-case，与 serde 表示一致）。
    pub fn name(&self) -> &'static str {
        match self {
            Self::DangerFullAccess => "danger-full-access",
            Self::ReadOnly { .. } => "read-only",
            Self::ExternalSandbox { .. } => "external-sandbox",
            Self::WorkspaceWrite { .. } => "workspace-write",
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * ★★★ 用户告知（我方加的，codex 没有）
 * ──────────────────────────────────────────────────────────── */

/// 「责任移交」告知。
///
/// 〔为什么必须有（安全关键）〕
/// 用户选 `external-sandbox` 就是**放弃了我们的隔离**。
/// 若不明确告知，他可能以为还有保护。
///
/// codex **没有这个提示**。
///
/// 〔与 `danger-full-access` 的一致性〕
/// `danger-full-access` 我方已有 UI 标注 + 审计记录的设计。
/// `external-sandbox` 同样需要 —— 它也是「我们不保护」的模式。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponsibilityNotice {
    /// 是否必须向用户展示。
    pub required: bool,
    /// 标题。
    pub title: String,
    /// 正文。
    pub body: String,
    /// 具体的风险点（逐条）。
    pub risks: Vec<String>,
}

/// 为某个策略生成「责任移交」告知。
///
/// 〔为什么每个策略的告知不同〕
/// `danger-full-access` 放弃**全部**保护。
/// `external-sandbox` 放弃**文件**保护，但**保留网络设置**（虽然当前 W1 未实现）。
/// → 措辞必须准确，否则用户会误解。
pub fn responsibility_notice(policy: &SandboxPolicy) -> ResponsibilityNotice {
    match policy {
        SandboxPolicy::DangerFullAccess => ResponsibilityNotice {
            required: true,
            title: "危险：完全访问".to_string(),
            body: "JLC 不对该命令施加任何限制。".to_string(),
            risks: vec![
                "可以读写任意文件（包括系统目录）。".to_string(),
                "可以访问任意网络地址。".to_string(),
                "JLC 的隔离能力在此模式下**不生效**。".to_string(),
            ],
        },
        SandboxPolicy::ExternalSandbox { network_access } => {
            let mut risks = vec![
                "JLC **不施加文件限制** —— 假定外部环境（容器/VM）已隔离。".to_string(),
                "若不在容器/VM 中运行，则等同于无文件隔离。".to_string(),
            ];
            if network_access.is_enabled() {
                risks.push("外部沙箱允许网络访问。".to_string());
            } else {
                /*
                 * 〔★★★ 这条必须诚实〕
                 * 用户以为「选了 external-sandbox 且 network 受限 → 网络被禁」。
                 * 但我们的 W1（WFP）**尚未实现** → 网络限制**不生效**。
                 * → 必须明说，否则是虚假的安全承诺。
                 */
                risks.push(
                    "⚠️ 本版本**尚未实现网络限制**（W1/WFP 未落地）—— \
                     network_access=restricted 目前**不会真的禁网**。"
                        .to_string(),
                );
            }
            ResponsibilityNotice {
                required: true,
                title: "注意：外部沙箱模式".to_string(),
                body: "JLC 假定你已经在外部环境中隔离好（如 Docker / VM）。\
                       JLC 不会施加文件限制。"
                    .to_string(),
                risks,
            }
        }
        SandboxPolicy::ReadOnly { .. } | SandboxPolicy::WorkspaceWrite { .. } => {
            ResponsibilityNotice {
                required: false,
                title: String::new(),
                body: String::new(),
                risks: Vec::new(),
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * ★★ 容器检测的诚实评估（INCONCLUSIVE）
 * ──────────────────────────────────────────────────────────── */

/// 容器检测的结果。
///
/// 〔★★★ 诚实评估：这是启发式，不可靠〕
/// 常见检测手段：
///   · `/.dockerenv` 文件存在 → Docker（但可被伪造/删除）
///   · `CONTAINER` 环境变量 → 部分运行时设置
///   · cgroup 内容 → Linux 特有，Windows 不适用
///
/// **Windows 上没有可靠的容器检测方式。**
/// → 这只能作为**提示**，绝不能作为安全判据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContainerDetection {
    /// 检测到容器特征。
    DetectedInContainer { signals: Vec<String> },
    /// 未检测到（但这**不能证明**不在容器里）。
    NotDetected,
    /// 无法检测（缺信息）。
    Unknown { reason: String },
}

impl ContainerDetection {
    /// 是否检测到容器。
    pub fn is_container(&self) -> bool {
        matches!(self, Self::DetectedInContainer { .. })
    }

    /// 提示文案（供 UI 使用）。
    pub fn hint(&self, policy: &SandboxPolicy) -> Option<String> {
        match (self, policy) {
            (Self::DetectedInContainer { .. }, SandboxPolicy::ExternalSandbox { .. }) => None,
            (Self::DetectedInContainer { .. }, _) => Some(
                "检测到容器环境 —— 如果在容器里运行，推荐使用 external-sandbox 模式\
                 （避免与容器的权限模型冲突）。"
                    .to_string(),
            ),
            (Self::NotDetected, SandboxPolicy::ExternalSandbox { .. }) => Some(
                "⚠️ 未检测到容器特征，但你选择了 external-sandbox 模式 —— \
                 若不在容器/VM 中，则等同于无文件隔离。"
                    .to_string(),
            ),
            _ => None,
        }
    }
}

/// 由「检测到的信号」判定容器状态。
///
/// 〔为什么是纯函数〕
/// 实际检测需要读文件/环境变量（IO）；这里只做判定逻辑，便于穷举测试。
pub fn classify_container_signals(signals: &[String]) -> ContainerDetection {
    if signals.is_empty() {
        return ContainerDetection::NotDetected;
    }
    ContainerDetection::DetectedInContainer {
        signals: signals.to_vec(),
    }
}

/* ────────────────────────────────────────────────────────────
 * ★ 策略解析（字符串 → 策略）
 * ──────────────────────────────────────────────────────────── */

/// 解析策略名（TS 侧传来的 kebab-case 字符串）。
///
/// 〔为什么要这个函数〕
/// TS 侧传的是 `'external-sandbox'` 这样的字符串。
/// Rust 侧要转成枚举。
/// **[验证] 未知名字必须报错，不能静默降级到某个默认**
/// （静默降级 = 用户以为设了隔离，实际没有）。
pub fn parse_policy_name(
    name: &str,
    network_access: NetworkAccess,
) -> Result<SandboxPolicy, String> {
    match name {
        "danger-full-access" => Ok(SandboxPolicy::DangerFullAccess),
        "read-only" => Ok(SandboxPolicy::ReadOnly { network_access }),
        "external-sandbox" => Ok(SandboxPolicy::ExternalSandbox { network_access }),
        "workspace-write" => Ok(SandboxPolicy::WorkspaceWrite {
            network_access,
            writable_roots: Vec::new(),
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
        }),
        other => Err(format!(
            "未知的沙箱策略 {other:?} —— 必须是 danger-full-access / read-only / \
             external-sandbox / workspace-write 之一（**不静默降级**）"
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── NetworkAccess ── */

    #[test]
    fn network_access_default_is_restricted() {
        /*
         * ★★★ fail-safe：默认必须是「限制」。
         * 若默认是 Enabled → 忘写配置就放开了网络。
         */
        assert_eq!(
            NetworkAccess::default(),
            NetworkAccess::Restricted,
            "★★★ 默认必须 Restricted（fail-safe）"
        );
        assert!(!NetworkAccess::default().is_enabled());
    }

    #[test]
    fn network_access_is_enabled() {
        assert!(NetworkAccess::Enabled.is_enabled());
        assert!(!NetworkAccess::Restricted.is_enabled());
    }

    #[test]
    fn network_access_serde_kebab() {
        assert_eq!(
            serde_json::to_string(&NetworkAccess::Restricted).unwrap(),
            "\"restricted\""
        );
        assert_eq!(
            serde_json::to_string(&NetworkAccess::Enabled).unwrap(),
            "\"enabled\""
        );
    }

    /* ── ★★★ 核心语义：external-sandbox vs danger-full-access ── */

    #[test]
    fn external_sandbox_has_full_disk_access() {
        /* 来源：codex protocol.rs:1421 */
        let p = SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted,
        };
        assert!(
            p.has_full_disk_write_access(),
            "★ external-sandbox 必须与 danger-full-access 一样有完整磁盘权限"
        );
    }

    #[test]
    fn external_sandbox_honors_network_setting() {
        /*
         * ★★★ 这是 external-sandbox 与 danger-full-access 的**唯一区别**。
         * 来源：codex protocol.rs:1430
         */
        let restricted = SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted,
        };
        let enabled = SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Enabled,
        };

        assert!(
            !restricted.has_full_network_access(),
            "★★★ external-sandbox + Restricted 必须禁网（尊重配置）"
        );
        assert!(enabled.has_full_network_access());
    }

    #[test]
    fn danger_full_access_always_allows_network() {
        /*
         * ★★ 对照：danger-full-access **恒 true**，不读配置。
         * 来源：codex protocol.rs:1427
         */
        let p = SandboxPolicy::DangerFullAccess;
        assert!(
            p.has_full_network_access(),
            "★★ danger-full-access 恒允许网络（没有配置项）"
        );
    }

    #[test]
    fn external_and_danger_differ_only_in_network() {
        /*
         * ★★★ 这个测试是本模块的核心断言：
         * 两者在磁盘上相同、在网络上不同。
         */
        let ext = SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted,
        };
        let danger = SandboxPolicy::DangerFullAccess;

        assert_eq!(
            ext.has_full_disk_write_access(),
            danger.has_full_disk_write_access(),
            "★ 磁盘权限必须相同"
        );
        assert_eq!(ext.writable_roots(), danger.writable_roots(), "★ 可写根必须相同");

        assert_ne!(
            ext.has_full_network_access(),
            danger.has_full_network_access(),
            "★★★ 网络权限**必须不同**（这是唯一的区别）"
        );
    }

    #[test]
    fn read_only_and_workspace_write_deny_full_disk() {
        assert!(!SandboxPolicy::ReadOnly {
            network_access: NetworkAccess::Restricted
        }
        .has_full_disk_write_access());
        assert!(!SandboxPolicy::WorkspaceWrite {
            network_access: NetworkAccess::Restricted,
            writable_roots: vec![],
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
        }
        .has_full_disk_write_access());
    }

    #[test]
    fn read_only_honors_network() {
        assert!(!SandboxPolicy::ReadOnly {
            network_access: NetworkAccess::Restricted
        }
        .has_full_network_access());
        assert!(SandboxPolicy::ReadOnly {
            network_access: NetworkAccess::Enabled
        }
        .has_full_network_access());
    }

    #[test]
    fn workspace_write_returns_its_roots() {
        let p = SandboxPolicy::WorkspaceWrite {
            network_access: NetworkAccess::Restricted,
            writable_roots: vec![r"C:\ws".to_string()],
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
        };
        assert_eq!(p.writable_roots(), vec![r"C:\ws".to_string()]);
    }

    #[test]
    fn skips_file_confinement_only_for_full_modes() {
        assert!(SandboxPolicy::DangerFullAccess.skips_file_confinement());
        assert!(SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted
        }
        .skips_file_confinement());
        assert!(!SandboxPolicy::ReadOnly {
            network_access: NetworkAccess::Restricted
        }
        .skips_file_confinement());
        assert!(!SandboxPolicy::WorkspaceWrite {
            network_access: NetworkAccess::Restricted,
            writable_roots: vec![],
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
        }
        .skips_file_confinement());
    }

    #[test]
    fn policy_names_are_kebab() {
        assert_eq!(SandboxPolicy::DangerFullAccess.name(), "danger-full-access");
        assert_eq!(
            SandboxPolicy::ExternalSandbox {
                network_access: NetworkAccess::Restricted
            }
            .name(),
            "external-sandbox"
        );
    }

    /* ── serde ── */

    #[test]
    fn external_sandbox_serde_tag() {
        let p = SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Enabled,
        };
        let j = serde_json::to_string(&p).unwrap();
        assert!(j.contains("\"type\":\"external-sandbox\""), "实际: {j}");
        assert!(j.contains("\"network_access\":\"enabled\""), "实际: {j}");
    }

    #[test]
    fn external_sandbox_deserializes_from_codex_json() {
        /* 来源：codex 的 serde 表示 */
        let j = r#"{"type":"external-sandbox","network_access":"restricted"}"#;
        let p: SandboxPolicy = serde_json::from_str(j).expect("应能解析");
        assert_eq!(
            p,
            SandboxPolicy::ExternalSandbox {
                network_access: NetworkAccess::Restricted
            }
        );
    }

    #[test]
    fn external_sandbox_defaults_network_to_restricted() {
        /*
         * ★★★ 关键：省略 network_access 时必须默认 Restricted（fail-safe）。
         */
        let j = r#"{"type":"external-sandbox"}"#;
        let p: SandboxPolicy = serde_json::from_str(j).expect("应能解析");
        assert_eq!(
            p,
            SandboxPolicy::ExternalSandbox {
                network_access: NetworkAccess::Restricted
            },
            "★★★ 省略 network_access 必须默认 Restricted"
        );
        assert!(!p.has_full_network_access());
    }

    #[test]
    fn danger_full_access_serde() {
        let j = serde_json::to_string(&SandboxPolicy::DangerFullAccess).unwrap();
        assert!(j.contains("\"type\":\"danger-full-access\""), "实际: {j}");
    }

    #[test]
    fn all_four_policies_roundtrip() {
        let cases = vec![
            SandboxPolicy::DangerFullAccess,
            SandboxPolicy::ReadOnly {
                network_access: NetworkAccess::Enabled,
            },
            SandboxPolicy::ExternalSandbox {
                network_access: NetworkAccess::Restricted,
            },
            SandboxPolicy::WorkspaceWrite {
                network_access: NetworkAccess::Restricted,
                writable_roots: vec![r"C:\a".to_string()],
                exclude_tmpdir_env_var: true,
                exclude_slash_tmp: false,
            },
        ];
        for p in cases {
            let j = serde_json::to_string(&p).unwrap();
            let back: SandboxPolicy = serde_json::from_str(&j).expect("应能往返");
            assert_eq!(back, p, "★ 往返失败: {j}");
        }
    }

    /* ── 解析 ── */

    #[test]
    fn parse_known_names() {
        for name in [
            "danger-full-access",
            "read-only",
            "external-sandbox",
            "workspace-write",
        ] {
            assert!(
                parse_policy_name(name, NetworkAccess::Restricted).is_ok(),
                "{name} 应能解析"
            );
        }
    }

    #[test]
    fn parse_rejects_unknown_without_silent_fallback() {
        /*
         * ★★★ 未知名字必须报错，**不能静默降级**。
         * 静默降级 = 用户以为设了隔离，实际没有 → 安全风险。
         */
        for bad in ["", "external", "sandbox", "danger", "WORKSPACE-WRITE"] {
            let r = parse_policy_name(bad, NetworkAccess::Restricted);
            assert!(r.is_err(), "★★ 未知策略 {bad:?} 必须报错，实际 {r:?}");
            assert!(
                r.unwrap_err().contains("不静默降级"),
                "错误应说明不静默降级"
            );
        }
    }

    #[test]
    fn parse_is_case_sensitive() {
        /* kebab-case 严格小写；大写必须拒绝（防止误配） */
        assert!(parse_policy_name("External-Sandbox", NetworkAccess::Restricted).is_err());
    }

    /* ── ★★★ 责任移交告知 ── */

    #[test]
    fn danger_full_access_requires_notice() {
        let n = responsibility_notice(&SandboxPolicy::DangerFullAccess);
        assert!(n.required, "★ danger-full-access 必须提示");
        assert!(!n.risks.is_empty());
        assert!(n.body.contains("不对该命令施加任何限制"));
    }

    #[test]
    fn external_sandbox_requires_notice() {
        let n = responsibility_notice(&SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted,
        });
        assert!(n.required, "★★★ external-sandbox 必须提示（用户放弃了我们的隔离）");
        assert!(!n.title.is_empty());
        assert!(n.body.contains("外部环境中隔离"));
    }

    #[test]
    fn external_sandbox_notice_admits_w1_not_implemented() {
        /*
         * ★★★ 最重要的诚实性测试。
         *
         * 用户选 external-sandbox + restricted，以为网络被禁。
         * 但我们的 W1（WFP）**尚未实现** → 不会真的禁网。
         * → 若不明说，这是**虚假的安全承诺**。
         */
        let n = responsibility_notice(&SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted,
        });
        let all = n.risks.join(" ");
        assert!(
            all.contains("尚未实现网络限制"),
            "★★★ 必须明说网络限制未实现（不能虚假承诺），实际风险列表: {all}"
        );
        assert!(all.contains("不会真的禁网"), "必须说明实际不会禁网");
    }

    #[test]
    fn external_sandbox_notice_with_enabled_network_omits_w1_caveat() {
        /* 若网络本来就允许，不需要那条「未实现」的说明 */
        let n = responsibility_notice(&SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Enabled,
        });
        let all = n.risks.join(" ");
        assert!(
            !all.contains("尚未实现网络限制"),
            "允许网络时不该提「未实现禁网」"
        );
        assert!(all.contains("允许网络访问"));
    }

    #[test]
    fn safe_modes_require_no_notice() {
        assert!(!responsibility_notice(&SandboxPolicy::ReadOnly {
            network_access: NetworkAccess::Restricted
        })
        .required);
        assert!(!responsibility_notice(&SandboxPolicy::WorkspaceWrite {
            network_access: NetworkAccess::Restricted,
            writable_roots: vec![],
            exclude_tmpdir_env_var: false,
            exclude_slash_tmp: false,
        })
        .required);
    }

    /* ── 容器检测 ── */

    #[test]
    fn classify_empty_signals_is_not_detected() {
        assert_eq!(
            classify_container_signals(&[]),
            ContainerDetection::NotDetected
        );
    }

    #[test]
    fn classify_nonempty_signals_is_detected() {
        let r = classify_container_signals(&[".dockerenv".to_string()]);
        assert!(r.is_container());
    }

    #[test]
    fn container_hint_recommends_external_when_not_using_it() {
        let det = classify_container_signals(&[".dockerenv".to_string()]);
        let hint = det.hint(&SandboxPolicy::ReadOnly {
            network_access: NetworkAccess::Restricted,
        });
        assert!(hint.is_some());
        assert!(hint.unwrap().contains("external-sandbox"));
    }

    #[test]
    fn container_hint_warns_when_using_external_outside_container() {
        let det = ContainerDetection::NotDetected;
        let hint = det.hint(&SandboxPolicy::ExternalSandbox {
            network_access: NetworkAccess::Restricted,
        });
        assert!(hint.is_some(), "★ 不在容器里却用 external-sandbox → 必须警告");
        assert!(hint.unwrap().contains("等同于无文件隔离"));
    }

    #[test]
    fn container_hint_silent_when_matched() {
        /* 在容器里 + 用 external-sandbox → 无需提示 */
        let det = classify_container_signals(&[".dockerenv".to_string()]);
        assert!(det
            .hint(&SandboxPolicy::ExternalSandbox {
                network_access: NetworkAccess::Restricted,
            })
            .is_none());
    }
}
