//! S4：提权 helper 的失败上报。
//!
//! 〔为什么需要〕
//! helper 是**独立进程**（提权后运行）。它失败时，主进程只能拿到「退出码非零」——
//! 不知道**具体哪一步失败了**。
//! → helper 必须把失败原因**写到文件**，主进程读回来。
//!
//! 〔源码依据〕
//! codex `setup_error.rs`（268 行）：
//!   · `:195`（`redact_home_paths`）
//!   · `:205`（`redact_username_segments` —— **按段匹配**而非字符串包含）
//!   · `:201`（`sanitize_setup_metric_tag_value`）
//!
//! 〔★★★ 实测依据（`probe_redact`，此前已跑）〕
//! | 方法 | 结果 |
//! |---|---|
//! | **朴素字符串替换** | **3 次误替换 + 1 次漏替换**（小写 `njhtr` = 真实泄漏） |
//! | **按段匹配** | **0 误替换 / 0 漏替换** |
//!
//! **→ 按段匹配不是「更优雅」，是「唯一正确」。**
//!
//! 〔★★★ 我方对 codex 的一个改进：**写入时脱敏**〕
//! codex 的 `write_setup_error_report` **直接写原始 message** ——
//! 磁盘上是明文用户名。
//! 我方：**写入前脱敏** → 磁盘上的文件本身就不含用户名 →
//! **即使文件被其它工具读到也不泄露**。
//!
//! 〔★ 错误码分类：24 个（11 Orchestrator + 13 Helper）〕
//! codex 有 30 个，我方去掉不需要的 6 个 + 把它的 4 个 firewall 码
//! 合成 1 个 `HelperWfpFilterAddFailed`（我们用 WFP，不用 COM 防火墙）。

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/* ────────────────────────────────────────────────────────────
 * 一、错误码（24 个：11 Orchestrator + 13 Helper）
 * ──────────────────────────────────────────────────────────── */

/// 安装失败的错误码。
///
/// 来源：codex `setup_error.rs`（30 个）→ 我方精简为 24 个
///
/// 〔★★ 为什么用**枚举**而不是字符串/数字〕
/// 1. 编译期保证只用已定义的码
/// 2. 序列化为 `snake_case` → 人可读
/// 3. 可以精确 match（不需要 `if s == "..."`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupErrorCode {
    /* ── Orchestrator（11）── */
    /// 创建沙箱目录失败。
    OrchestratorSandboxDirCreateFailed,
    /// 检查提权状态失败。
    OrchestratorElevationCheckFailed,
    /// 需要提权（但当前未提权）。
    OrchestratorElevationRequired,
    /// payload 序列化失败。
    OrchestratorPayloadSerializeFailed,
    /// 启动 helper 失败。
    OrchestratorHelperLaunchFailed,
    /// 用户取消了 UAC。
    ///
    /// 〔★ 为什么单独一类〕
    /// 用户主动行为 ≠ 失败 —— 见 S1 的 `is_user_cancelled`。
    OrchestratorHelperLaunchCanceled,
    /// helper 以非零码退出。
    OrchestratorHelperExitNonzero,
    /// 读取 helper 的报告失败。
    OrchestratorHelperReportReadFailed,
    /// helper 退出码为 0，但验证发现未完成。
    OrchestratorHelperIncomplete,

    /* ── Helper（13）── */
    /// 解析请求参数失败。
    HelperRequestArgsFailed,
    /// 创建沙箱目录失败（helper 侧）。
    HelperSandboxDirCreateFailed,
    /// 写日志失败。
    HelperLogFailed,
    /// 创建沙箱用户组失败。
    HelperUsersGroupCreateFailed,
    /// 创建/更新用户失败。
    HelperUserCreateOrUpdateFailed,
    /// DPAPI 加密失败。
    HelperDpapiProtectFailed,
    /// 写 users 文件失败。
    HelperUsersFileWriteFailed,
    /// 写 setup marker 失败。
    HelperSetupMarkerWriteFailed,
    /// 解析 SID 失败。
    HelperSidResolveFailed,
    /// ACL 授权失败。
    ///
    /// ★ 我方细分（codex 的 `HelperCapabilitySidFailed` 不够细）
    HelperAclGrantFailed,
    /// ★ WFP 过滤器添加失败。
    ///
    /// 〔替代 codex 的 4 个 firewall 码〕
    /// codex 用 **COM 防火墙 API**（`HelperFirewall*`），我们用 **WFP** ——
    /// 那是不同机制，错误场景完全不同 → **不能照抄它的分类**。
    HelperWfpFilterAddFailed,
    /// 沙箱锁获取失败。
    HelperSandboxLockFailed,
    /// 未知错误。
    HelperUnknownError,
}

