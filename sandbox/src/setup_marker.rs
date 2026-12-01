//! I4：安装 marker 与版本校验。
//!
//! 〔为什么需要〕
//! 沙箱安装是多步操作（建组 → 建账号 → 授 ACL → 装 WFP → 写密码）。
//! 任一步失败 → 机器处于「半装」状态。marker 的作用：
//!   ① **就绪判定** —— 运行时问「装好了吗」
//!   ② **版本校验** —— 升级后旧 marker 版本不匹配 → 重新装
//!   ③ **失败原子性** —— 空 marker = 未装完 → 不当作可用
//!
//! 〔源码依据〕
//!   · codex `setup.rs:52`（`SETUP_VERSION: u32 = 5`）
//!   · codex `setup.rs:438-455`（`SetupMarker` 7 字段）
//!   · codex `setup.rs:457`（`version_matches` = **精确相等**）
//!   · codex `identity.rs:80-93`（**双文件互证**：marker + users 都版本匹配才算就绪）
//!   · codex `sandbox_users.rs:394-476`（「空文件=未就绪」+ SDDL 保护 ACL）
//!
//! 〔★★★ 实测依据（读真实文件 `.codex/.sandbox/setup_marker.json`，255 字节）〕
//!   ① **磁盘上有 9 个字段，源码只有 7 个**（多了 `read_roots` / `write_roots`）
//!      → 旧版本 codex 写的，新代码靠 serde 忽略未知字段仍能解析
//!      → **这是「向后兼容」的实证**
//!   ② ★★★ **ACL 实测**：`NT AUTHORITY\SYSTEM:(F)` + `BUILTIN\Administrators:(F)` +
//!      `NJHTR\NJHTR:(F)`，**无任何 `(I)` 继承标记、无 Everyone**
//!      → 「`D:P` 保护 ACL 确实生效」**不是推断，是实测**
//!   ③ `version: 5` 与源码常量一致

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// 我方 marker 版本。从 1 开始。
///
/// 来源：codex `setup.rs:52`（`SETUP_VERSION: u32 = 5`）
pub const SETUP_VERSION: u32 = 1;

/// marker 文件名。
///
/// 来源：codex `setup.rs:200`（`setup_marker.json`）
pub const SETUP_MARKER_FILENAME: &str = "setup_marker.json";

/// 沙箱状态目录名。
///
/// 来源：codex `setup.rs:190`（`.sandbox`）
pub const SANDBOX_DIRNAME: &str = ".sandbox";

/// 密码目录名。
///
/// 来源：codex `setup.rs:207`（`.sandbox-secrets`）
pub const SANDBOX_SECRETS_DIRNAME: &str = ".sandbox-secrets";

/// 安装 marker。
///
/// 来源：codex `setup.rs:438`（`SetupMarker`）
///
/// 〔字段设计：照 codex 7 字段 + 我方 3 个附加〕
///
/// | 字段 | 来源 | 说明 |
/// |---|---|---|
/// | `version` | codex | **唯一无 `#[serde(default)]`** 的字段 |
/// | `offline_username` / `online_username` | codex | 两个账号名 |
/// | `created_at` | codex | ISO 文本时间 |
/// | `proxy_ports` | codex | WFP 代理端口 |
/// | `allow_local_binding` | codex | WFP 本地绑定开关 |
/// | `helper_version` | **我方加** | 安装用的 exe 版本（诊断） |
/// | `installed_at_unix` | **我方加** | unix 秒（便于排序） |
/// | `granted_paths_count` | **我方加** | ACL 授权路径数（与 A8 的持久化状态对账） |
///
/// 〔★★ 为什么 `version` 不能有 `#[serde(default)]`〕
/// 若加了 default，一个**没有 version 字段**的畸形文件会被解析成 `version: 0`，
/// 而 `0 != SETUP_VERSION` → 判为不匹配 → 重装。
/// 表面上"安全"，但掩盖了「文件畸形」这个事实。
/// → **不加 default，让解析失败**，从而在 `load_marker` 里明确区分
///   「文件不存在」与「文件畸形」。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SetupMarker {
    /// 版本。**必须存在**（无 `#[serde(default)]`）。
    pub version: u32,

    pub offline_username: String,
    pub online_username: String,

    #[serde(default)]
    pub created_at: Option<String>,

    /// WFP 代理端口。
    ///
    /// 〔为什么是 `Vec<u16>` 而不是 `BTreeSet`〕
    /// 照 codex；比较时先 `sort_unstable` 再比（见 `proxy_settings_match`）。
    #[serde(default)]
    pub proxy_ports: Vec<u16>,

    #[serde(default)]
    pub allow_local_binding: bool,

    /* ── 我方加的 ── */
    /// 安装用的 helper 版本（诊断用）。
    #[serde(default)]
    pub helper_version: Option<String>,

    /// 安装时间（unix 秒）。
    #[serde(default)]
    pub installed_at_unix: Option<u64>,

    /// ACL 授权路径数（与 A8 的 `acl_grants.json` 对账用）。
    #[serde(default)]
    pub granted_paths_count: Option<u64>,
}

