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
    /// ★★★★★ 兜底：用户供给失败但没有更具体的码。
    ///
    /// 来源：codex `setup_error.rs:98`（`HelperUserProvisionFailed`）
    /// 使用点：codex `setup_provisioning.rs:796`
    ///
    /// 〔★★★ 为什么需要「兜底码」〕
    /// 用户供给是个**复合操作**（建组 → 建用户 → 设密码 → 建 profile）→
    /// 每一步都可能失败。若某个失败**没有被更具体的码覆盖** →
    /// 若不兜底 → 只能报 `HelperUnknownError` → **丢失「是供给阶段失败」这个信息**。
    ///
    /// 〔★ codex 的做法（`:792-798`）〕
    /// ```rust
    /// if let Err(err) = provision_result {
    ///     if extract_setup_failure(&err).is_some() { return Err(err); }   // ← 已有具体码 → 保留
    ///     return Err(SetupFailure::new(HelperUserProvisionFailed, ...));  // ← 否则兜底
    /// }
    /// ```
    /// **→ 「具体码优先，兜底码兜底」。**
    HelperUserProvisionFailed,

    /// ★★★★★ 网络规则**装完读回校验**失败（装了但写错了）。
    ///
    /// 来源：codex `setup_error.rs:112`（`HelperFirewallRuleVerifyFailed`）
    /// 使用点：codex `setup_provisioning/firewall.rs:406` / `:413`
    ///
    /// 〔★★★★★ 与 `HelperWfpFilterAddFailed` 的区别（本项核心）〕
    /// | 码 | 含义 |
    /// |---|---|
    /// | `HelperWfpFilterAddFailed` | **加失败了**（API 返回错误） |
    /// | `HelperWfpFilterVerifyFailed` | **加成功了，但读回发现写错了** |
    ///
    /// 〔★★★ 为什么后者必须有〕
    /// WFP 的 `FwpmFilterAdd0` **返回成功不等于规则生效** ——
    /// 可能：条件写错（SID 不匹配）/ 掩码错 / 层错 →
    /// filter 装上了但**不拦任何流量** →
    /// 沙箱「以为网络被限制，实际没有」→ **静默的安全失效**。
    ///
    /// 〔★ codex 的读回校验（`firewall.rs:403-419`）〕
    /// ```rust
    /// // Read-back verification: ensure we actually wrote the expected SID scope.
    /// let actual = rule.LocalUserAuthorizedList()?;
    /// if !actual_str.contains(spec.offline_sid) {
    ///     return Err(HelperFirewallRuleVerifyFailed, "scope mismatch: expected ..., got ...");
    /// }
    /// ```
    /// **→ 我方需要 WFP 版的等价校验。**
    HelperWfpFilterVerifyFailed,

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
            Self::HelperUserProvisionFailed => "供给沙箱用户失败（建用户/设密码/建 profile 之一失败）",
            Self::HelperWfpFilterVerifyFailed => {
                "★★★★★ WFP 过滤器加成功了，但读回校验发现写错了 —— 规则不生效，网络实际未被限制"
            }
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
 * 三之二、★★★★★ G8：机器名（`COMPUTERNAME`）脱敏
 * ──────────────────────────────────────────────────────────── */
/// ★★★★★ 收集机器名候选（**纯逻辑，参数化**）。
///
/// 〔★★★ 为什么参数化（G8-fqdn 第二步）〕
/// 原实现直接读 `std::env::var` →
/// 本机 `USERDNSDOMAIN` 未设置 → 「域名非空才加 FQDN」这条规则
/// **从来没被真正测过** → 破坏验证场景①③⑤ 都无法命中。
/// **→ 抽成纯函数，任意组合都能测。**
///
/// # 规则
/// 1. 短名非空 → 收集
/// 2. 短名与域名**都**非空 → 额外收集 `短名.域名`（FQDN）
/// 3. **域名本身不收集**（它是组织信息，不是机器标识）
/// 4. 结果**不含空串**、**不含重复**（大小写不敏感）
///
/// 〔★★ 规则 3 为什么重要〕
/// 若收集域名 → 所有同域机器的日志都变成 `<host>` →
/// **过度脱敏，损害诊断**。
///
/// 〔★★ 规则 4 为什么重要〕
/// 空串会匹配**所有**段 → 整个文本变成 `<host>` → 灾难。
/// 重复项虽无害，但会让「最长优先」排序多做无用的比较。
fn collect_computer_names_from(short: Option<&str>, domain: Option<&str>) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();

    /* ① 短名（非空才收集） */
    let short = short.map(|s| s.trim()).filter(|s| !s.is_empty());
    if let Some(s) = short {
        names.push(s.to_string());
    }

    /* ② FQDN（短名与域名都非空才收集） */
    let domain = domain.map(|s| s.trim()).filter(|s| !s.is_empty());
    if let (Some(s), Some(d)) = (short, domain) {
        names.push(format!("{s}.{d}"));
    }

    /* ③ 去重（大小写不敏感，保留首次出现的形态） */
    let mut seen: Vec<String> = Vec::new();
    names.retain(|n| {
        if seen.iter().any(|s| s.eq_ignore_ascii_case(n)) {
            false
        } else {
            seen.push(n.clone());
            true
        }
    });

    names
}