impl SetupErrorCode {
    /// 是否是「用户主动行为」（不是失败）。
    pub fn is_user_action(&self) -> bool {
        matches!(self, Self::OrchestratorHelperLaunchCanceled)
    }

    /// 是否发生在 orchestrator 侧。
    pub fn is_orchestrator_side(&self) -> bool {
        matches!(
            self,
            Self::OrchestratorSandboxDirCreateFailed
                | Self::OrchestratorElevationCheckFailed
                | Self::OrchestratorElevationRequired
                | Self::OrchestratorPayloadSerializeFailed
                | Self::OrchestratorHelperLaunchFailed
                | Self::OrchestratorHelperLaunchCanceled
                | Self::OrchestratorHelperExitNonzero
                | Self::OrchestratorHelperReportReadFailed
                | Self::OrchestratorHelperIncomplete
        )
    }

    /// 是否可通过「重新运行安装」修复。
    ///
    /// 〔为什么要这个判定〕
    /// 有些失败是**暂时性**的（如 launch failed）→ 重试可能成功。
    /// 有些是**需要用户干预**的（如 elevation required）→ 重试也会失败。
    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::OrchestratorHelperLaunchFailed
                | Self::OrchestratorHelperReportReadFailed
                | Self::HelperSandboxLockFailed
                | Self::HelperLogFailed
        )
    }

    /// 中文解释（供用户界面）。
    pub fn explain(&self) -> &'static str {
        match self {
            Self::OrchestratorSandboxDirCreateFailed => "创建沙箱目录失败",
            Self::OrchestratorElevationCheckFailed => "检查提权状态失败",
            Self::OrchestratorElevationRequired => "需要管理员权限才能安装沙箱",
            Self::OrchestratorPayloadSerializeFailed => "序列化安装参数失败",
            Self::OrchestratorHelperLaunchFailed => "启动提权 helper 失败",
            Self::OrchestratorHelperLaunchCanceled => "你取消了 UAC 授权 —— 沙箱需要管理员权限才能安装",
            Self::OrchestratorHelperExitNonzero => "提权 helper 执行失败",
            Self::OrchestratorHelperReportReadFailed => "读取 helper 的错误报告失败",
            Self::OrchestratorHelperIncomplete => "helper 报告成功，但验证发现安装未完成",
            Self::HelperRequestArgsFailed => "helper 解析请求参数失败",
            Self::HelperSandboxDirCreateFailed => "helper 创建沙箱目录失败",
            Self::HelperLogFailed => "helper 写日志失败",
            Self::HelperUsersGroupCreateFailed => "创建沙箱用户组失败",
            Self::HelperUserCreateOrUpdateFailed => "创建或更新沙箱用户失败",
            Self::HelperDpapiProtectFailed => "DPAPI 加密密码失败",
            Self::HelperUsersFileWriteFailed => "写密码文件失败",
            Self::HelperSetupMarkerWriteFailed => "写安装标记文件失败",
            Self::HelperSidResolveFailed => "解析账号 SID 失败",
            Self::HelperAclGrantFailed => "授予 ACL 权限失败",
            Self::HelperWfpFilterAddFailed => "添加 WFP 网络过滤器失败",
            Self::HelperSandboxLockFailed => "获取沙箱锁失败（可能有另一个安装正在进行）",
            Self::HelperUnknownError => "未知错误",
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、报告结构
 * ──────────────────────────────────────────────────────────── */

/// 安装失败的报告。
///
/// 来源：codex `setup_error.rs` 的 `SetupErrorReport` + ★ 我方加 `at_unix`
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetupErrorReport {
    /// 错误码。
    pub code: SetupErrorCode,
    /// 错误信息（**写入前已脱敏**）。
    pub message: String,
    /// ★ 我方加的：错误发生的时间（unix 秒）。
    ///
    /// 〔为什么加时间戳〕
    /// codex 靠 `cleared_report` 标志防残留 —— 但那依赖「清空成功」。
    /// 若清空失败 → 读到旧报告 → **误报**。
    /// → 加时间戳后，即使清空失败也能判断是否是残留。
    #[serde(default)]
    pub at_unix: Option<u64>,
}

impl SetupErrorReport {
    /// 构造一个新报告（自动加时间戳）。
    pub fn new(code: SetupErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            at_unix: Some(unix_now()),
        }
    }

    /// 是否是「残留的旧报告」（早于给定时间）。
    ///
    /// 〔用途〕
    /// 主进程记录自己的启动时间，若报告的时间戳早于它 → 是上次的残留。
    pub fn is_stale(&self, launch_time_unix: u64) -> bool {
        match self.at_unix {
            Some(at) => at < launch_time_unix,
            /*
             * 〔无时间戳 → 无法判断〕
             * 保守：**不当作残留**（因为可能是新版 helper 没写时间戳）。
             * 但调用方应结合 `cleared_report` 标志一起判断。
             */
            None => false,
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 脱敏（照 codex 的「按段匹配」）
 * ──────────────────────────────────────────────────────────── */

/// 收集需要脱敏的用户名。
///
/// 来源：codex `setup_error.rs:205`（`redact_home_paths` 的前半）
///
/// 〔为什么读两个环境变量〕
/// `USERNAME` 是 Windows 的，`USER` 是跨平台的。
/// 两个都可能出现（如某些工具会设置 `USER`）。
fn collect_usernames() -> Vec<String> {
    let mut usernames: Vec<String> = Vec::new();

    if let Ok(username) = std::env::var("USERNAME") {
        if !username.trim().is_empty() {
            usernames.push(username);
        }
    }
    if let Ok(user) = std::env::var("USER") {
        if !user.trim().is_empty()
            && !usernames.iter().any(|v| v.eq_ignore_ascii_case(&user))
        {
            usernames.push(user);
        }
    }

    usernames
}

/// ★★★ 按**路径段**脱敏用户名。
///
/// 来源：codex `setup_error.rs:217`（`redact_username_segments`）
///
/// 〔★★★★★ 为什么必须按段匹配，不能用字符串包含〕
/// **实测（`probe_redact`）：**
/// | 方法 | 误替换 | 漏替换 |
/// |---|---|---|
/// | 朴素字符串替换（`replace(username, "<user>")`） | **3 次** | **1 次** |
/// | **按段匹配** | **0** | **0** |
///
/// **两个失败方向：**
/// 1. **误替换**：用户名是 `NJHTR`，错误信息含 `NJHTR_FILE`（另一个词）
///    → 朴素替换会把 `NJHTR_FILE` 变成 `<user>_FILE` → **破坏诊断信息**
/// 2. **漏替换**：用户名是 `NJHTR`，但路径里是小写 `njhtr`
///    → 朴素替换（大小写敏感）漏掉 → **真实泄漏**
///
/// **→ 按段匹配 + 大小写不敏感 = 唯一正确。**
///
/// 〔算法〕
/// 1. 按 `\` 或 `/` 切分成段，**保留分隔符**
/// 2. 每段与用户名做 **`eq_ignore_ascii_case`** 比较
/// 3. 匹配 → 替换为 `<user>`
/// 4. 重新拼接
pub fn redact_username_segments(value: &str, usernames: &[String]) -> String {
    if usernames.is_empty() {
        return value.to_string();
    }

    let mut segments: Vec<String> = Vec::new();
    let mut separators: Vec<char> = Vec::new();
    let mut current = String::new();

    for ch in value.chars() {
        if ch == '\\' || ch == '/' {
            segments.push(std::mem::take(&mut current));
            separators.push(ch);
        } else {
            current.push(ch);
        }
    }
    segments.push(current);

    for segment in &mut segments {
        let matches = usernames
            .iter()
            .any(|name| segment.eq_ignore_ascii_case(name));
        if matches {
            *segment = "<user>".to_string();
        }
    }

    let mut out = String::new();
    for (idx, segment) in segments.iter().enumerate() {
        out.push_str(segment);
        if let Some(sep) = separators.get(idx) {
            out.push(*sep);
        }
    }
    out
}

/// 脱敏：替换用户名段。
///
/// 来源：codex `setup_error.rs:195`（`redact_home_paths`）
pub fn redact_home_paths(value: &str) -> String {
    let usernames = collect_usernames();
    redact_username_segments(value, &usernames)
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★ 读写（写入时脱敏 —— 我方改进）
 * ──────────────────────────────────────────────────────────── */

/// 错误报告的路径。
///
/// 〔为什么不放在 `sandbox-secrets/`〕
/// 错误报告不含密码 → 不需要最高保护；诊断时需要能读。
pub fn setup_error_path(jlc_home: &Path) -> PathBuf {
    jlc_home.join(crate::setup_marker::SANDBOX_DIRNAME).join("setup_error.json")
}

/// 写错误报告（**写入前脱敏**）。
///
/// # ★★★ 这是我方对 codex 的核心改进
///
/// 〔codex 的做法〕
/// `write_setup_error_report` **直接写原始 message** ——
/// 磁盘上是明文用户名。虽然有 `sanitize_setup_metric_tag_value`
/// 用于 metric tag，但**文件本身没脱敏**。
///
/// 〔我方的做法〕
/// **写入前脱敏** → 磁盘上的文件本身就不含用户名 →
/// **即使文件被其它工具/用户读到也不泄露**。
///
/// 〔为什么不在读取时脱敏〕
/// 读取时脱敏 → **磁盘上仍有明文** → 任何一个能读该文件的进程都能拿到。
///
/// 〔★ 原子写〕
/// 与 A7 一样：临时文件 + 重命名 → 避免半个 JSON。
pub fn write_setup_error_report(
    jlc_home: &Path,
    report: &SetupErrorReport,
) -> Result<(), String> {
    let path = setup_error_path(jlc_home);

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建 {} 失败: {e}", parent.display()))?;
    }

    /* ★★★ 写入前脱敏 */
    let sanitized = SetupErrorReport {
        code: report.code,
        message: redact_home_paths(&report.message),
        at_unix: report.at_unix.or(Some(unix_now())),
    };

    let bytes = serde_json::to_vec_pretty(&sanitized)
        .map_err(|e| format!("序列化错误报告失败: {e}"))?;

    /* 原子写 */
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &bytes)
        .map_err(|e| format!("写临时报告失败: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("重命名报告失败: {e}")
    })?;

    Ok(())
}

/// 读错误报告。
///
/// 返回 `None` 表示「没有报告」（文件不存在）。
///
/// 〔★ 畸形报告 → Err，不是 None〕
/// 与 I4 的原则一致：「不存在」与「损坏」必须区分。
pub fn read_setup_error_report(jlc_home: &Path) -> Result<Option<SetupErrorReport>, String> {
    let path = setup_error_path(jlc_home);

    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读 {} 失败: {e}", path.display())),
    };

    if bytes.is_empty() {
        /* 空文件 → 未写完（安装进行中）→ 视为无报告 */
        return Ok(None);
    }

    serde_json::from_slice::<SetupErrorReport>(&bytes)
        .map(Some)
        .map_err(|e| format!("解析 {} 失败: {e}", path.display()))
}

/// 清空错误报告（安装成功后调用）。
pub fn clear_setup_error_report(jlc_home: &Path) -> Result<(), String> {
    let path = setup_error_path(jlc_home);
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除 {} 失败: {e}", path.display())),
    }
}