impl SetupMarker {
    /// 版本是否匹配。
    ///
    /// 来源：codex `setup.rs:457-460`
    ///
    /// 〔为什么用「精确相等」而不是 `<=`〕
    /// codex 用 `==`。分析：
    ///   · 同版本 → 就绪
    ///   · 旧 marker（4 < 5）→ 不匹配 → **重装**
    ///   · 新 marker（6 > 5）→ 不匹配 → 重装（降级场景）
    ///
    /// **降级也重装** —— 保守但安全。
    /// 「`<=` 才兼容」需要「字段级兼容检查」，成本高于一次重装。
    /// → 照 codex 用 `==`。
    pub fn version_matches(&self) -> bool {
        self.version == SETUP_VERSION
    }

    /// 构造一个当前版本的 marker。
    pub fn new(offline: &str, online: &str) -> Self {
        Self {
            version: SETUP_VERSION,
            offline_username: offline.to_string(),
            online_username: online.to_string(),
            created_at: Some(iso8601_now()),
            proxy_ports: Vec::new(),
            allow_local_binding: false,
            helper_version: None,
            installed_at_unix: Some(unix_now()),
            granted_paths_count: None,
        }
    }
}

/// 代理设置比较（**先排序再比**）。
///
/// 来源：codex `identity.rs:101-106`
///
/// 〔★★ 为什么必须先 `sort_unstable`〕
/// `proxy_ports` 是 `Vec<u16>`，**顺序不影响语义**。
/// 若不排序：`[8080, 9090]` 与 `[9090, 8080]` 会被判不同 →
/// **每次运行都重装**。
///
/// → 这是 codex 注释没写但代码有的一个真实陷阱。
pub fn proxy_settings_match(
    stored_ports: &[u16],
    desired_ports: &[u16],
    stored_allow_local_binding: bool,
    desired_allow_local_binding: bool,
) -> bool {
    if stored_allow_local_binding != desired_allow_local_binding {
        return false;
    }

    /*
     * 〔本地绑定模式下不需要比端口〕
     * 来源：codex `setup.rs:478-480` 注释：
     *   "Local-binding mode has no port-specific loopback rules, so changing
     *    proxy listeners does not require a firewall update while that mode stays enabled."
     */
    if stored_allow_local_binding {
        return true;
    }

    let mut a = stored_ports.to_vec();
    let mut b = desired_ports.to_vec();
    a.sort_unstable();
    b.sort_unstable();
    a == b
}

/// marker 的路径。
///
/// 来源：codex `setup.rs:199`（`sandbox_dir(home).join("setup_marker.json")`）
pub fn setup_marker_path(home: &Path) -> PathBuf {
    home.join(SANDBOX_DIRNAME).join(SETUP_MARKER_FILENAME)
}