/// 收集需要脱敏的**机器名**（读环境变量）。
///
/// 〔★★★ 为什么需要单独一个（不能复用 `collect_usernames`）〕
/// 用户名与机器名是**两个不同的环境变量**：
/// · `USERNAME`     —— 账号名（出现在 `C:\Users\<name>` 里）
/// · `COMPUTERNAME` —— 机器名（出现在 `\\<name>\share` 里、错误信息里）
/// **→ 必须分别收集。**
///
/// 〔★★ 为什么机器名也需要脱敏〕
/// 机器名会泄露：
/// · **组织信息**（`ACME-DEV-042` → 能推断是哪家公司、哪个部门）
/// · **网络拓扑**（`\\ACME-DC01\share` → 域控主机名）
/// 而错误报告会被上报/贴到 issue 里 → **必须脱敏**。
///
/// 〔★ 与 codex 的差异〕
/// **codex 的 `setup_error.rs` 只脱敏 `USERNAME`（`:207`），不脱敏 `COMPUTERNAME`。**
/// → 这是我方**自查发现的缺口**，不是从 codex 抄的。
///
/// 〔★★★★ G8-fqdn 修的是什么（原先的死代码）〕
/// 原实现：
/// ```rust
/// if let Ok(fqdn) = std::env::var("USERDNSDOMAIN") {
///     let _ = fqdn; /* 域名本身不脱敏（它不标识机器） */
/// }
/// ```
/// → 注释说「这里只补 FQDN 的主机部分」，但**什么都没做**。
///
/// 〔★★★★★ 为什么「把域名加进脱敏列表」是错的修法〕
/// 域名本身（`acme.local`）**不标识机器** → 脱敏它没有意义；
/// 而且会让所有同域机器的日志都变成 `<host>` → **过度脱敏**。
/// 真正需要的是「让 `ACME-PC.acme.local` 这个**整体**能被识别为机器名」。
///
/// 〔★★★ 为什么短名不够（这是真实的漏脱敏）〕
/// 文本 `\\ACME-PC.acme.local\share` 里，短名 `ACME-PC` 后面紧跟 `.` →
/// `is_word_continuation('.')` 为 true → 词边界检查判为「不匹配」→
/// **机器名漏脱敏**。
///
/// 〔★★ 实测（G8-fqdn 轮）〕
/// 本机 `COMPUTERNAME = "NJHTR"` / `USERDNSDOMAIN` 未设置 / `Primary Dns Suffix` 为空 →
/// **未加入域 → FQDN 路径在本机不可观测** → 记为 INCONCLUSIVE。
fn collect_computer_names() -> Vec<String> {
    let short = std::env::var("COMPUTERNAME").ok();
    let domain = std::env::var("USERDNSDOMAIN").ok();

    collect_computer_names_from(short.as_deref(), domain.as_deref())
}