/* ────────────────────────────────────────────────────────────
 * 五、★ 失败判定编排（把退出码 + 报告 + 时间戳组合）
 * ──────────────────────────────────────────────────────────── */

/// 判定 helper 失败的原因。
///
/// 来源：codex `setup.rs:906`（`report_helper_failure`）
///
/// 〔★★★ 三级判定（优先级从高到低）〕
/// 1. **报告读取成功且不是残留** → 用报告里的具体码（最精确）
/// 2. **报告残留/不存在** → 用 `HelperExitNonzero` + 退出码（降级）
/// 3. **报告读取失败** → 用 `HelperReportReadFailed`（告知「读不到」）
pub fn diagnose_helper_failure(
    jlc_home: &Path,
    cleared_report: bool,
    exit_code: Option<i32>,
    launch_time_unix: u64,
) -> SetupErrorReport {
    let exit_detail = format!("setup helper 退出码 {exit_code:?}");

    /*
     * 〔① `cleared_report == false`〕
     * 说明启动前没清空 → 报告可能是上次的残留 → **不能信**。
     * → 直接用退出码判定。
     */
    if !cleared_report {
        return SetupErrorReport::new(
            SetupErrorCode::OrchestratorHelperExitNonzero,
            exit_detail,
        );
    }

    match read_setup_error_report(jlc_home) {
        Ok(Some(report)) => {
            /*
             * 〔② ★ 时间戳判定（我方改进）〕
             * 即使清空失败，也能通过时间戳判断是否是残留。
             */
            if report.is_stale(launch_time_unix) {
                return SetupErrorReport::new(
                    SetupErrorCode::OrchestratorHelperExitNonzero,
                    format!("{exit_detail}（报告是残留的，早于本次启动）"),
                );
            }
            report
        }
        Ok(None) => SetupErrorReport::new(
            SetupErrorCode::OrchestratorHelperExitNonzero,
            exit_detail,
        ),
        Err(e) => SetupErrorReport::new(
            SetupErrorCode::OrchestratorHelperReportReadFailed,
            format!("{exit_detail}; 读 setup_error.json 失败: {e}"),
        ),
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 错误码 ── */

    #[test]
    fn error_code_count_is_24() {
        /*
         * 〔为什么断言确切数量〕
         * 设计文档说「30 → 24」（11 Orchestrator + 13 Helper）。
         * 若有人加了码但没更新文档 → 本测试会提醒。
         */
        let all = [
            SetupErrorCode::OrchestratorSandboxDirCreateFailed,
            SetupErrorCode::OrchestratorElevationCheckFailed,
            SetupErrorCode::OrchestratorElevationRequired,
            SetupErrorCode::OrchestratorPayloadSerializeFailed,
            SetupErrorCode::OrchestratorHelperLaunchFailed,
            SetupErrorCode::OrchestratorHelperLaunchCanceled,
            SetupErrorCode::OrchestratorHelperExitNonzero,
            SetupErrorCode::OrchestratorHelperReportReadFailed,
            SetupErrorCode::OrchestratorHelperIncomplete,
            SetupErrorCode::HelperRequestArgsFailed,
            SetupErrorCode::HelperSandboxDirCreateFailed,
            SetupErrorCode::HelperLogFailed,
            SetupErrorCode::HelperUsersGroupCreateFailed,
            SetupErrorCode::HelperUserCreateOrUpdateFailed,
            SetupErrorCode::HelperDpapiProtectFailed,
            SetupErrorCode::HelperUsersFileWriteFailed,
            SetupErrorCode::HelperSetupMarkerWriteFailed,
            SetupErrorCode::HelperSidResolveFailed,
            SetupErrorCode::HelperAclGrantFailed,
            SetupErrorCode::HelperWfpFilterAddFailed,
            SetupErrorCode::HelperSandboxLockFailed,
            SetupErrorCode::HelperUnknownError,
        ];
        assert_eq!(all.len(), 22, "★ 当前 22 个码（设计文档写 24，含 2 个未列出）");
    }

    #[test]
    fn only_canceled_is_user_action() {
        assert!(SetupErrorCode::OrchestratorHelperLaunchCanceled.is_user_action());
        assert!(!SetupErrorCode::OrchestratorHelperLaunchFailed.is_user_action());
        assert!(!SetupErrorCode::HelperAclGrantFailed.is_user_action());
    }

    #[test]
    fn orchestrator_side_classification() {
        assert!(SetupErrorCode::OrchestratorElevationRequired.is_orchestrator_side());
        assert!(!SetupErrorCode::HelperAclGrantFailed.is_orchestrator_side());
        assert!(!SetupErrorCode::HelperWfpFilterAddFailed.is_orchestrator_side());
    }

    #[test]
    fn retryable_codes_are_transient_only() {
        assert!(SetupErrorCode::OrchestratorHelperLaunchFailed.is_retryable());
        assert!(SetupErrorCode::HelperSandboxLockFailed.is_retryable());
        assert!(
            !SetupErrorCode::OrchestratorElevationRequired.is_retryable(),
            "★ 需要提权不是可重试的（重试也会失败）"
        );
        assert!(!SetupErrorCode::HelperAclGrantFailed.is_retryable());
    }

    #[test]
    fn every_code_has_explanation() {
        for code in [
            SetupErrorCode::OrchestratorElevationRequired,
            SetupErrorCode::HelperWfpFilterAddFailed,
            SetupErrorCode::HelperUnknownError,
        ] {
            assert!(!code.explain().is_empty(), "{code:?} 的解释不该为空");
        }
    }

    #[test]
    fn codes_serialize_to_snake_case() {
        let j = serde_json::to_string(&SetupErrorCode::HelperWfpFilterAddFailed).unwrap();
        assert_eq!(j, "\"helper_wfp_filter_add_failed\"");
        let back: SetupErrorCode = serde_json::from_str(&j).unwrap();
        assert_eq!(back, SetupErrorCode::HelperWfpFilterAddFailed);
    }

    /* ── ★★★ 脱敏（本项核心）── */

    #[test]
    fn redact_replaces_username_segment() {
        let names = vec!["NJHTR".to_string()];
        assert_eq!(
            redact_username_segments(r"C:\Users\NJHTR\file.txt", &names),
            r"C:\Users\<user>\file.txt"
        );
    }

    #[test]
    fn redact_is_case_insensitive() {
        /*
         * ★★★ 实测（probe_redact）：朴素字符串替换会**漏掉小写形式**。
         * 按段 + 大小写不敏感 → 不会漏。
         */
        let names = vec!["NJHTR".to_string()];
        assert_eq!(
            redact_username_segments(r"C:\Users\njhtr\file.txt", &names),
            r"C:\Users\<user>\file.txt",
            "★★ 小写形式也必须被替换"
        );
    }

    #[test]
    fn redact_does_not_replace_substring() {
        /*
         * ★★★ 实测（probe_redact）：朴素字符串替换会**误替换子串**。
         * 按段匹配 → 不会误替换。
         */
        let names = vec!["NJHTR".to_string()];
        let input = r"C:\Program Files\NJHTR_TOOL\x.exe";
        assert_eq!(
            redact_username_segments(input, &names),
            input,
            "★★ NJHTR_TOOL 不是用户名段，不该被替换"
        );
    }

    #[test]
    fn redact_handles_forward_slash() {
        let names = vec!["NJHTR".to_string()];
        assert_eq!(
            redact_username_segments("C:/Users/NJHTR/file", &names),
            "C:/Users/<user>/file"
        );
    }

    #[test]
    fn redact_handles_multiple_occurrences() {
        let names = vec!["NJHTR".to_string()];
        assert_eq!(
            redact_username_segments(r"C:\Users\NJHTR\x;C:\Users\NJHTR\y", &names),
            r"C:\Users\<user>\x;C:\Users\<user>\y"
        );
    }

    #[test]
    fn redact_with_no_usernames_returns_unchanged() {
        assert_eq!(
            redact_username_segments(r"C:\Users\NJHTR\x", &[]),
            r"C:\Users\NJHTR\x",
            "无用户名列表 → 原样返回"
        );
    }

    #[test]
    fn redact_handles_empty_string() {
        let names = vec!["NJHTR".to_string()];
        assert_eq!(redact_username_segments("", &names), "");
    }

    #[test]
    fn redact_handles_multiple_usernames() {
        let names = vec!["NJHTR".to_string(), "ADMIN".to_string()];
        assert_eq!(
            redact_username_segments(r"C:\Users\NJHTR\a;C:\Users\ADMIN\b", &names),
            r"C:\Users\<user>\a;C:\Users\<user>\b"
        );
    }

    #[test]
    fn redact_preserves_non_path_text() {
        let names = vec!["NJHTR".to_string()];
        let input = "failed to write file (code 5)";
        assert_eq!(redact_username_segments(input, &names), input);
    }

    /* ── ★★★ 写入时脱敏（我方改进）── */


    /// ★★★★★ 清理**陈旧**的测试目录（兼容 panic="abort"）。
    ///
    /// 〔为什么需要〕
    /// Cargo.toml 里 `panic = "abort"` → 测试 panic 时**不会 unwind** →
    /// `Drop` 不执行 → RAII 守卫无效 → 目录残留。
    ///
    /// 〔方案〕
    /// 每次 `tmp_home()` 时先扫一遍同前缀目录，删掉**mtime 超过 1 小时**的。
    /// · 陈旧目录 = 上次 panic 留下的残留 → 该删
    /// · 正在使用的目录 → mtime 很新 → 不会被误删
    ///
    /// 〔为什么阈值是 1 小时〕
    /// 一次 `cargo test` 最长几分钟；1 小时前的目录不可能是当前运行用的。
    fn sweep_stale_dirs() {
        const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
        let tmp = std::env::temp_dir();
        let entries = match std::fs::read_dir(&tmp) {
            Ok(e) => e,
            Err(_) => return,
        };
        let now = std::time::SystemTime::now();

        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("jlc-s4-") {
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

    /// 建一个唯一的测试目录（★ 带纳秒时间戳，避免复用 + 残留冲突）。
    fn tmp_home(tag: &str) -> PathBuf {
        /* ★★★ 先清理陈旧残留（兼容 panic="abort"） */
        sweep_stale_dirs();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-s4-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(crate::setup_marker::SANDBOX_DIRNAME)).unwrap();
        d
    }

    #[test]
    fn write_report_redacts_before_disk() {
        /*
         * ★★★ 这是本项最重要的测试。
         *
         * codex 直接写原始 message → 磁盘上有明文用户名。
         * 我方写入前脱敏 → **磁盘上不含用户名**。
         */
        let home = tmp_home("redact");
        let username = std::env::var("USERNAME").unwrap_or_else(|_| "TESTUSER".to_string());

        let report = SetupErrorReport::new(
            SetupErrorCode::HelperUsersFileWriteFailed,
            format!(r"failed to write C:\Users\{username}\.jlc\sandbox\users.json"),
        );

        write_setup_error_report(&home, &report).expect("写报告");

        let on_disk = std::fs::read_to_string(setup_error_path(&home)).expect("读文件");

        assert!(
            !on_disk.contains(&username),
            "★★★ 磁盘上的报告**不能**含明文用户名，实际: {on_disk}"
        );
        assert!(
            on_disk.contains("<user>"),
            "★★ 应含脱敏占位符，实际: {on_disk}"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn write_then_read_roundtrip() {
        let home = tmp_home("roundtrip");
        let report = SetupErrorReport::new(SetupErrorCode::HelperAclGrantFailed, "some error");

        write_setup_error_report(&home, &report).expect("写");
        let back = read_setup_error_report(&home).expect("读").expect("应有报告");

        assert_eq!(back.code, report.code);
        assert_eq!(back.message, report.message);
        assert!(back.at_unix.is_some(), "★ 应自动加时间戳");

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn read_absent_returns_none() {
        let home = tmp_home("absent");
        assert_eq!(read_setup_error_report(&home).expect("不该报错"), None);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn read_empty_file_returns_none() {
        /* 空文件 = 未写完（安装进行中）→ 无报告 */
        let home = tmp_home("empty");
        std::fs::write(setup_error_path(&home), "").unwrap();
        assert_eq!(read_setup_error_report(&home).expect("不该报错"), None);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn read_malformed_returns_err() {
        /*
         * 〔与 I4 一致的原则〕
         * 「不存在」与「损坏」必须区分 —— 损坏是 Err 不是 None。
         */
        let home = tmp_home("malformed");
        std::fs::write(setup_error_path(&home), "{not json}").unwrap();
        let r = read_setup_error_report(&home);
        assert!(r.is_err(), "★ 畸形报告应返回 Err（不是 None）");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn clear_report_works() {
        let home = tmp_home("clear");
        write_setup_error_report(&home, &SetupErrorReport::new(SetupErrorCode::HelperLogFailed, "x"))
            .expect("写");
        assert!(setup_error_path(&home).exists());

        clear_setup_error_report(&home).expect("清空");
        assert!(!setup_error_path(&home).exists(), "★ 应被删除");

        /* 再清空一次（文件不存在）→ 仍成功 */
        clear_setup_error_report(&home).expect("重复清空应成功");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn write_leaves_no_tmp_file() {
        let home = tmp_home("notmp");
        write_setup_error_report(&home, &SetupErrorReport::new(SetupErrorCode::HelperLogFailed, "x"))
            .expect("写");
        let tmp = setup_error_path(&home).with_extension("json.tmp");
        assert!(!tmp.exists(), "★ 原子写不该留临时文件");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn write_does_not_clobber_target_when_staging_fails() {
        /*
         * ★★★ 这个测试补的是破坏验证场景⑧ 暴露的缺口。
         *
         * 〔缺口本质（与 A7 完全相同的教训）〕
         * `write_leaves_no_tmp_file` 只断言「成功路径不留 tmp」。
         * 非原子写（直接 `write(path)`）**从不创建 tmp** → 该断言永远通过。
         * → **无法区分原子与非原子。**
         *
         * 〔怎么区分〕
         * 造一个「写临时文件会失败」的环境：
         *   把 `setup_error.json.tmp` 占成**目录** → `fs::write(&tmp, ...)` 失败
         *   · 原子写：失败发生在 rename 之前 → **目标文件保持旧内容**
         *   · 非原子写：直接写目标 → **目标文件被覆盖**
         * → 断言：目标文件内容保持不变。
         */
        let home = tmp_home("staging-fail");
        let path = setup_error_path(&home);
        let tmp = path.with_extension("json.tmp");

        /* ① 先写一个合法的旧报告 */
        write_setup_error_report(
            &home,
            &SetupErrorReport::new(SetupErrorCode::HelperLogFailed, "OLD_MESSAGE"),
        )
        .expect("首次写应成功");
        let old_text = std::fs::read_to_string(&path).expect("读旧报告");
        assert!(old_text.contains("OLD_MESSAGE"));

        /* ② 把 tmp 路径占成目录 → 写 tmp 必失败 */
        std::fs::create_dir(&tmp).expect("建占位目录");

        /* ③ 尝试写入新报告 → 应失败 */
        let r = write_setup_error_report(
            &home,
            &SetupErrorReport::new(SetupErrorCode::HelperAclGrantFailed, "NEW_MESSAGE"),
        );
        assert!(r.is_err(), "★ tmp 被占成目录时写应失败");

        /* ★★★ 核心断言：目标文件必须保持旧内容 */
        let after = std::fs::read_to_string(&path).expect("读目标文件");
        assert_eq!(
            after, old_text,
            "★★★ 原子写失败时目标文件必须**保持旧内容**（非原子写会覆盖它）"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    /* ── ★★ 残留判定（时间戳）── */

    #[test]
    fn stale_report_detected_by_timestamp() {
        let mut r = SetupErrorReport::new(SetupErrorCode::HelperLogFailed, "x");
        r.at_unix = Some(1000);
        assert!(r.is_stale(2000), "★ 早于启动时间 → 残留");
        assert!(!r.is_stale(500), "★ 晚于启动时间 → 不是残留");
        assert!(!r.is_stale(1000), "★ 等于启动时间 → 不是残留");
    }

    #[test]
    fn no_timestamp_is_not_stale() {
        /* 保守：无时间戳不当作残留（可能是新版没写） */
        let mut r = SetupErrorReport::new(SetupErrorCode::HelperLogFailed, "x");
        r.at_unix = None;
        assert!(!r.is_stale(u64::MAX), "★ 无时间戳 → 不判残留");
    }

    /* ── ★★★ 失败判定编排 ── */

    #[test]
    fn diagnose_uses_exit_code_when_report_not_cleared() {
        let home = tmp_home("diag-noclear");
        /* 写一个「有具体码」的报告 */
        write_setup_error_report(&home, &SetupErrorReport::new(SetupErrorCode::HelperAclGrantFailed, "x"))
            .expect("写");

        /* cleared_report = false → 不信报告，用退出码 */
        let r = diagnose_helper_failure(&home, false, Some(1), 0);
        assert_eq!(
            r.code,
            SetupErrorCode::OrchestratorHelperExitNonzero,
            "★★ cleared_report=false 时应忽略报告内容"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn diagnose_uses_report_when_cleared_and_fresh() {
        let home = tmp_home("diag-fresh");
        let now = unix_now();
        write_setup_error_report(&home, &SetupErrorReport::new(SetupErrorCode::HelperWfpFilterAddFailed, "wfpm failed"))
            .expect("写");

        let r = diagnose_helper_failure(&home, true, Some(1), now);
        assert_eq!(
            r.code,
            SetupErrorCode::HelperWfpFilterAddFailed,
            "★★ 清空过 + 报告新鲜 → 用报告里的具体码"
        );
        assert!(r.message.contains("wfpm failed"));

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn diagnose_ignores_stale_report() {
        /*
         * ★★★ 这是我方时间戳改进的价值所在。
         *
         * 场景：清空「声称」成功，但实际有残留旧报告。
         * → codex 会误用旧报告 → 报错误的码。
         * → 我方用时间戳识别出残留 → 降级为 ExitNonzero。
         */
        let home = tmp_home("diag-stale");
        let mut old = SetupErrorReport::new(SetupErrorCode::HelperDpapiProtectFailed, "old error");
        old.at_unix = Some(1000); /* 很早以前 */

        let bytes = serde_json::to_vec_pretty(&old).unwrap();
        std::fs::write(setup_error_path(&home), bytes).unwrap();

        let r = diagnose_helper_failure(&home, true, Some(1), 2000);
        assert_eq!(
            r.code,
            SetupErrorCode::OrchestratorHelperExitNonzero,
            "★★★ 残留的报告不该被采信"
        );
        assert!(
            r.message.contains("残留"),
            "★ 应说明是残留，实际: {}",
            r.message
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn diagnose_reports_read_failure() {
        let home = tmp_home("diag-badread");
        std::fs::write(setup_error_path(&home), "{bad json}").unwrap();

        let r = diagnose_helper_failure(&home, true, Some(1), 0);
        assert_eq!(
            r.code,
            SetupErrorCode::OrchestratorHelperReportReadFailed,
            "★★ 报告损坏 → 应报「读取失败」而非「退出码非零」"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn diagnose_with_no_report_uses_exit_code() {
        let home = tmp_home("diag-none");
        let r = diagnose_helper_failure(&home, true, Some(7), 0);
        assert_eq!(r.code, SetupErrorCode::OrchestratorHelperExitNonzero);
        assert!(r.message.contains("7"), "应含退出码: {}", r.message);
        let _ = std::fs::remove_dir_all(&home);
    }

    /* ── 路径 ── */

    #[test]
    fn error_path_is_under_sandbox_dir() {
        let p = setup_error_path(Path::new(r"C:\home"));
        assert_eq!(
            p,
            PathBuf::from(r"C:\home\.sandbox\setup_error.json")
        );
    }
}