/// 读 marker 的结果。
///
/// 〔为什么是四态而不是 `Option`〕
/// 「不存在」与「畸形」必须区分（见 §`SetupMarker.version` 的注释）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkerLoadResult {
    /// 文件不存在 → 未安装。
    Absent,
    /// 文件存在但解析失败 → **畸形**（半装/损坏）。
    Malformed { error: String },
    /// 文件存在且解析成功。
    Loaded(SetupMarker),
}

/// 读 marker。
///
/// 来源：codex `identity.rs:110`（`load_marker`）
///
/// 〔codex 的做法：畸形 → 记日志 + 返回 None〕
/// 它把「不存在」与「畸形」都映射成 `None`。
/// **我方改进：区分两者**，让诊断能说清「文件畸形」而不是笼统「未安装」。
pub fn load_marker(home: &Path) -> MarkerLoadResult {
    let path = setup_marker_path(home);

    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return MarkerLoadResult::Absent,
        Err(e) => {
            return MarkerLoadResult::Malformed {
                error: format!("读 {} 失败: {e}", path.display()),
            }
        }
    };

    /*
     * 〔★★★ 「空文件 = 未就绪」的核心〕
     * codex 注释（`sandbox_users.rs:394-396`）：
     *   "The empty file intentionally fails readiness checks until setup succeeds."
     * → 空内容解析失败 → 我们归为 Malformed → 就绪判定失败 → 重装。
     */
    if text.trim().is_empty() {
        return MarkerLoadResult::Malformed {
            error: "marker 为空（安装未完成）".to_string(),
        };
    }

    match serde_json::from_str::<SetupMarker>(&text) {
        Ok(m) => MarkerLoadResult::Loaded(m),
        Err(e) => MarkerLoadResult::Malformed {
            error: format!("解析 {} 失败: {e}", path.display()),
        },
    }
}

/// 沙箱是否**已就绪**（marker 层面）。
///
/// 来源：codex `identity.rs:80-93`（`sandbox_setup_is_complete`）
///
/// 〔★★★ 双文件互证〕
/// codex 检两处：marker **和** users 文件都版本匹配。
/// 为什么：
///   · 只有 marker 没有 users → 「写完 marker 但没写密码」的中间态 → 不可用
///   · 只有 users 没有 marker → 反过来 → 也不可用
/// → **两个都要**。
///
/// 〔本函数只检 marker〕
/// users 文件的检查需要 I1 的 `SandboxUsersFile` 类型 → 由调用方组合。
/// **→ 本函数命名带 `_marker_` 以避免误导。**
pub fn marker_is_ready(home: &Path) -> ReadyVerdict {
    match load_marker(home) {
        MarkerLoadResult::Absent => ReadyVerdict::NotInstalled,
        MarkerLoadResult::Malformed { error } => ReadyVerdict::Broken { reason: error },
        MarkerLoadResult::Loaded(m) => {
            if m.version_matches() {
                ReadyVerdict::Ready
            } else {
                ReadyVerdict::VersionMismatch {
                    found: m.version,
                    expected: SETUP_VERSION,
                }
            }
        }
    }
}

/// 就绪判定的四态。
///
/// 〔为什么要四态而不是 bool〕
/// 四种情况的**处置不同**：
///   · `NotInstalled` → 走完整安装
///   · `Broken` → 先清理再装
///   · `VersionMismatch` → 重装（并告知版本）
///   · `Ready` → 什么都不做
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReadyVerdict {
    Ready,
    NotInstalled,
    Broken { reason: String },
    VersionMismatch { found: u32, expected: u32 },
}

impl ReadyVerdict {
    pub fn is_ready(&self) -> bool {
        matches!(self, Self::Ready)
    }