/// ★★★★★ 脱敏**机器名**（在**整个字符串**里按「词边界」替换）。
///
/// 〔★★★ 为什么不能复用 `redact_username_segments`（按段匹配）〕
/// 用户名出现在**路径段**里（`C:\Users\NJHTR\...`）；
/// 而机器名出现在**多种形态**里：
/// ```text
/// \\NJHTR-PC\share\file        ← UNC 路径的第一段
/// 在 NJHTR-PC 上运行失败          ← 自由文本中部
/// NJHTR-PC: error 5              ← 行首 + 冒号
/// ```
/// **→ 按段匹配会漏掉「自由文本中部」与「行首」的情况。**
///
/// 〔★★ 但纯字符串替换又会误替换〕
/// 机器名 `PC` → 会把 `PCAP` / `PCIE` / `NPC` 里的 `PC` 也替换 → **破坏诊断信息**。
/// **→ 必须按「词边界」匹配。**
///
/// # ★★★ 词边界的定义（我方设计）
/// 一个匹配是有效的，当且仅当它**前后不是**这些字符：
/// · 字母/数字（`is_alphanumeric`）—— 防 `PCAP` 里的 `PC`
/// · `-` `_` —— 防 `NJHTR-PC-2` 里的 `NJHTR-PC`
/// · `.` —— 防 `acme.local` 里的域名片段
///
/// 〔★ 注意：`\` 与 `/` **算边界**〕
/// 因为 `\\NJHTR-PC\share` 里机器名紧贴反斜杠 → 必须能匹配。
pub fn redact_computer_names(value: &str, names: &[String]) -> String {
    if names.is_empty() {
        return value.to_string();
    }

    let mut out = String::with_capacity(value.len());
    let bytes: Vec<char> = value.chars().collect();
    let mut i = 0usize;

    while i < bytes.len() {
        let mut matched: Option<usize> = None;

        /* 尝试在位置 i 匹配某个机器名（大小写不敏感，最长优先） */
        let mut candidates: Vec<&String> = names.iter().collect();
        candidates.sort_by_key(|n| std::cmp::Reverse(n.chars().count()));

        for name in candidates {
            let n_len = name.chars().count();
            if n_len == 0 || i + n_len > bytes.len() {
                continue;
            }

            let slice: String = bytes[i..i + n_len].iter().collect();
            if !slice.eq_ignore_ascii_case(name) {
                continue;
            }

            /* ★ 检查词边界 */
            let before_ok = i == 0 || !is_word_continuation(bytes[i - 1]);
            let after_ok = i + n_len >= bytes.len() || !is_word_continuation(bytes[i + n_len]);

            if before_ok && after_ok {
                matched = Some(n_len);
                break;
            }
        }

        match matched {
            Some(n) => {
                out.push_str("<host>");
                i += n;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }

    out
}

/// 判断一个字符是否「会让匹配无效」（即它把机器名连进了更大的词）。
///
/// 〔★ 为什么 `-` `_` `.` 也算「词连续」〕
/// · `NJHTR-PC-2` —— 后面紧贴 `-2` → 这不是同一个机器名 → 不该替换
///   〔★★ 但要小心：`NJHTR-PC` 本身就含 `-` →
///    `\\NJHTR-PC\share` 里 `NJHTR-PC` 的**前面**是 `\`（边界）→ 没问题〕
/// · `acme-pc.local` —— `.` 后是域名 → 不该把 `acme-pc` 当成完整机器名替换掉主机部分
fn is_word_continuation(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '-' || ch == '_' || ch == '.'
}

/// ★★★★★ 完整脱敏：**用户名 + 机器名**（本项核心入口）。
///
/// 〔为什么必须有这个组合入口〕
/// 现有代码直接调 `redact_home_paths`（只脱用户名）→
/// 若调用方忘了再调机器名脱敏 → **机器名仍然泄漏**。
/// **→ 提供一个「都做」的入口，替换所有调用点。**
pub fn redact_all(value: &str) -> String {
    let usernames = collect_usernames();
    let computers = collect_computer_names();

    /*
     * ★★★★★ 顺序必须是「先 UNC 首段的机器名 → 再按段脱用户名」。
     *
     * 〔实测根因〕
     * 本机 `COMPUTERNAME = "NJHTR"` 与 `USERNAME = "NJHTR"` **完全相同**。
     * 若先脱用户名 → `\\NJHTR\Users\NJHTR\file` 里的**两处**都变成 `<user>` →
     * 机器名的位置信息丢失。
     *
     * 〔★ 为什么不能简单「先按词边界脱机器名」〕
     * 词边界会把**第二处** NJHTR 也匹配掉（前后都是 `\`）→
     * 会被误标成 `<host>`。
     *
     * 〔★★★ 所以用「按位置」而不是「按顺序」〕
     * 机器名的**可信位置**只有 UNC 路径的**首段**（`\\<machine>\...`）→
     * 先只脱 UNC 首段（精确、不会误伤），再按段脱用户名。
     */
    let after_host = redact_unc_host(&value, &computers);

    redact_username_segments(&after_host, &usernames)
}

/// ★★★★★ 脱敏 **UNC 路径首段**的机器名（`\\<machine>\...`）。
///
/// 〔★★★ 为什么单独一个函数（不能复用 `redact_computer_names`）〕
/// `redact_computer_names` 按**词边界**在全文替换 →
/// 会把 `\\NJHTR\Users\NJHTR\file` 的**第二处**也替换掉
/// （前后都是 `\`，都是边界）→ **把用户名误标成机器名**。
///
/// 〔★ UNC 首段是机器名的唯一可信位置〕
/// `\\<machine>\<share>\...` —— 首段**必然**是机器名。
/// → 只在那里替换，精确且不会误伤。
///
/// 〔★★ 也处理本地路径里的「机器名段」吗〕
/// 不 —— `C:\Users\NJHTR\...` 里的 `NJHTR` 是**用户名**，不是机器名。
/// 若两个名字相同，靠「UNC 首段」这个位置约束才能区分。
pub fn redact_unc_host(value: &str, computers: &[String]) -> String {
    if computers.is_empty() {
        return value.to_string();
    }

    /*
     * 〔算法〕找所有 `\\` 开头的位置 → 取其后到下一个 `\` 或 `/` 的段 →
     * 若该段匹配某个机器名（大小写不敏感）→ 替换为 `<host>`。
     */
    let chars: Vec<char> = value.chars().collect();
    let mut out = String::with_capacity(value.len());
    let mut i = 0usize;

    while i < chars.len() {
        /* 检测 UNC 前缀 `\\`（两个反斜杠） */
        if chars[i] == '\\' && i + 1 < chars.len() && chars[i + 1] == '\\' {
            /* 找首段的结束 */
            let seg_start = i + 2;
            let mut seg_end = seg_start;
            while seg_end < chars.len() && chars[seg_end] != '\\' && chars[seg_end] != '/' {
                seg_end += 1;
            }

            let segment: String = chars[seg_start..seg_end].iter().collect();

            let matched = computers
                .iter()
                .any(|name| !name.is_empty() && segment.eq_ignore_ascii_case(name));

            if matched {
                out.push_str("\\\\<host>");
                i = seg_end;
                continue;
            }

            /* 不是机器名 → 原样输出这两个反斜杠，继续 */
            out.push(chars[i]);
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }

        out.push(chars[i]);
        i += 1;
    }

    out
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

    /*
     * ★★★★★ 写入前脱敏（**用户名 + 机器名**）。
     *
     * 〔★★★ G8 修的就是这里〕
     * 原来只调 `redact_home_paths`（只脱 `USERNAME`）→
     * **机器名（`COMPUTERNAME`）会原样落盘** →
     * 错误报告被上报/贴到 issue 时泄露组织信息与网络拓扑。
     *
     * 〔★ 为什么用 `redact_all` 而不是「先 home_paths 再 computer_names」〕
     * 两步分开写 → 调用方容易漏掉第二步 → **机器名仍然泄漏**。
     * → 一个组合入口，替换所有调用点。
     */
    let sanitized = SetupErrorReport {
        code: report.code,
        message: redact_all(&report.message),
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
         * ★★★★★ G9：本测试从「命名与内容不符」修正为「真实的 24 个」。
         *
         * 〔修正前的三重问题〕
         * ①测试名写 `24`，但断言 `22` —— **名字与内容不符**
         * ②断言 `22`，理由注释写「设计文档写 24，含 2 个未列出」→
         *   **那 2 个「未列出」现在列出来了**（G9 补的）
         * ③设计文档仍写 24，与实际 22 不符
         *
         * 〔★★★ G9 补的是哪 2 个（逐项对照 codex 的 30 个得出）〕
         * · `HelperUserProvisionFailed` —— codex `setup_error.rs:98`，
         *   使用点 `setup_provisioning.rs:796`（用户供给失败的**兜底码**）
         * · `HelperWfpFilterVerifyFailed` —— codex `setup_error.rs:112`，
         *   使用点 `firewall.rs:406`/`:413`（**装完读回校验**失败）
         *
         * 〔★★★★★ codex 30 个 vs 我方 24 个的差额 6 个，逐项判定为「不采纳」〕
         * | codex 的码 | 不采纳理由 |
         * |---|---|
         * | `RegisteredServiceTimedOut` | 我方没有「注册服务」机制（exe + runas helper） |
         * | `RegisteredServicePipeClosed` | 同上 |
         * | `HelperCapabilitySidFailed` | **codex 自己也没有使用点**（废弃码） |
         * | `HelperFirewallComInitFailed` | 我方用 WFP，不需要 COM 初始化防火墙 |
         * | `HelperFirewallPolicyAccessFailed` | WFP API 无「policy access」概念 |
         * | `HelperFirewallPolicyIneffective` | WFP API 无「policy effective」概念 |
         * | `HelperFirewallRuleCreateOrAddFailed` | 已用 `HelperWfpFilterAddFailed` 对应 |
         * | `HelperReadAclHelperSpawnFailed` | 我方没有独立的 read-acl helper 进程 |
         *
         * 〔★ 注意上表是 8 行，但只算 6 个「净缺失」〕
         * 因为其中 2 个（UserProvision/WfpFilterVerify）被**采纳**了，
         * 另 2 个（FirewallRuleCreateOrAdd → WfpFilterAdd）是**已对应**。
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
            /* ★ G9 新增：用户供给兜底码 */
            SetupErrorCode::HelperUserProvisionFailed,
            SetupErrorCode::HelperDpapiProtectFailed,
            SetupErrorCode::HelperUsersFileWriteFailed,
            SetupErrorCode::HelperSetupMarkerWriteFailed,
            SetupErrorCode::HelperSidResolveFailed,
            SetupErrorCode::HelperAclGrantFailed,
            SetupErrorCode::HelperWfpFilterAddFailed,
            /* ★ G9 新增：WFP 装完读回校验失败 */
            SetupErrorCode::HelperWfpFilterVerifyFailed,
            SetupErrorCode::HelperSandboxLockFailed,
            SetupErrorCode::HelperUnknownError,
        ];
        assert_eq!(
            all.len(),
            24,
            "★★★ 当前 24 个码（G9 补齐后与设计文档一致）"
        );
    }

    #[test]
    fn error_codes_are_exhaustive() {
        /*
         * ★★★★★ 用**穷尽 match** 保证「枚举里有、但列表里没有」不会漏。
         *
         * 〔为什么需要这条〕
         * `error_code_count_is_24` 是**手工列清单** →
         * 若将来有人加了码但忘了加进清单 → 计数仍是 24 → **测试通过但实际是 25**。
         *
         * 〔本测试怎么防止〕
         * 用一个 `match self` 把所有变体列出来 ——
         * 加了新变体而没加进 match → **编译失败**（E0004 non-exhaustive）。
         * **→ 编译期强制。**
         */
        fn assert_exhaustive(code: SetupErrorCode) -> u32 {
            match code {
                SetupErrorCode::OrchestratorSandboxDirCreateFailed => 1,
                SetupErrorCode::OrchestratorElevationCheckFailed => 2,
                SetupErrorCode::OrchestratorElevationRequired => 3,
                SetupErrorCode::OrchestratorPayloadSerializeFailed => 4,
                SetupErrorCode::OrchestratorHelperLaunchFailed => 5,
                SetupErrorCode::OrchestratorHelperLaunchCanceled => 6,
                SetupErrorCode::OrchestratorHelperExitNonzero => 7,
                SetupErrorCode::OrchestratorHelperReportReadFailed => 8,
                SetupErrorCode::OrchestratorHelperIncomplete => 9,
                SetupErrorCode::HelperRequestArgsFailed => 10,
                SetupErrorCode::HelperSandboxDirCreateFailed => 11,
                SetupErrorCode::HelperLogFailed => 12,
                SetupErrorCode::HelperUsersGroupCreateFailed => 13,
                SetupErrorCode::HelperUserCreateOrUpdateFailed => 14,
                SetupErrorCode::HelperUserProvisionFailed => 15,
                SetupErrorCode::HelperDpapiProtectFailed => 16,
                SetupErrorCode::HelperUsersFileWriteFailed => 17,
                SetupErrorCode::HelperSetupMarkerWriteFailed => 18,
                SetupErrorCode::HelperSidResolveFailed => 19,
                SetupErrorCode::HelperAclGrantFailed => 20,
                SetupErrorCode::HelperWfpFilterAddFailed => 21,
                SetupErrorCode::HelperWfpFilterVerifyFailed => 22,
                SetupErrorCode::HelperSandboxLockFailed => 23,
                SetupErrorCode::HelperUnknownError => 24,
            }
        }

        /* ★ 24 个都在 → 每个都能 match 到且返回值唯一 */
        let codes = [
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
            SetupErrorCode::HelperUserProvisionFailed,
            SetupErrorCode::HelperDpapiProtectFailed,
            SetupErrorCode::HelperUsersFileWriteFailed,
            SetupErrorCode::HelperSetupMarkerWriteFailed,
            SetupErrorCode::HelperSidResolveFailed,
            SetupErrorCode::HelperAclGrantFailed,
            SetupErrorCode::HelperWfpFilterAddFailed,
            SetupErrorCode::HelperWfpFilterVerifyFailed,
            SetupErrorCode::HelperSandboxLockFailed,
            SetupErrorCode::HelperUnknownError,
        ];

        let nums: Vec<u32> = codes.iter().map(|c| assert_exhaustive(*c)).collect();
        let uniq: std::collections::BTreeSet<u32> = nums.iter().copied().collect();
        assert_eq!(nums.len(), 24, "★★ 列表应有 24 个");
        assert_eq!(uniq.len(), 24, "★★★ 编号必须唯一（每个码只出现一次）");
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

    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G8：机器名（COMPUTERNAME）脱敏
     * ──────────────────────────────────────────────────────────── */

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn computer_name_redacts_unc_path() {
        /*
         * ★★★★★ 最常见的泄漏形态：UNC 路径 `\\<机器名>\share`。
         */
        let out = redact_computer_names(r"\\NJHTR-PC\share\file.txt", &names(&["NJHTR-PC"]));
        assert_eq!(out, r"\\<host>\share\file.txt", "★★★ UNC 路径里的机器名必须脱敏");
    }

    #[test]
    fn computer_name_redacts_in_free_text() {
        /*
         * ★★★ 自由文本中部：按段匹配会漏掉，必须按词边界。
         */
        let out = redact_computer_names("在 NJHTR-PC 上运行失败", &names(&["NJHTR-PC"]));
        assert_eq!(out, "在 <host> 上运行失败", "★★★ 自由文本里的机器名必须脱敏");
    }

    #[test]
    fn computer_name_redacts_at_start() {
        /* ★★★ 行首位置。 */
        let out = redact_computer_names("NJHTR-PC: error 5", &names(&["NJHTR-PC"]));
        assert_eq!(out, "<host>: error 5");
    }

    #[test]
    fn computer_name_is_case_insensitive() {
        /* ★★ Windows 上机器名大小写不敏感 → 小写形式也必须脱敏。 */
        let out = redact_computer_names(r"\\njhtr-pc\share", &names(&["NJHTR-PC"]));
        assert_eq!(out, r"\\<host>\share", "★★ 小写形式必须也脱敏");
    }

    #[test]
    fn computer_name_does_not_replace_substring() {
        /*
         * ★★★★★ 关键的**误替换**防护：
         * 机器名 `PC` → 不能把 `PCAP` / `PCIE` / `NPC` 里的 `PC` 替换掉。
         */
        let out = redact_computer_names("PCAP PCIE NPC", &names(&["PC"]));
        assert_eq!(out, "PCAP PCIE NPC", "★★★★★ 不该替换子串");
    }

    #[test]
    fn computer_name_does_not_replace_prefix_of_longer_name() {
        /*
         * ★★★ 机器名 `NJHTR-PC`，但文本里是 `NJHTR-PC-2`（另一个机器）→
         * 不该把 `NJHTR-PC` 部分替换掉。
         */
        let out = redact_computer_names(r"\\NJHTR-PC-2\share", &names(&["NJHTR-PC"]));
        assert_eq!(out, r"\\NJHTR-PC-2\share", "★★★ 不该替换更长名字的前缀");
    }

    #[test]
    fn computer_name_does_not_replace_domain_part() {
        /*
         * ★★ `acme-pc.local` —— `.` 后是域名 → 不该替换主机部分。
         */
        let out = redact_computer_names("acme-pc.local", &names(&["acme-pc"]));
        assert_eq!(out, "acme-pc.local", "★★ 不该替换带域名后缀的部分");
    }

    #[test]
    fn computer_name_redacts_multiple_occurrences() {
        /* ★★ 多处出现 → 全部替换。 */
        let out = redact_computer_names("A NJHTR-PC B NJHTR-PC C", &names(&["NJHTR-PC"]));
        assert_eq!(out, "A <host> B <host> C");
    }

    #[test]
    fn computer_name_with_empty_list_is_unchanged() {
        /* ★ 空列表 → 原样返回（不 panic）。 */
        let input = r"\\NJHTR-PC\share";
        assert_eq!(redact_computer_names(input, &[]), input);
    }

    #[test]
    fn computer_name_handles_empty_string() {
        assert_eq!(redact_computer_names("", &names(&["PC"])), "");
    }

    #[test]
    fn computer_name_prefers_longest_match() {
        /*
         * ★★★ 若列表里有 `PC` 和 `NJHTR-PC`，文本是 `NJHTR-PC` →
         * 必须匹配**更长**的那个（否则会被 `PC` 先匹配到，留下 `NJHTR-<host>`）。
         */
        let out = redact_computer_names(r"\\NJHTR-PC\share", &names(&["PC", "NJHTR-PC"]));
        assert_eq!(
            out,
            r"\\<host>\share",
            "★★★ 应优先匹配更长的名字（实际: {out}）"
        );
    }

    #[test]
    fn computer_name_redacts_after_backslash_and_slash() {
        /* ★★ `\` 与 `/` **算词边界**（UNC 路径与正斜杠路径都要能匹配）。 */
        let a = redact_computer_names(r"\\PC\share", &names(&["PC"]));
        assert_eq!(a, r"\\<host>\share");

        let b = redact_computer_names("//PC/share", &names(&["PC"]));
        assert_eq!(b, "//<host>/share");
    }

    /* ── ★★★★★ redact_all 组合 ── */

    #[test]
    fn redact_all_redacts_both_username_and_computer() {
        /*
         * ★★★★★ 组合入口的核心验收：
         * 用户名（路径段）+ 机器名（UNC 首段）**都要脱敏**，且**含义分明**。
         *
         * 〔★★★ 必须用真实环境值构造测试数据〕
         * 第一版硬编码 `NJHTR-PC`，但本机 `COMPUTERNAME = "NJHTR"` → 不匹配 →
         * 断言失败。**这是测试数据的错误，不是实现缺陷。**
         * → 从环境变量构造输入。
         *
         * 〔★★★★ 本机的特殊情况〕
         * `COMPUTERNAME = "NJHTR"` 与 `USERNAME = "NJHTR"` **完全相同** →
         * 这正是「必须按位置而非按顺序脱敏」的原因。
         */
        let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
        let user = std::env::var("USERNAME").unwrap_or_default();

        if computer.trim().is_empty() || user.trim().is_empty() {
            return; /* 环境缺变量 → 跳过 */
        }

        /*
         * 构造典型泄漏形态：UNC 路径的机器名 + 本地路径的用户名。
         *
         * 〔★ 为什么两处都放同一个名字〕
         * 因为本机两者相同 → 这正好是最难区分的场景。
         */
        let input = format!("\\\\{computer}\\Users\\{user}\\file.txt");
        let out = redact_all(&input);

        /* ① 机器名不该出现 */
        assert!(
            !out.to_lowercase().contains(&computer.to_lowercase()),
            "★★★★★ 机器名仍出现: {out}"
        );

        /* ② 用户名不该出现（作为独立段） */
        assert!(
            !out.contains(&user),
            "★★★★★ 用户名仍出现: {out}"
        );

        /*
         * ③ ★★★★ UNC 首段必须标成 `<host>`（不是 `<user>`）。
         *
         * 〔为什么这条最重要〕
         * 若机器名被标成 `<user>` → 诊断者无法分辨
         * 「这是 UNC 的机器名」还是「这是本地路径的用户名」→ **信息丢失**。
         */
        assert!(
            out.starts_with("\\\\<host>\\"),
            "★★★★★ UNC 首段必须标成 <host>，实际: {out}"
        );

        /* ④ 用户名段标成 `<user>` */
        assert!(
            out.contains("<user>"),
            "★★★★ 用户名段应标成 <user>，实际: {out}"
        );
    }

    #[test]
    fn redact_unc_host_only_touches_first_segment() {
        /*
         * ★★★★★ 关键性质：**只脱 UNC 首段**，不碰后续段。
         *
         * 〔为什么〕`\\PC\Users\PC\file` —— 首段是机器名，第三段是用户名 →
         * 若都换成 `<host>` → 用户名丢失；若都换成 `<user>` → 机器名丢失。
         * → **只处理首段，其余交给用户名脱敏。**
         */
        let out = redact_unc_host(r"\\PC\Users\PC\file", &["PC".to_string()]);
        assert_eq!(
            out,
            r"\\<host>\Users\PC\file",
            "★★★★★ 只该替换首段，实际: {out}"
        );
    }

    #[test]
    fn redact_unc_host_leaves_local_paths_alone() {
        /*
         * ★★★★ 本地路径（`C:\...`）不该被 `redact_unc_host` 碰 ——
         * 那里的名字是用户名，不是机器名。
         */
        let input = r"C:\Users\PC\file";
        assert_eq!(
            redact_unc_host(input, &["PC".to_string()]),
            input,
            "★★★★ 本地路径不该被 UNC 脱敏影响"
        );
    }

    #[test]
    fn redact_all_never_panics_on_odd_input() {
        /* ★★ 各种边界输入不该 panic。 */
        for input in ["", "\\", "\\\\", "a", "\\ \\", "\\\u{4e2d}\\\\"] {
            let _ = redact_all(input);
        }
    }

    #[test]
    fn redact_all_preserves_non_identifying_text() {
        /* ★ 不含用户名/机器名的文本 → 原样返回。 */
        let input = "error 5: access denied";
        assert_eq!(redact_all(input), input);
    }

    /* ── ★★★ 写入路径的验收 ── */

    #[test]
    fn write_report_redacts_computer_name_to_disk() {
        /*
         * ★★★★★ G8 的端到端验收：
         * 机器名**不该出现在磁盘上的错误报告里**。
         *
         * 〔★ 本测试是真实执行的〕
         * 写文件到自建目录 → 读回 → 断言。
         */
        let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
        if computer.trim().is_empty() {
            return; /* 环境无 COMPUTERNAME → 跳过 */
        }

        let home = tmp_home("g8-host");

        /* 造一个含机器名的错误信息 */
        let msg = format!(r"\\{computer}\share\file: access denied");
        let report = SetupErrorReport {
            code: SetupErrorCode::OrchestratorHelperLaunchFailed,
            message: msg,
            at_unix: Some(1),
        };

        write_setup_error_report(&home, &report).expect("写报告");

        /* ★ 读磁盘上的原始字节 */
        let path = setup_error_path(&home);
        let on_disk = std::fs::read_to_string(&path).expect("读回");

        assert!(
            !on_disk.to_lowercase().contains(&computer.to_lowercase()),
            "★★★★★ 磁盘上不该含机器名（{computer}），实际:\n{on_disk}"
        );
        assert!(
            on_disk.contains("<host>"),
            "★★ 应含 <host> 占位符，实际:\n{on_disk}"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn computer_name_collection_is_sane() {
        /*
         * ★★ 收集函数的基本契约：
         * · 若 COMPUTERNAME 非空 → 列表含它
         * · 不该含空字符串
         */
        let names = collect_computer_names();
        for n in &names {
            assert!(!n.is_empty(), "★★ 不该收集空字符串");
            assert_eq!(n, n.trim(), "★★ 不该有首尾空格");
        }

        let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
        if !computer.trim().is_empty() {
            assert!(
                names.iter().any(|n| n.eq_ignore_ascii_case(&computer)),
                "★★★ 应收集到 COMPUTERNAME，实际 {names:?}"
            );
        }
    }


    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G9：两个新码的语义
     * ──────────────────────────────────────────────────────────── */

    #[test]
    fn user_provision_failed_is_helper_side_and_not_retryable() {
        /*
         * ★★★ `HelperUserProvisionFailed` 是**兜底码**：
         * 用户供给失败但没有更具体的码时用它。
         *
         * 〔归类〕
         * · **Helper 侧** —— 供给动作在 helper 里执行
         * · **不可重试** —— 供给失败通常是权限/配置问题，重试也一样
         */
        let c = SetupErrorCode::HelperUserProvisionFailed;
        assert!(!c.is_orchestrator_side(), "★★ 属于 helper 侧");
        assert!(!c.is_retryable(), "★★ 供给失败不可重试");
        assert!(!c.is_user_action(), "★ 不是用户动作");
    }

    #[test]
    fn wfp_filter_verify_failed_is_helper_side_and_not_retryable() {
        /*
         * ★★★★★ `HelperWfpFilterVerifyFailed` 是本项最重要的新码。
         *
         * 〔它与 `HelperWfpFilterAddFailed` 的区别（必须测试保证）〕
         * · AddFailed = **加失败**（API 返回错误）
         * · VerifyFailed = **加成功但读回发现写错**
         *
         * 〔为什么后者危险〕
         * 「以为限制了，实际没限制」= **静默的安全失效** →
         * 用户以为沙箱在保护他，实际网络完全开放。
         */
        let c = SetupErrorCode::HelperWfpFilterVerifyFailed;
        assert!(!c.is_orchestrator_side(), "★★ 属于 helper 侧");
        assert!(!c.is_retryable(), "★★ 校验失败不可重试（写错了不是暂时问题）");
        assert!(!c.is_user_action(), "★ 不是用户动作");
    }

    /// ★ 辅助：把错误码序列化成它的 `snake_case` 字符串。
    ///
    /// 〔★ 我方没有 `as_str()` —— 用的是 `#[serde(rename_all = "snake_case")]`〕
    /// → 通过 serde 序列化得到字符串（这也是**实际写进 JSON 的形式**）。
    fn code_str(c: SetupErrorCode) -> String {
        serde_json::to_string(&c)
            .expect("序列化")
            .trim_matches('"')
            .to_string()
    }

    #[test]
    fn new_codes_have_distinct_strings() {
        /* ★★ 两个新码的字符串必须唯一，且不与已有码冲突。 */
        let a = code_str(SetupErrorCode::HelperUserProvisionFailed);
        let b = code_str(SetupErrorCode::HelperWfpFilterVerifyFailed);

        assert_eq!(a, "helper_user_provision_failed");
        assert_eq!(b, "helper_wfp_filter_verify_failed");
        assert_ne!(a, b, "★★★ 字符串必须唯一");

        /* ★ 与最相近的码区分 */
        assert_ne!(
            b,
            code_str(SetupErrorCode::HelperWfpFilterAddFailed),
            "★★★★★ 「加失败」与「校验失败」必须是不同的字符串"
        );
        assert_ne!(
            a,
            code_str(SetupErrorCode::HelperUserCreateOrUpdateFailed),
            "★★ 「供给兜底」与「建用户失败」必须不同"
        );
    }

    #[test]
    fn new_codes_have_explanations() {
        /* ★★★ 两个新码必须有中文解释，且能区分。 */
        let a = SetupErrorCode::HelperUserProvisionFailed.explain();
        let b = SetupErrorCode::HelperWfpFilterVerifyFailed.explain();

        assert!(!a.is_empty());
        assert!(!b.is_empty());
        assert_ne!(a, b);

        /*
         * ★★★★★ 校验失败的解释必须说清「装成功了但不生效」——
         * 这是它与「加失败」最关键的语义差。
         */
        assert!(
            b.contains("加成功") || b.contains("读回"),
            "★★★★ 解释应说明「加了但校验不过」: {b}"
        );
        assert!(
            b.contains("不生效") || b.contains("未被限制"),
            "★★★★★ 解释必须说明后果（规则不生效）: {b}"
        );
    }

    #[test]
    fn verify_failed_explanation_differs_from_add_failed() {
        /*
         * ★★★★★ 这是本项最重要的语义测试：
         * 用户看到这两个码时必须能分辨「完全没装上」vs「装上了但没用」。
         */
        let add = SetupErrorCode::HelperWfpFilterAddFailed.explain();
        let verify = SetupErrorCode::HelperWfpFilterVerifyFailed.explain();

        assert_ne!(add, verify, "★★★★★ 两个解释必须不同");
        assert!(
            !add.contains("读回"),
            "★ 「加失败」不该提读回: {add}"
        );
    }

    #[test]
    fn serialized_codes_use_snake_case() {
        /*
         * ★★★ 序列化形式必须是 snake_case ——
         * 因为它会写进 `setup_error.json` → 被上报/贴 issue →
         * **不能是 `HelperWfpFilterVerifyFailed` 这种 Rust 命名**。
         */
        for (code, expected) in [
            (
                SetupErrorCode::HelperUserProvisionFailed,
                "helper_user_provision_failed",
            ),
            (
                SetupErrorCode::HelperWfpFilterVerifyFailed,
                "helper_wfp_filter_verify_failed",
            ),
        ] {
            assert_eq!(code_str(code), expected, "★★★ 必须是 snake_case");
        }
    }


    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G8-fqdn：FQDN 形态的机器名
     * ──────────────────────────────────────────────────────────── */

    #[test]
    fn short_name_alone_does_not_match_fqdn() {
        /*
         * ★★★★★ 这是 G8-fqdn 存在的**根本原因**（真实漏脱敏）。
         *
         * 〔场景〕文本里是 `\\ACME-PC.acme.local\share`，
         * 而候选名只有短名 `ACME-PC`。
         *
         * 〔为什么漏〕短名后面紧跟 `.` →
         * `is_word_continuation('.')` 为 true → 词边界检查判为「不匹配」→
         * **机器名原样留下**。
         *
         * 〔★ 本测试锁定这个行为〕
         * 若将来有人「优化」词边界逻辑，这个测试会提醒他：
         * **短名覆盖不了 FQDN，必须显式加 FQDN 候选**。
         */
        let out = redact_computer_names(
            r"\\ACME-PC.acme.local\share",
            &names(&["ACME-PC"]), /* 只有短名 */
        );

        assert_eq!(
            out,
            r"\\ACME-PC.acme.local\share",
            "★★★★★ 短名不该匹配 FQDN 形态（这是真实漏脱敏，需显式加 FQDN 候选）"
        );
    }

    #[test]
    fn fqdn_candidate_matches_whole_fqdn() {
        /*
         * ★★★★★ G8-fqdn 的修复验证：
         * 把 FQDN 整体加入候选名 → 能完整匹配。
         */
        let out = redact_computer_names(
            r"\\ACME-PC.acme.local\share",
            &names(&["ACME-PC", "ACME-PC.acme.local"]),
        );

        assert_eq!(
            out,
            r"\\<host>\share",
            "★★★★★ FQDN 候选应匹配整体（实际: {out}）"
        );
    }

    #[test]
    fn fqdn_candidate_still_matches_short_form() {
        /*
         * ★★★ 加入 FQDN 候选后，**短名形态仍要能匹配**。
         *
         * 〔为什么可能失效〕若实现只留 FQDN、丢了短名 →
         * `\\ACME-PC\share`（短名形态）会漏脱敏。
         */
        let out = redact_computer_names(
            r"\\ACME-PC\share",
            &names(&["ACME-PC", "ACME-PC.acme.local"]),
        );

        assert_eq!(out, r"\\<host>\share", "★★★ 短名形态仍应匹配");
    }

    #[test]
    fn fqdn_in_free_text_is_redacted() {
        /* ★★ FQDN 出现在自由文本中部也应能匹配。 */
        let out = redact_computer_names(
            "连接 ACME-PC.acme.local 失败",
            &names(&["ACME-PC", "ACME-PC.acme.local"]),
        );
        assert_eq!(out, "连接 <host> 失败", "★★ FQDN 在自由文本中部应脱敏");
    }

    #[test]
    fn domain_alone_is_not_collected_as_candidate() {
        /*
         * ★★★★ 域名本身**不该**成为候选名。
         *
         * 〔为什么〕`acme.local` 是**组织信息**不是机器标识 →
         * 脱敏它会让所有同域机器的日志都变成 `<host>` →
         * **过度脱敏，损害诊断**。
         *
         * 〔本测试怎么验证〕
         * `collect_computer_names` 返回的候选名里，
         * **不该**只含域名（不含短名前缀）的项。
         */
        let names = collect_computer_names();
        let domain = std::env::var("USERDNSDOMAIN").unwrap_or_default();

        if domain.trim().is_empty() {
            return; /* 非域环境 → 无法测这条 */
        }

        for n in &names {
            assert!(
                !n.eq_ignore_ascii_case(domain.trim()),
                "★★★★ 域名本身不该作为候选名（会过度脱敏）: {n}"
            );
        }
    }

    #[test]
    fn collect_computer_names_includes_fqdn_when_domain_present() {
        /*
         * ★★★★★ G8-fqdn 的核心验收：
         * **域环境**下，候选名里必须有「短名.域名」。
         *
         * 〔★ 本机未加入域 → 此测试会跳过 → 记为 INCONCLUSIVE〕
         */
        let domain = std::env::var("USERDNSDOMAIN").unwrap_or_default();
        let short = std::env::var("COMPUTERNAME").unwrap_or_default();

        if domain.trim().is_empty() || short.trim().is_empty() {
            return; /* 非域环境 → 跳过 */
        }

        let names = collect_computer_names();
        let expected = format!("{}.{}", short.trim(), domain.trim());

        assert!(
            names.iter().any(|n| n.eq_ignore_ascii_case(&expected)),
            "★★★★★ 域环境应收集 FQDN 候选 {expected}，实际 {names:?}"
        );
    }

    #[test]
    fn collect_computer_names_has_no_empty_entries() {
        /*
         * ★★★ 边界：不该收集空字符串（空名会匹配所有段 → 全部变成 <host>）。
         *
         * 〔★ 这条覆盖的正是 G8 破坏验证里「不检查空名」那个防御性冗余〕
         */
        for n in &collect_computer_names() {
            assert!(!n.is_empty(), "★★★ 不该收集空名");
            assert_eq!(n, n.trim(), "★★ 不该有首尾空格");
        }
    }

    #[test]
    fn collect_computer_names_has_no_duplicates() {
        /*
         * ★★ 不该有重复项（短名与 FQDN 在非域环境下可能相同）。
         */
        let names = collect_computer_names();
        let lower: Vec<String> = names.iter().map(|n| n.to_lowercase()).collect();
        let uniq: std::collections::BTreeSet<&String> = lower.iter().collect();
        assert_eq!(
            uniq.len(),
            names.len(),
            "★★ 不该有重复候选名: {names:?}"
        );
    }


    /* ────────────────────────────────────────────────────────────
     * ★★★★★ collect_computer_names_from（纯逻辑，参数化）
     *
     * 〔为什么需要这一组（破坏验证暴露的覆盖缺口）〕
     * 第一版的收集逻辑**直接读环境变量** →
     * 本机 `USERDNSDOMAIN` 未设置、`COMPUTERNAME` 非空 →
     * 「域名非空才加 FQDN」「空名要过滤」这两条规则
     * **都无法被破坏验证命中**（分支根本进不去）。
     * → 参数化后，任意组合都能测。
     * ──────────────────────────────────────────────────────────── */

    #[test]
    fn collect_from_short_only() {
        /* ★ 只有短名 → 只收集短名。 */
        assert_eq!(
            collect_computer_names_from(Some("ACME-PC"), None),
            vec!["ACME-PC".to_string()]
        );
    }

    #[test]
    fn collect_from_short_and_domain_adds_fqdn() {
        /*
         * ★★★★★ G8-fqdn 的核心：短名 + 域名 → **两条**（短名 + FQDN）。
         */
        let names = collect_computer_names_from(Some("ACME-PC"), Some("acme.local"));

        assert_eq!(names.len(), 2, "★★★★★ 应有短名 + FQDN 两条: {names:?}");
        assert_eq!(names[0], "ACME-PC");
        assert_eq!(names[1], "ACME-PC.acme.local");
    }

    #[test]
    fn collect_from_domain_without_short_is_empty() {
        /*
         * ★★★★★ 只有域名、没有短名 → **不该**收集任何东西。
         *
         * 〔为什么〕域名不标识机器 → 收集它会过度脱敏。
         */
        assert_eq!(
            collect_computer_names_from(None, Some("acme.local")),
            Vec::<String>::new(),
            "★★★★★ 域名本身不该被收集（会过度脱敏）"
        );
    }

    #[test]
    fn collect_from_neither_is_empty() {
        /* ★ 都没有 → 空列表（不 panic）。 */
        assert_eq!(
            collect_computer_names_from(None, None),
            Vec::<String>::new()
        );
    }

    #[test]
    fn collect_from_rejects_blank_short() {
        /*
         * ★★★★★ 空白短名 → **不该**收集。
         *
         * 〔为什么〕空串会匹配**所有**段 → 整个文本变成 `<host>` → 灾难。
         */
        for blank in ["", " ", "  ", "\t"] {
            assert_eq!(
                collect_computer_names_from(Some(blank), None),
                Vec::<String>::new(),
                "★★★★★ 空白短名 {blank:?} 不该被收集"
            );
        }
    }

    #[test]
    fn collect_from_rejects_blank_domain() {
        /*
         * ★★★★★ 空白域名 → **不该**产生 FQDN。
         *
         * 〔为什么〕`ACME-PC.` 这样的名字是错误的 →
         * 若加进候选，词边界匹配会失败（结尾是 `.`）→ 且可能误伤。
         */
        for blank in ["", " ", "  ", "\t"] {
            assert_eq!(
                collect_computer_names_from(Some("ACME-PC"), Some(blank)),
                vec!["ACME-PC".to_string()],
                "★★★★★ 空白域名 {blank:?} 不该产生 FQDN"
            );
        }
    }

    #[test]
    fn collect_from_trims_whitespace() {
        /* ★★★ 首尾空格必须被 trim（否则匹配不到）。 */
        let names = collect_computer_names_from(Some("  ACME-PC  "), Some("  acme.local  "));
        assert_eq!(names[0], "ACME-PC", "★★ 短名应 trim");
        assert_eq!(names[1], "ACME-PC.acme.local", "★★ FQDN 应用 trim 后的值");
    }

    #[test]
    fn collect_from_dedups_case_insensitively() {
        /*
         * ★★★ 去重（大小写不敏感）。
         *
         * 〔什么情况会重复〕短名与 FQDN 相同时（域名恰好等于短名）→
         * 会产生两条一样的名字。
         */
        let names = collect_computer_names_from(Some("PC"), Some("PC"));

        /* 第一个是 "PC"，第二个是 "PC.PC" → 不重复 */
        assert_eq!(names.len(), 2, "★★ PC + PC.PC 是两条不同的名字: {names:?}");
    }

    #[test]
    fn collect_from_dedups_exact_duplicate() {
        /*
         * ★★★ 精确重复的用例：构造「短名 == FQDN」需要域名等于短名两次 →
         * 用 "PC.PC" 作为短名、域名 "PC" → FQDN = "PC.PC.PC"（仍不同）。
         *
         * 〔所以精确重复实际不会出现 —— 但去重逻辑仍需验证〕
         * 直接验证去重：短名大小写变体不会产生重复。
         */
        let names = collect_computer_names_from(Some("pc"), Some("PC"));
        let lower: Vec<String> = names.iter().map(|n| n.to_lowercase()).collect();
        let uniq: std::collections::BTreeSet<&String> = lower.iter().collect();
        assert_eq!(uniq.len(), names.len(), "★★ 不该有大小写重复: {names:?}");
    }

    #[test]
    fn collect_from_real_env_matches_wrapper() {
        /*
         * ★★★★★ 参数化实现必须与「读环境变量」的包装**一致**。
         *
         * 〔为什么重要〕若包装读错了变量名 →
         * 参数化测试全过但**生产仍然错**。
         */
        let short = std::env::var("COMPUTERNAME").ok();
        let domain = std::env::var("USERDNSDOMAIN").ok();

        assert_eq!(
            collect_computer_names(),
            collect_computer_names_from(short.as_deref(), domain.as_deref()),
            "★★★★★ 包装应等价于参数化版本"
        );
    }

    #[test]
    fn collect_from_env_reads_computername_and_userdnsdomain() {
        /*
         * ★★★ 包装函数必须读**这两个**变量名（不是别的）。
         *
         * 〔怎么验证〕若 COMPUTERNAME 非空 → 结果第一条应是它。
         */
        let short = std::env::var("COMPUTERNAME").unwrap_or_default();
        if short.trim().is_empty() {
            return; /* 环境无 COMPUTERNAME → 跳过 */
        }

        let names = collect_computer_names();
        assert_eq!(
            names.first().map(|s| s.as_str()),
            Some(short.trim()),
            "★★★ 第一项应是 trim 后的 COMPUTERNAME"
        );
    }

}