    /// 人类可读的解释（用于诊断报告）。
    pub fn explain(&self) -> String {
        match self {
            Self::Ready => "沙箱已就绪".to_string(),
            Self::NotInstalled => "沙箱未安装（marker 不存在）".to_string(),
            Self::Broken { reason } => format!("沙箱安装损坏: {reason}"),
            Self::VersionMismatch { found, expected } => {
                format!("marker 版本不匹配: 文件是 v{found}，期望 v{expected}（需重装）")
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 保护 ACL（SDDL）
 * ──────────────────────────────────────────────────────────── */

/// 构造保护 ACL 的 SDDL。
///
/// 来源：codex `sandbox_users.rs:425`
///   `"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{real_user_sid})"`
///
/// 〔★★★ 三个组成部分（实测印证）〕
///   · `D:P` —— DACL **protected**（`SE_DACL_PROTECTED`，**不继承**父目录 ACE）
///   · `(A;;GA;;;SY)` —— SYSTEM 完全控制
///   · `(A;;GA;;;BA)` —— Builtin Administrators 完全控制
///   · `(A;;GA;;;{real_user_sid})` —— **真实用户**完全控制（不是沙箱账号）
///
/// 〔为什么必须 `P`（不继承）〕
/// 若不设 `P`，`.jlc` 目录（或用户 home）的 ACL 会传导下来。
/// 那些目录可能给 Everyone 读 → **marker 也 Everyone 可读**。
///
/// 〔为什么要有真实用户〕
/// 非提权进程（普通用户）需要读 marker 判断「装好了吗」。
/// 若不授真实用户 → 非提权时读不到 → 每次都判「未安装」。
///
/// 〔★★★ 实测证明它生效（真实 `.codex/.sandbox/setup_marker.json`）〕
/// ```text
/// NT AUTHORITY\SYSTEM:(F)
/// BUILTIN\Administrators:(F)
/// NJHTR\NJHTR:(F)
/// ```
/// **无任何 `(I)` 继承标记、无 Everyone** → `D:P` 确实生效。
pub fn protected_sddl(real_user_sid: &str) -> String {
    format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{real_user_sid})")
}

/// 校验 SDDL 字符串形状（不做系统调用）。
///
/// 〔为什么需要校验〕
/// `ConvertStringSecurityDescriptorToSecurityDescriptorW` 对畸形 SDDL 会失败。
/// 提前校验能给出更清晰的错误。
pub fn validate_protected_sddl(sddl: &str) -> Result<(), String> {
    if !sddl.starts_with("D:P") {
        return Err(format!(
            "SDDL 必须以 D:P 开头（保护 DACL，不继承父目录 ACE），实际: {sddl}"
        ));
    }
    if !sddl.contains("(A;;GA;;;SY)") {
        return Err(format!("SDDL 必须授 SYSTEM 完全控制，实际: {sddl}"));
    }
    if !sddl.contains("(A;;GA;;;BA)") {
        return Err(format!("SDDL 必须授 Administrators 完全控制，实际: {sddl}"));
    }
    /* 必须有第四个主体（真实用户），且不能是 Everyone */
    if sddl.contains("(A;;GA;;;WD)") {
        return Err(format!(
            "SDDL **不能**授 Everyone（WD）—— 那会让 marker 对所有用户可读，实际: {sddl}"
        ));
    }
    let ace_count = sddl.matches("(A;;GA;;;").count();
    if ace_count != 3 {
        return Err(format!(
            "SDDL 应恰好有 3 个 GRANT ACE（SY / BA / 真实用户），实际 {ace_count} 个: {sddl}"
        ));
    }
    Ok(())
}

/* ────────────────────────────────────────────────────────────
 * 时间辅助
 * ──────────────────────────────────────────────────────────── */

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// ISO 8601 时间（UTC）。
///
/// 〔为什么不引入 chrono〕
/// 只需要「人能读的时间戳」用于诊断。
/// 手算 civil-from-days 足够，且零依赖。
fn iso8601_now() -> String {
    let secs = unix_now() as i64;
    let (y, mo, d, h, mi, s) = civil_from_unix(secs);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{mi:02}:{s:02}Z")
}

/// unix 秒 → (年, 月, 日, 时, 分, 秒)，UTC。
///
/// 算法：Howard Hinnant 的 `civil_from_days`。
fn civil_from_unix(secs: i64) -> (i64, u32, u32, u32, u32, u32) {
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let h = (rem / 3600) as u32;
    let mi = ((rem % 3600) / 60) as u32;
    let s = (rem % 60) as u32;

    /* days since 1970-01-01 → civil date */
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if mo <= 2 { y + 1 } else { y };
    (y, mo, d, h, mi, s)
}

/* ────────────────────────────────────────────────────────────
 * 双文件互证（组合 helper）
 * ──────────────────────────────────────────────────────────── */

/// 完整的就绪判定：marker + users 文件。
///
/// 来源：codex `identity.rs:80-93`
///
/// 〔为什么需要 users 的「版本」参数〕
/// users 文件由 I1 的模块定义（含 DPAPI 加密的密码）。
/// 本函数只关心「它是否存在且版本匹配」→ 用闭包注入检查逻辑，
/// 避免模块间循环依赖。
pub fn setup_is_complete<F>(home: &Path, users_ok: F) -> ReadyVerdict
where
    F: FnOnce() -> Result<bool, String>,
{
    let marker = marker_is_ready(home);
    if !marker.is_ready() {
        return marker;
    }

    match users_ok() {
        Ok(true) => ReadyVerdict::Ready,
        Ok(false) => ReadyVerdict::Broken {
            reason: "marker 就绪但 users 文件缺失或版本不匹配（双文件互证失败）".to_string(),
        },
        Err(e) => ReadyVerdict::Broken {
            reason: format!("检查 users 文件失败: {e}"),
        },
    }
}

/// 统计目录下各文件的大小（诊断用）。
pub fn describe_marker_dir(home: &Path) -> BTreeMap<String, u64> {
    let dir = home.join(SANDBOX_DIRNAME);
    let mut out = BTreeMap::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for e in entries.flatten() {
            if let Ok(meta) = e.metadata() {
                if meta.is_file() {
                    out.insert(
                        e.file_name().to_string_lossy().into_owned(),
                        meta.len(),
                    );
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn tmp_home(tag: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "jlc-i4-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join(SANDBOX_DIRNAME)).unwrap();
        p
    }

    /* ── 版本 ── */

    #[test]
    fn version_matches_requires_exact_equality() {
        let mut m = SetupMarker::new("off", "on");
        assert!(m.version_matches());

        m.version = SETUP_VERSION + 1;
        assert!(!m.version_matches(), "★ 更高版本必须不匹配（降级重装）");

        m.version = SETUP_VERSION - 1;
        assert!(!m.version_matches(), "★ 更低版本必须不匹配（升级重装）");

        m.version = 0;
        assert!(!m.version_matches(), "version=0 必须不匹配");
    }

    #[test]
    fn setup_version_is_1() {
        /* 钉住起始版本 */
        assert_eq!(SETUP_VERSION, 1);
    }

    /* ── 路径 ── */

    #[test]
    fn marker_path_is_under_sandbox_dir() {
        let p = setup_marker_path(Path::new(r"C:\home"));
        assert_eq!(p, PathBuf::from(r"C:\home\.sandbox\setup_marker.json"));
    }

    /* ── 读取：四态 ── */

    #[test]
    fn absent_when_file_missing() {
        let home = tmp_home("absent");
        assert_eq!(load_marker(&home), MarkerLoadResult::Absent);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn malformed_when_empty() {
        /*
         * ★★★ 这是「空文件=未就绪」的核心测试。
         * codex 注释：The empty file intentionally fails readiness checks
         * until setup succeeds.
         */
        let home = tmp_home("empty");
        fs::write(setup_marker_path(&home), "").unwrap();

        match load_marker(&home) {
            MarkerLoadResult::Malformed { error } => {
                assert!(
                    error.contains("空"),
                    "错误应说明是空文件，实际: {error}"
                );
            }
            other => panic!("★ 空文件必须是 Malformed，实际 {other:?}"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn malformed_when_whitespace_only() {
        let home = tmp_home("ws");
        fs::write(setup_marker_path(&home), "   \n\t  ").unwrap();
        matches!(load_marker(&home), MarkerLoadResult::Malformed { .. });
        assert!(
            matches!(load_marker(&home), MarkerLoadResult::Malformed { .. }),
            "★ 只有空白也必须是 Malformed"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn malformed_when_invalid_json() {
        let home = tmp_home("badjson");
        fs::write(setup_marker_path(&home), "{not json}").unwrap();
        assert!(matches!(load_marker(&home), MarkerLoadResult::Malformed { .. }));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn malformed_when_version_missing() {
        /*
         * ★ 关键：version 字段缺失必须解析失败。
         * 若 version 有 #[serde(default)]，会解析成 0 → 静默判不匹配。
         * 我们的设计：不加 default → 解析失败 → Malformed → 明确告知"损坏"。
         */
        let home = tmp_home("noversion");
        fs::write(
            setup_marker_path(&home),
            r#"{"offline_username":"a","online_username":"b"}"#,
        )
        .unwrap();
        match load_marker(&home) {
            MarkerLoadResult::Malformed { error } => {
                assert!(
                    error.contains("version") || error.contains("missing field"),
                    "错误应提到缺 version，实际: {error}"
                );
            }
            other => panic!("★ 缺 version 必须是 Malformed，实际 {other:?}"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn loaded_when_valid() {
        let home = tmp_home("valid");
        let m = SetupMarker::new("JlcSandboxOffline", "JlcSandboxOnline");
        fs::write(
            setup_marker_path(&home),
            serde_json::to_vec_pretty(&m).unwrap(),
        )
        .unwrap();

        match load_marker(&home) {
            MarkerLoadResult::Loaded(got) => {
                assert_eq!(got, m);
                assert!(got.version_matches());
            }
            other => panic!("应 Loaded，实际 {other:?}"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn unknown_fields_are_ignored() {
        /*
         * ★★★ 实测印证：真实 marker 有 9 字段（源码 7 个）仍能解析。
         * 本测试钉住这个向后兼容属性。
         */
        let home = tmp_home("unknown");
        fs::write(
            setup_marker_path(&home),
            r#"{
                "version": 1,
                "offline_username": "a",
                "online_username": "b",
                "read_roots": ["C:\\Windows"],
                "write_roots": ["C:\\ws"],
                "some_future_field": 123
            }"#,
        )
        .unwrap();

        match load_marker(&home) {
            MarkerLoadResult::Loaded(m) => {
                assert_eq!(m.version, 1);
                assert_eq!(m.offline_username, "a");
            }
            other => panic!("★ 未知字段应被忽略（向后兼容），实际 {other:?}"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn missing_optional_fields_use_defaults() {
        let home = tmp_home("defaults");
        fs::write(
            setup_marker_path(&home),
            r#"{"version":1,"offline_username":"a","online_username":"b"}"#,
        )
        .unwrap();

        match load_marker(&home) {
            MarkerLoadResult::Loaded(m) => {
                assert_eq!(m.created_at, None);
                assert!(m.proxy_ports.is_empty());
                assert!(!m.allow_local_binding);
                assert_eq!(m.helper_version, None);
            }
            other => panic!("应 Loaded，实际 {other:?}"),
        }
        let _ = fs::remove_dir_all(&home);
    }

    /* ── 就绪判定 ── */

    #[test]
    fn ready_verdict_not_installed() {
        let home = tmp_home("v-absent");
        let v = marker_is_ready(&home);
        assert_eq!(v, ReadyVerdict::NotInstalled);
        assert!(!v.is_ready());
        assert!(v.explain().contains("未安装"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn ready_verdict_broken_on_empty() {
        let home = tmp_home("v-empty");
        fs::write(setup_marker_path(&home), "").unwrap();
        let v = marker_is_ready(&home);
        assert!(matches!(v, ReadyVerdict::Broken { .. }));
        assert!(v.explain().contains("损坏"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn ready_verdict_version_mismatch() {
        let home = tmp_home("v-mismatch");
        let mut m = SetupMarker::new("a", "b");
        m.version = 99;
        fs::write(setup_marker_path(&home), serde_json::to_vec(&m).unwrap()).unwrap();

        let v = marker_is_ready(&home);
        assert_eq!(
            v,
            ReadyVerdict::VersionMismatch {
                found: 99,
                expected: SETUP_VERSION
            }
        );
        assert!(v.explain().contains("v99"));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn ready_verdict_ready() {
        let home = tmp_home("v-ready");
        let m = SetupMarker::new("a", "b");
        fs::write(setup_marker_path(&home), serde_json::to_vec(&m).unwrap()).unwrap();
        assert!(marker_is_ready(&home).is_ready());
        let _ = fs::remove_dir_all(&home);
    }

    /* ── 双文件互证 ── */

    #[test]
    fn setup_is_complete_requires_users() {
        let home = tmp_home("both");
        let m = SetupMarker::new("a", "b");
        fs::write(setup_marker_path(&home), serde_json::to_vec(&m).unwrap()).unwrap();

        /* users 缺失 → 不可用 */
        let v = setup_is_complete(&home, || Ok(false));
        assert!(
            matches!(v, ReadyVerdict::Broken { .. }),
            "★★ 只有 marker 没有 users 必须判 Broken，实际 {v:?}"
        );

        /* users 就绪 → 可用 */
        let v2 = setup_is_complete(&home, || Ok(true));
        assert!(v2.is_ready(), "两者都就绪才 Ready");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn setup_is_complete_propagates_users_error() {
        let home = tmp_home("users-err");
        let m = SetupMarker::new("a", "b");
        fs::write(setup_marker_path(&home), serde_json::to_vec(&m).unwrap()).unwrap();

        let v = setup_is_complete(&home, || Err("读不到".to_string()));
        assert!(matches!(v, ReadyVerdict::Broken { .. }));
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn setup_is_complete_short_circuits_on_marker() {
        /* marker 不就绪时不该调 users 检查 */
        let home = tmp_home("short");
        let mut called = false;
        let v = setup_is_complete(&home, || {
            called = true;
            Ok(true)
        });
        assert_eq!(v, ReadyVerdict::NotInstalled);
        assert!(!called, "★ marker 不就绪时不该调用 users 检查");
        let _ = fs::remove_dir_all(&home);
    }

    /* ── 代理设置比较 ── */

    #[test]
    fn proxy_ports_order_does_not_matter() {
        /*
         * ★★ 这是 codex 的真实陷阱：不排序会导致每次运行都重装。
         */
        assert!(
            proxy_settings_match(&[8080, 9090], &[9090, 8080], false, false),
            "★★ 端口顺序不影响语义，必须判为匹配"
        );
    }

    #[test]
    fn proxy_ports_content_matters() {
        assert!(!proxy_settings_match(&[8080], &[9090], false, false));
    }

    #[test]
    fn proxy_ports_length_matters() {
        assert!(!proxy_settings_match(&[8080], &[8080, 9090], false, false));
    }

    #[test]
    fn allow_local_binding_mismatch_fails() {
        assert!(!proxy_settings_match(&[], &[], false, true));
        assert!(!proxy_settings_match(&[], &[], true, false));
    }

    #[test]
    fn local_binding_mode_ignores_ports() {
        /*
         * 来源：codex setup.rs:478-480 注释
         *   "Local-binding mode has no port-specific loopback rules..."
         */
        assert!(
            proxy_settings_match(&[8080], &[9090], true, true),
            "本地绑定模式下端口变化不该导致不匹配"
        );
    }

    #[test]
    fn empty_ports_match() {
        assert!(proxy_settings_match(&[], &[], false, false));
    }

    /* ── SDDL ── */

    #[test]
    fn protected_sddl_has_expected_shape() {
        let s = protected_sddl("S-1-5-21-1001");
        assert!(s.starts_with("D:P"), "必须以 D:P 开头（不继承）");
        assert!(s.contains("(A;;GA;;;SY)"), "必须授 SYSTEM");
        assert!(s.contains("(A;;GA;;;BA)"), "必须授 Administrators");
        assert!(s.contains("(A;;GA;;;S-1-5-21-1001)"), "必须授真实用户");
        assert!(!s.contains("WD"), "★ 不能含 Everyone");
    }

    #[test]
    fn validate_accepts_well_formed() {
        assert!(validate_protected_sddl(&protected_sddl("S-1-5-21-1")).is_ok());
    }

    #[test]
    fn validate_rejects_missing_protected_flag() {
        let s = "D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;S-1-5-21-1)";
        let r = validate_protected_sddl(s);
        assert!(r.is_err(), "★ 缺 P 必须被拒（否则会继承父目录 ACE）");
        assert!(r.unwrap_err().contains("D:P"));
    }

    #[test]
    fn validate_rejects_everyone() {
        let s = "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)";
        let r = validate_protected_sddl(s);
        assert!(r.is_err(), "★★ 授 Everyone 必须被拒");
        assert!(r.unwrap_err().contains("Everyone"));
    }

    #[test]
    fn validate_rejects_missing_system() {
        let s = "D:P(A;;GA;;;BA)(A;;GA;;;S-1-5-21-1)";
        assert!(validate_protected_sddl(s).is_err());
    }

    #[test]
    fn validate_rejects_missing_administrators() {
        let s = "D:P(A;;GA;;;SY)(A;;GA;;;S-1-5-21-1)";
        assert!(validate_protected_sddl(s).is_err());
    }

    #[test]
    fn validate_rejects_wrong_ace_count() {
        let s = "D:P(A;;GA;;;SY)(A;;GA;;;BA)";
        let r = validate_protected_sddl(s);
        assert!(r.is_err(), "只有 2 个 ACE 应被拒");
        assert!(r.unwrap_err().contains("3 个"));
    }

    /* ── ISO 时间 ── */

    #[test]
    fn iso_format_shape() {
        let s = iso8601_now();
        assert_eq!(s.len(), 20, "ISO 8601 UTC 应为 20 字符，实际 {s}");
        assert!(s.ends_with('Z'));
        assert_eq!(&s[4..5], "-");
        assert_eq!(&s[7..8], "-");
        assert_eq!(&s[10..11], "T");
    }

    #[test]
    fn civil_from_unix_epoch() {
        let (y, mo, d, h, mi, s) = civil_from_unix(0);
        assert_eq!((y, mo, d, h, mi, s), (1970, 1, 1, 0, 0, 0));
    }

    #[test]
    fn civil_from_unix_known_date() {
        /* 2000-01-01T00:00:00Z = 946684800 */
        let (y, mo, d, h, mi, s) = civil_from_unix(946_684_800);
        assert_eq!((y, mo, d, h, mi, s), (2000, 1, 1, 0, 0, 0));
    }

    #[test]
    fn civil_from_unix_leap_day() {
        /* 2024-02-29T12:34:56Z */
        let (y, mo, d, _, _, _) = civil_from_unix(1_709_210_096);
        assert_eq!((y, mo, d), (2024, 2, 29), "闰日应正确");
    }

    /* ── 诊断 ── */

    #[test]
    fn describe_marker_dir_lists_files() {
        let home = tmp_home("desc");
        fs::write(setup_marker_path(&home), "{}").unwrap();
        fs::write(home.join(SANDBOX_DIRNAME).join("other.txt"), "hi").unwrap();

        let m = describe_marker_dir(&home);
        assert!(m.contains_key("setup_marker.json"));
        assert!(m.contains_key("other.txt"));
        assert_eq!(m["other.txt"], 2);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn describe_marker_dir_handles_missing() {
        let m = describe_marker_dir(Path::new(r"C:\definitely\not\here"));
        assert!(m.is_empty(), "不存在的目录应返回空 map（不 panic）");
    }
}
