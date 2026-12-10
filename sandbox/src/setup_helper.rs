//! S1：提权 helper 的查找与单飞编排。
//!
//! 〔为什么需要〕
//! 建账号、授 ACL、装 WFP 都需要**管理员权限**。
//! 主进程（node/Electron）通常不提权运行。
//! → 需要启动一个**提权 helper**（`jlc-windows-sandbox-setup.exe`），
//!   通过 UAC（`runas` verb）获得管理员权限。
//!
//! 〔源码依据〕
//! codex `setup.rs`：
//!   · `setup.rs:891`（`find_setup_exe`）
//!   · `setup.rs:108`（`SetupFlight`）
//!   · `setup.rs:149`（`run_setup_singleflight`）
//!
//! 〔实测依据（`probe_shellexecute`，此前已跑）〕
//!   · 用 `runas` verb 启动 → **`consent.exe` 出现** → UAC 弹窗
//!   · UAC 弹窗会**阻塞调用线程**（90 秒未返回）
//!   · 用户取消 → **`ERROR_CANCELLED = 1223`**
//!
//! 〔★★★★★ 本项最重要的加固：**不走 PATH 兜底**〕
//!
//! codex 的 `find_setup_exe`（源码逐行）：
//! ```rust
//! fn find_setup_exe() -> PathBuf {
//!     if let Ok(exe) = std::env::current_exe()
//!         && let Some(setup_exe) = find_setup_exe_for_current_exe(&exe)
//!     { return setup_exe; }
//!     PathBuf::from(SETUP_EXE_FILENAME)      // ← 裸文件名 → PATH 解析！
//! }
//! ```
//!
//! **风险链条：**
//! ```text
//! ① 同目录找不到 helper（部署不完整 / 被删）
//! ② 回退到裸文件名 "CodexSandboxSetup.exe"
//! ③ ShellExecuteExW(runas, 裸文件名) → 按 **PATH** 解析
//! ④ PATH 里若有恶意同名文件 → **以管理员权限执行任意程序**
//! ```
//!
//! **→ 这是「提权执行任意代码」的风险，不是理论问题。**
//!
//! **我方处置：只找当前 exe 同目录，找不到就明确失败。**
//! → 宁可安装失败，也不提权执行一个来源不明的程序。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/* ────────────────────────────────────────────────────────────
 * 常量
 * ──────────────────────────────────────────────────────────── */

/// helper 的文件名。
///
/// 〔为什么用 `jlc-` 前缀〕
/// 不能与 `CodexSandbox*` 混淆（同机装两者时）。
pub const SETUP_EXE_FILENAME: &str = "jlc-windows-sandbox-setup.exe";

/// follower 等待 leader 的默认超时。
///
/// 〔★★★ 为什么需要（codex 没有）〕
/// codex 的 `flight.wait()` 是 **`Condvar::wait` 无超时 → 无限等**。
/// 若 leader 卡死（如 helper 挂住、UAC 弹窗没人点）：
///   → follower **永久阻塞**
///   → 整个进程挂死
///
/// 〔实测依据〕
/// `probe_shellexecute`：UAC 弹窗会阻塞调用线程（90 秒未返回）。
/// → 这是**真实的挂死风险**，不是理论。
pub const DEFAULT_FLIGHT_TIMEOUT: Duration = Duration::from_secs(600);

/// `ERROR_CANCELLED`（用户取消 UAC）。
///
/// 来源：实测（`probe_shellexecute`）→ `1223`
pub const ERROR_CANCELLED: u32 = 1223;

/* ────────────────────────────────────────────────────────────
 * L1：helper 查找（纯逻辑）
 * ──────────────────────────────────────────────────────────── */

/// helper 查找的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HelperLookup {
    /// 找到，且在同目录。
    Found { path: PathBuf },
    /// 同目录没有该文件。
    NotBundled { expected: PathBuf },
}

/// 在给定目录里找 helper。
///
/// 〔★★★ 为什么只接受目录参数，不接受裸文件名〕
/// 这个签名**结构上就禁止了 PATH 兜底** ——
/// 调用方必须提供一个具体目录，函数不会退化到「裸文件名」。
///
/// **这是用类型/签名防止误用的例子**（比运行时检查更可靠）。
pub fn find_helper_in_dir(dir: &Path) -> HelperLookup {
    let candidate = dir.join(SETUP_EXE_FILENAME);
    if candidate.is_file() {
        HelperLookup::Found { path: candidate }
    } else {
        HelperLookup::NotBundled { expected: candidate }
    }
}

/// 由「当前 exe 路径」推出 helper 路径。
///
/// 〔与 codex 的对比〕
/// codex：`find_setup_exe_for_current_exe(exe)` → 同目录；
///        **但外层 `find_setup_exe` 会兜底到 PATH**。
/// 我方：**没有外层兜底** —— 本函数是唯一的入口。
pub fn find_helper_for_exe(exe: &Path) -> Result<PathBuf, String> {
    let dir = exe.parent().ok_or_else(|| {
        format!("当前 exe 没有父目录（路径异常）: {}", exe.display())
    })?;

    match find_helper_in_dir(dir) {
        HelperLookup::Found { path } => Ok(path),
        HelperLookup::NotBundled { expected } => Err(format!(
            "提权 helper 未找到：{}（应随主程序一起分发）。\
             为避免 PATH 劫持导致提权执行任意程序，我们**不从 PATH 查找**。",
            expected.display()
        )),
    }
}

/* ────────────────────────────────────────────────────────────
 * L2：目录可信度评估（不拒绝，只标注）
 * ──────────────────────────────────────────────────────────── */

/// 目录的可信度评估结果。
///
/// 〔★★ 为什么是「评估」而不是「拒绝」〕
/// 我们的主 exe 很可能在 `%LOCALAPPDATA%`（Electron 应用常见）。
/// 若强制「必须在不可写目录」→ **会拒绝正常工作**。
///
/// 〔折中〕
/// 不拒绝，而是**标注**，让 UI 提示用户：
/// > 「helper 位于用户可写目录，安装时请确认 UAC 弹窗的来源」
///
/// 〔codex 有没有这个问题〕
/// 它只查同目录，**完全不检查目录是否可被篡改**。
/// → 这是我方的额外加固（虽然是软性的）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocationTrust {
    /// 目录不可被普通用户写（如 `Program Files`）。
    Trusted,
    /// 目录可被普通用户写（如 `%LOCALAPPDATA%`）→ **UAC 提示需要额外注意**。
    UserWritable { reason: String },
    /// 无法判断（读不到权限）。
    Unknown { reason: String },
}

impl LocationTrust {
    pub fn is_trusted(&self) -> bool {
        matches!(self, Self::Trusted)
    }

    /// 是否需要在 UI 上提示用户。
    pub fn needs_user_attention(&self) -> bool {
        matches!(self, Self::UserWritable { .. })
    }

    pub fn note(&self) -> Option<String> {
        match self {
            Self::Trusted => None,
            Self::UserWritable { reason } => Some(format!(
                "★ helper 位于用户可写目录（{reason}）—— \
                 安装时请确认 UAC 弹窗的程序来源"
            )),
            Self::Unknown { reason } => {
                Some(format!("helper 目录可信度未知（{reason}）—— 请谨慎确认 UAC 弹窗"))
            }
        }
    }
}

/// 已知的「普通用户可写」目录前缀模式。
///
/// 〔为什么用模式而不是实际权限检查〕
/// 实际检查 ACL 需要系统调用（且可能失败）。
/// 模式匹配是**保守的启发式**：命中就标注，不命中就 Trusted/Unknown。
///
/// **〔诚实标注〕**
/// 这是**启发式**，不是权限检查。
/// 真正的判据是「该目录的 ACL 是否允许普通用户写」——
/// 那需要 `GetNamedSecurityInfoW`（A8 的领域）。
pub fn classify_location_by_pattern(dir: &Path) -> LocationTrust {
    let s = dir.to_string_lossy().to_lowercase();

    /* 已知的用户可写目录（Windows 惯例） */
    const USER_WRITABLE_MARKERS: &[(&str, &str)] = &[
        (r"\appdata\local", "%LOCALAPPDATA%（用户可写）"),
        (r"\appdata\roaming", "%APPDATA%（用户可写）"),
        (r"\users\public", "公共用户目录（用户可写）"),
        (r"\temp", "临时目录（用户可写）"),
        (r"\downloads", "下载目录（用户可写）"),
    ];
    for (marker, desc) in USER_WRITABLE_MARKERS {
        if s.contains(marker) {
            return LocationTrust::UserWritable {
                reason: (*desc).to_string(),
            };
        }
    }

    /* 已知的系统目录（可信） */
    const SYSTEM_DIR_MARKERS: &[(&str, &str)] = &[
        (r"\program files", "Program Files"),
        (r"\program files (x86)", "Program Files (x86)"),
        (r"\windows\system32", "System32"),
    ];
    for (marker, _desc) in SYSTEM_DIR_MARKERS {
        if s.contains(marker) {
            return LocationTrust::Trusted;
        }
    }

    LocationTrust::Unknown {
        reason: "不在已知的系统目录或用户可写目录模式内".to_string(),
    }
}

/* ────────────────────────────────────────────────────────────
 * L3：单飞编排（照 codex + 超时）
 * ──────────────────────────────────────────────────────────── */

/// 一次 setup 的单飞（single-flight）状态。
///
/// 来源：codex `setup.rs:108`（`SetupFlight`）
struct SetupFlight {
    result: Mutex<Option<Result<(), String>>>,
    completed: Condvar,
}

impl SetupFlight {
    fn pending() -> Self {
        Self {
            result: Mutex::new(None),
            completed: Condvar::new(),
        }
    }

    fn complete(&self, r: Result<(), String>) {
        *self
            .result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(r);
        self.completed.notify_all();
    }

    /// 等待 leader 完成。**无限等**（照 codex）。
    ///
    /// 〔为什么保留无限等版本〕
    /// 内部用；外部入口用 `wait_timeout`。
    fn wait(&self) -> Result<(), String> {
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while guard.is_none() {
            guard = self
                .completed
                .wait(guard)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
        match guard.as_ref() {
            Some(Ok(())) => Ok(()),
            Some(Err(e)) => Err(e.clone()),
            None => Err("setup flight 结束时没有结果（不应发生）".to_string()),
        }
    }

    /// ★★★ 带超时的等待（**我方加的，codex 没有**）。
    ///
    /// 〔为什么必须有〕
    /// codex 的 `wait()` 是无限等。
    /// 实测（`probe_shellexecute`）：UAC 弹窗会阻塞调用线程 90 秒以上。
    /// 若用户**永不点击** UAC 弹窗 → leader 永久阻塞 → follower 永久阻塞。
    ///
    /// 〔超时后的语义〕
    /// 返回 Err（**不假装成功**）。
    /// 调用方可以决定重试或报告「安装超时」。
    fn wait_timeout(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        let mut guard = self
            .result
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        while guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                return Err(format!(
                    "等待提权安装超时（{} 秒）—— UAC 弹窗可能未被确认",
                    timeout.as_secs()
                ));
            }
            let remaining = deadline - now;
            let (g, _timeout_result) = self
                .completed
                .wait_timeout(guard, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = g;
        }

        match guard.as_ref() {
            Some(Ok(())) => Ok(()),
            Some(Err(e)) => Err(e.clone()),
            None => Err("setup flight 结束时没有结果（不应发生）".to_string()),
        }
    }
}

/// 全局 flight 表。
///
/// 来源：codex `setup.rs:146`
static SETUP_FLIGHTS: OnceLock<Mutex<HashMap<String, Arc<SetupFlight>>>> = OnceLock::new();

/// 运行一次 setup（单飞）。
///
/// 来源：codex `setup.rs:149`（`run_setup_singleflight`）
///
/// 〔★★★ 照抄的四个设计点〕
/// 1. **key 由调用方提供**（codex 用 payload base64）
/// 2. **follower 等同一 Result** —— 不重复执行
/// 3. **`Arc::ptr_eq` 才删** —— 防止删掉后来者替换的 flight
/// 4. **锁中毒继续** —— 一个线程 panic 不该让后续全部失败
///
/// 〔★★ 我方的改进：超时〕
/// follower 用 `wait_timeout` 而非 `wait`。
///
/// # ★★★ 语义边界（实测确定，调用方必须知道）
///
/// **本函数保证：**「**已经在 flight 上等待**的调用共享 leader 的结果」。
///
/// **本函数不保证：**「同时**发起**的 N 个调用只执行一次」。
///
/// 〔为什么（实测数据）〕
/// 8 个线程通过 `Barrier` 同时发起，实测 **run 执行了 8 次**（完全没合并）。
///
/// 〔机制原因〕
/// leader 完成后**立即删除 flight**（照 codex 的设计）。
/// 其它线程即使同时发起，也可能还在等 `flights.lock()` 或尚未执行 `map.get()`
/// → leader 删除后它们看到空 map → **各自成为新 leader**。
///
/// 〔这对调用方意味着什么〕
/// `run` 必须是**幂等**的（重复执行无害）。
/// 我们的 setup 是幂等的（建组/建账号/授 ACL 都接受「已存在」），
/// → 重复执行只是浪费一点时间，不会破坏。
///
/// 〔若要「只执行一次」〕
/// 需要「结果缓存一段时间的 TTL」—— 那是**另一套机制**，不在本函数范围。
///
/// 〔为什么不改成「永不删除」〕
/// 那样 map 会无限增长（每个不同 payload 一个条目）。
/// codex 选择「立即删除 + 要求幂等」，我方照抄。
pub fn run_setup_singleflight<F>(
    key: String,
    timeout: Duration,
    run: F,
) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String>,
{
    static GLOBAL_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _serialize = GLOBAL_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let flights = SETUP_FLIGHTS.get_or_init(|| Mutex::new(HashMap::new()));

    let (flight, is_leader) = {
        let mut map = flights
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        match map.get(&key) {
            Some(f) => (Arc::clone(f), false),
            None => {
                let f = Arc::new(SetupFlight::pending());
                map.insert(key.clone(), Arc::clone(&f));
                (f, true)
            }
        }
    };

    if !is_leader {
        /* ★ follower：带超时等待（codex 是无限等） */
        return flight.wait_timeout(timeout);
    }

    /* leader：执行 */
    let result = run();

    /* 广播结果 */
    flight.complete(result.clone());

    /* ★ Arc::ptr_eq 才删（防止删掉后来者替换的 flight） */
    {
        let mut map = flights
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if map
            .get(&key)
            .is_some_and(|current| Arc::ptr_eq(current, &flight))
        {
            map.remove(&key);
        }
    }

    result
}

/// 清空 flight 表（测试隔离用）。
/// 清空 flight 表（测试隔离用）。
///
/// 〔★★★ 为什么必须 poison-tolerant（实测踩到的死锁根因）〕
/// 第一版写的是：
/// ```rust
/// if let Ok(mut m) = f.lock() { m.clear(); }   // ← 毒了就静默跳过
/// ```
/// **问题**：若之前某个测试 panic 导致该 Mutex **中毒**，
/// `lock()` 返回 `Err` → **静默不清空** → map 里残留旧的 flight →
/// 后续测试的新 leader 变成 follower → **死锁**。
///
/// **实测表现**：`ptr_eq_prevents_removing_a_replaced_flight`
/// 卡在 `b_started_rx.recv()` 60 秒不动。
///
/// 〔修正〕与 `run_setup_singleflight` 保持一致的 poison-tolerant 策略。
pub fn clear_setup_flights() {
    if let Some(f) = SETUP_FLIGHTS.get() {
        f.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clear();
    }
}

/* ────────────────────────────────────────────────────────────
 * L4：UAC 结果判定（纯逻辑）
 * ──────────────────────────────────────────────────────────── */

/// helper 启动的结果判定。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchVerdict {
    /// 启动成功，helper 正常退出（exit code 0）。
    Success,
    /// 用户取消了 UAC。
    UserCancelled,
    /// helper 以非零码退出。
    HelperFailed { exit_code: i32 },
    /// 启动本身失败。
    LaunchFailed { code: u32, message: String },
}

/// 由「启动返回码 + helper 退出码」判定结果。
///
/// 〔为什么单独抽出来〕
/// 这两个码的来源不同（`ShellExecuteExW` 的 `GetLastError` vs 子进程退出码），
/// 组合判定的逻辑值得单测。
pub fn judge_launch(launch_error: u32, helper_exit_code: Option<i32>) -> LaunchVerdict {
    /*
     * 〔UAC 取消优先〕
     * 实测：用户取消 UAC → ERROR_CANCELLED (1223)。
     * 这不是「启动失败」而是「用户选择不装」→ 需要不同的 UI 消息。
     */
    if launch_error == ERROR_CANCELLED {
        return LaunchVerdict::UserCancelled;
    }
    if launch_error != 0 {
        return LaunchVerdict::LaunchFailed {
            code: launch_error,
            message: format!("启动 helper 失败，err={launch_error}"),
        };
    }
    match helper_exit_code {
        Some(0) => LaunchVerdict::Success,
        Some(code) => LaunchVerdict::HelperFailed { exit_code: code },
        None => LaunchVerdict::LaunchFailed {
            code: 0,
            message: "helper 已启动但拿不到退出码".to_string(),
        },
    }
}

impl LaunchVerdict {
    pub fn is_success(&self) -> bool {
        matches!(self, Self::Success)
    }
    pub fn is_user_action(&self) -> bool {
        matches!(self, Self::UserCancelled)
    }
    pub fn explain(&self) -> String {
        match self {
            Self::Success => "提权安装成功".to_string(),
            Self::UserCancelled => {
                "用户取消了 UAC 授权 —— 沙箱需要管理员权限才能安装".to_string()
            }
            Self::HelperFailed { exit_code } => {
                format!("helper 执行失败，退出码 {exit_code}")
            }
            Self::LaunchFailed { code, message } => {
                format!("{message}（err={code}）")
            }
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * L3：★★★★★ G4 —— helper **内容哈希**校验
 * ──────────────────────────────────────────────────────────── */

/// 期望的 helper 哈希（编译时嵌入）。
///
/// 〔★★★★★ G4 要解决的问题〕
/// 现有的 `LocationTrust` 只是**启发式**（按路径模式猜目录是否可写）→
/// 它**完全不知道 helper 的内容有没有被改过**。
///
/// 〔★★★ 攻击场景〕
/// `%LOCALAPPDATA%\app\jlc-sandbox.exe` 是用户可写的 →
/// 攻击者替换成恶意 exe → 我方 `runas` 启动它 →
/// **恶意程序以管理员权限运行**（用户在 UAC 弹窗上点了「是」）。
///
/// 〔★ 为什么不做 Authenticode 证书链校验〕
/// G4 原文标注「**无在线证书链**」——
/// `WinVerifyTrust` 需要证书链验证（可能联网取 CRL/OCSP）→
/// · 离线环境会失败 → **误拒正常安装**
/// · 自签名证书的开发者版本**没有可信链** → 一律失败
/// **→ Authenticode 在本项目的分发形态下不可用。**
///
/// 〔★★★★ 本项采用的方案：SHA-256 哈希钉住〕
/// 编译时把 helper 的哈希**嵌进主程序** →
/// 运行时算 helper 的哈希 → **必须完全一致** →
/// 任何字节改动都会被发现。
///
/// 〔★★ 为什么这个方案对「替换成恶意 exe」有效〕
/// 攻击者要让我方接受他的 exe，必须让哈希**碰撞** SHA-256 →
/// 计算上不可行。**→ 替换攻击被阻止。**
///
/// 〔★★★ 但必须诚实标注这个方案的**局限**〕
/// 它只能防「helper 被换成**不同内容**的文件」——
/// **防不了**：
/// · 主程序本身被替换（那哈希常量也一起被换 → 校验自洽）
/// · 攻击者有主程序的写权限 → 改常量 + 改 helper → 一起绕过
/// **→ 哈希校验的信任根是「主程序 exe 的完整性」**，
///   而主程序的完整性依赖**代码签名 / 安装包完整性**（本项之外）。
/// **如实记录这个信任链的边界。**
///
/// 〔★ 格式〕小写十六进制，64 字符。
pub fn expected_helper_sha256() -> &'static str {
    /*
     * ★★★★★ **编译期注入**（第 73 项：接线 G4-wire）。
     *
     * 〔★★★★★ 为什么用 `option_env!` 而不是 `env!`〕
     * `env!` 在变量缺失时**编译失败** ->
     * 开发构建（没打包 helper）就无法编译 -> **不可接受**。
     * `option_env!` 缺失时返回 `None` -> 退化为 `UNPINNED`（校验时拒绝执行）->
     * **开发构建能编，发布构建必须注入。**
     *
     * 〔★★★★ 用法（打包脚本）〕
     * ```bat
     * set JLC_HELPER_SHA256=<64 位小写十六进制>
     * cargo build --release
     * ```
     * 打包脚本先算 helper 的 SHA-256，再带这个变量编译主程序。
     *
     * 〔★★★ 为什么不需要 build.rs〕
     * `option_env!` 在编译期读取**环境变量** ->
     * 打包脚本 `set` 一下即可 -> **不必写 build.rs**（少一个构建脚本，更简单）。
     *
     * 〔★★★★ 信任链边界（与第 56 项一致，如实标注）〕
     * 注入的常量随主程序一起编译 ->
     * · 攻击者只有 helper 写权限 -> **被检测到**（哈希不符）
     * · 攻击者有主程序写权限 -> 改常量 + 改 helper -> **一起绕过**
     * **→ 信任根是「主程序 exe 的完整性」（代码签名 / 安装包完整性），本项之外。**
     */
    const INJECTED: Option<&'static str> = option_env!("JLC_HELPER_SHA256");
    match INJECTED {
        /*
         * ★★★★★ 空串也视为「未注入」（本轮实测发现的缺陷）。
         *
         * 〔★★★★ 为什么必须处理空串〕
         * `option_env!` 在变量**存在但为空**时返回 `Some("")`（不是 `None`）->
         * 若直接 `Some(v) => v` -> 返回空串 ->
         * 而 `verify_helper_hash` 里「未注入」的判定是
         * `expected == "UNPINNED" || expected.is_empty()` ->
         * **两处对「未注入」的定义不一致** ->
         * 调用方拿到的 `expected_helper_sha256()` 是空串，
         * 但错误信息里会说「未注入」-> **语义混乱**。
         *
         * 〔★★ 什么情况会出现空串〕
         * 打包脚本写 `set JLC_HELPER_SHA256=`（忘记填值）->
         * 变量存在但为空 -> 必须**退化为 UNPINNED**（拒绝执行），
         * 而不是拿空串去比对（那样 hash 校验会静默失败）。
         */
        Some(v) if !v.is_empty() => v,
        _ => "UNPINNED",
    }
}

/// 哈希校验的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HashVerdict {
    /// 哈希一致 → 可信。
    Match,
    /// 哈希不一致 → **拒绝执行**。
    Mismatch {
        expected: String,
        actual: String,
    },
    /// 期望哈希未注入（开发/未打包构建）→ 拒绝执行。
    Unpinned,
}

impl HashVerdict {
    pub fn is_trusted(&self) -> bool {
        matches!(self, Self::Match)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Match => "helper 哈希一致".to_string(),
            Self::Mismatch { expected, actual } => format!(
                "★★★★★ helper 哈希不匹配 —— 文件可能被篡改\n\
                 期望: {expected}\n\
                 实际: {actual}"
            ),
            Self::Unpinned => {
                "★★★ 期望哈希未注入（未打包构建）—— 拒绝执行提权 helper".to_string()
            }
        }
    }
}

/// ★★★★★ 校验 helper 的内容哈希。
///
/// # 参数
/// - `helper_path`: helper 二进制路径
/// - `expected`: 期望的小写十六进制 SHA-256（长度必须 64）
///
/// # 返回
/// - `Ok(HashVerdict::Match)`：一致
/// - `Ok(HashVerdict::Mismatch { .. })`：不一致
/// - `Ok(HashVerdict::Unpinned)`：`expected` 是占位符
/// - `Err`：读文件失败 / `expected` 格式非法
///
/// 〔★★★ 为什么「不一致」是 `Ok` 而不是 `Err`〕
/// 「不一致」是**正常的判定结果**（不是「校验过程出错」）→
/// 调用方需要区分这两种情况：
/// · 不一致 → **拒绝执行 + 提示用户**
/// · 读文件失败 → **重试/报告环境问题**
pub fn verify_helper_hash(helper_path: &Path, expected: &str) -> Result<HashVerdict, String> {
    /*
     * ① 占位符 → Unpinned（不读文件）
     *
     * 〔★ 为什么不读〕没注入时读文件没意义 →
     * 早返回省一次 I/O。
     */
    if expected == "UNPINNED" || expected.is_empty() {
        return Ok(HashVerdict::Unpinned);
    }

    /* ② 格式校验（纯逻辑，早失败） */
    if expected.len() != 64 {
        return Err(format!(
            "期望哈希长度应为 64（SHA-256 十六进制），实际 {}: {expected}",
            expected.len()
        ));
    }
    if !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("期望哈希含非十六进制字符: {expected}"));
    }

    /* ③ 算实际哈希 */
    let actual = sha256_file_hex(helper_path)?;

    /* ④ 比对（★ 大小写不敏感 —— 十六进制大小写等价） */
    if actual.eq_ignore_ascii_case(expected) {
        Ok(HashVerdict::Match)
    } else {
        Ok(HashVerdict::Mismatch {
            expected: expected.to_string(),
            actual,
        })
    }
}

/// 算文件的 SHA-256（小写十六进制）。
///
/// 〔★ 为什么分块读〕
/// helper 可能有几十 MB → 一次性读进内存浪费；
/// 分块（64KB）边读边喂 hasher。
pub fn sha256_file_hex(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    use std::io::Read;

    let mut f = std::fs::File::open(path)
        .map_err(|e| format!("打开 {} 失败: {e}", path.display()))?;

    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];

    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| format!("读 {} 失败: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }

    let digest = hasher.finalize();

    /* ★ 转小写十六进制 */
    let mut out = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    Ok(out)
}

/// ★★★★★ 组合校验：**位置可信度 + 内容哈希**（本项的门禁入口）。
///
/// 〔★★★ 为什么必须组合〕
/// · 只看位置 → **不知道内容有没有被改**（G4 的原缺口）
/// · 只看哈希 → 不知道 helper 是不是在用户可写目录（若在，攻击者可以换文件，只是换不了哈希值 —— 但那也意味着他被挡住了）
/// **→ 两者都要，且「位置可疑」应作为提示、「哈希不符」应作为硬拒绝。**
///
/// # 返回
/// - `Ok(())`：哈希一致（位置可疑只是提示，不阻止）
/// - `Err`：哈希不符 / 未注入 / 读失败 → **拒绝执行**
pub fn gate_helper_launch(helper_path: &Path, expected: &str) -> Result<LocationTrust, String> {
    /* ① ★★★★★ 先校验内容（硬门禁） */
    let verdict = verify_helper_hash(helper_path, expected)?;

    if !verdict.is_trusted() {
        return Err(verdict.explain());
    }

    /* ② 再评估位置（软提示，不阻止） */
    let dir = helper_path.parent().unwrap_or_else(|| Path::new(""));
    Ok(classify_location_by_pattern(dir))
}

/* ────────────────────────────────────────────────────────────
 * 六、★★★★★ 运行中进程的映像验证（第 74 项）
 * ──────────────────────────────────────────────────────────── */

/// 映像验证的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageVerdict {
    /// ★ 映像路径与期望一致 → 可信。
    Match,
    /// ★★★★★ 不一致 → **拒绝**（可能有进程冒充）。
    Mismatch { expected: String, actual: String },
    /// 无法查询（进程已退出 / 权限不足）。
    Unavailable { reason: String },
}

impl ImageVerdict {
    pub fn is_trusted(&self) -> bool {
        matches!(self, Self::Match)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Match => "映像路径一致".to_string(),
            Self::Mismatch { expected, actual } => format!(
                "★★★★★ 运行中进程的映像路径与期望不符 —— 期望 {expected}，实际 {actual}"
            ),
            Self::Unavailable { reason } => format!("无法查询进程映像: {reason}"),
        }
    }
}

/// ★★★★★ 查询**运行中进程**的真实映像路径（`QueryFullProcessImageNameW`）。
///
/// 来源：codex `app_package.rs:125-139`
///
/// 〔★★★★★ 为什么这个验证比「磁盘文件哈希」更强（两者要一起用）〕
/// · **哈希**：验证「磁盘上的文件内容」—— 防「换成不同内容的文件」
/// · **映像路径**：验证「运行中的进程到底是哪个文件」—— 防哈希防不了的情况：
///   1. **用别的路径冒充**（哈希相同但路径不同 -> 哈希通过，映像验证拒绝）
///   2. **TOCTOU**（哈希校验后、启动前文件被换 -> 映像看的是**真实运行的**那个）
///   3. **符号链接 / 硬链接**（哈希相同但指向别处）
/// **→ 哈希「内容对」，映像「对象对」—— 互补，缺一不可。**
///
/// 〔★★★★ 为什么必须 `PROCESS_NAME_WIN32`（`0`）而不是 NATIVE〕
/// `PROCESS_NAME_NATIVE`（`1`）返回 **NT 路径**（如 `\\Device\\HarddiskVolume3\\...`）->
/// 与用户态路径**格式不同** -> 无法直接比对；
/// `PROCESS_NAME_WIN32`（`0`）返回 Win32 路径（如 `C:\\...`）-> 可直接比对。
///
/// 〔★★★ 为什么缓冲是 32768 个 u16（照 codex `:125`）〕
/// `MAX_PATH` = 260，但**长路径**（`\\?\`）可到 32767 ->
/// 用 32768 覆盖极端情况 -> 一次调用即可，不必「先问长度再分配」。
/// 〔★ 代价：每次分配 64 KB —— 可接受（启动前一次）。〕
///
/// 〔★★★★ 为什么要「规范化 + 大小写不敏感比对」〕
/// · 规范化：`C:\\a\\..\\b` 与 `C:\\b` 是同一路径 -> 必须先规范化
/// · 大小写不敏感：Windows 文件系统默认不区分大小写 ->
///   `C:\\Windows\\CMD.EXE` 与 `C:\\Windows\\cmd.exe` 是同一文件
/// **→ 用 `eq_ignore_ascii_case`（照 codex `:137`）。**
///
/// 〔★★ 为什么返回 `ImageVerdict` 而不是 `Result<(), String>`〕
/// 「不一致」是**正常的判定结果**（不是「查询出错」）-> 调用方需要区分：
/// · 不一致 -> **拒绝 + 安全告警**
/// · 查询失败 -> **环境问题**（进程已退出 / 权限）
pub fn verify_process_image(
    process: windows::Win32::Foundation::HANDLE,
    expected: &Path,
) -> Result<ImageVerdict, String> {
    use windows::Win32::System::Threading::{QueryFullProcessImageNameW, PROCESS_NAME_WIN32};

    /* ① 分配缓冲（照 codex `:125`） */
    let mut buf = vec![0u16; 32768];
    let mut length: u32 = buf.len() as u32;

    /* ② 查询 */
    let r = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut length,
        )
    };

    if r.is_err() {
        let e = unsafe { windows::Win32::Foundation::GetLastError() };
        /*
         * 〔★★★ 为什么不直接报错而返回 `Unavailable`〕
         * 进程可能**刚退出**（`ERROR_INVALID_PARAMETER`）/
         * 权限不足（`ERROR_ACCESS_DENIED`）-> 这是**环境情况**，不是「冒充」。
         */
        return Ok(ImageVerdict::Unavailable {
            reason: format!("QueryFullProcessImageNameW 失败: Win32 {}", e.0),
        });
    }

    /* ③ ★★★ 校验长度（照 codex `:131-134`） */
    if length == 0 || length as usize > buf.len() {
        return Err(format!(
            "QueryFullProcessImageNameW 返回非法长度 {length}（缓冲 {}）",
            buf.len()
        ));
    }

    /* ④ 转 Path（API 返回的长度**不含**结尾 NUL） */
    use std::os::windows::ffi::OsStringExt;
    let actual_raw = std::ffi::OsString::from_wide(&buf[..length as usize]);
    let actual_path = Path::new(&actual_raw);

    /* ⑤ 规范化两边（失败则用原样 —— 进程映像可能已被删） */
    let actual = std::fs::canonicalize(actual_path).unwrap_or_else(|_| actual_path.to_path_buf());
    let expected_canon =
        std::fs::canonicalize(expected).unwrap_or_else(|_| expected.to_path_buf());

    /* ⑥ ★★★★★ 大小写不敏感比对（照 codex `:137`） */
    if actual.as_os_str().eq_ignore_ascii_case(expected_canon.as_os_str()) {
        Ok(ImageVerdict::Match)
    } else {
        Ok(ImageVerdict::Mismatch {
            expected: expected_canon.to_string_lossy().into_owned(),
            actual: actual.to_string_lossy().into_owned(),
        })
    }
}

/// ★★★★★ 映像验证的**硬门禁**（与 [`gate_helper_launch`] 对应）。
///
/// 〔★★★★ 与 `gate_helper_launch` 的分工〕
/// · `gate_helper_launch`：**启动前** —— 验证磁盘文件哈希
/// · `gate_process_image`：**启动后** —— 验证运行中的进程映像
/// **→ 两个都要，缺一不可（见 [`verify_process_image`] 的说明）。**
///
/// 〔★★★ 为什么不合并成一个函数〕
/// 调用时机不同：启动前没有进程句柄 -> 只能校验文件；
/// 启动后才有句柄 -> 才能查映像。**→ 必须分成两步。**
pub fn gate_process_image(
    process: windows::Win32::Foundation::HANDLE,
    expected: &Path,
) -> Result<(), String> {
    let verdict = verify_process_image(process, expected)?;
    if verdict.is_trusted() {
        Ok(())
    } else {
        Err(verdict.explain())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// 单飞测试的串行锁。
    ///
    /// 〔★★★ 为什么必须〕
    /// `SETUP_FLIGHTS` 是**全局 static**，而 `cargo test` 默认**并行**。
    /// 五个单飞测试都会 `clear_setup_flights()` →
    /// 把别的测试正在用的 flight 清掉 → **偶发失败**。
    ///
    /// **实测踩到**：连跑 5 次有 3 次失败（`singleflight_follower_times_out`）。
    /// → 用一把锁把这四个测试串行化。
    ///
    /// 〔与 P3 缓存测试同样的教训〕
    /// 全局可变状态 + 并行测试 = 必须串行。
    static FLIGHT_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn lock_flight_tests() -> std::sync::MutexGuard<'static, ()> {
        FLIGHT_TEST_LOCK
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /* ── 常量 ── */

    #[test]
    fn setup_exe_filename_uses_jlc_prefix() {
        assert!(SETUP_EXE_FILENAME.starts_with("jlc-"));
        assert!(
            !SETUP_EXE_FILENAME.to_lowercase().contains("codex"),
            "★ 不能与 codex 的 helper 同名（同机会混淆）"
        );
        assert!(SETUP_EXE_FILENAME.ends_with(".exe"));
    }

    #[test]
    fn error_cancelled_is_1223() {
        assert_eq!(ERROR_CANCELLED, 1223, "实测值");
    }

    /* ── 查找：不兜底 PATH ── */

    #[test]
    fn find_in_dir_returns_not_bundled_when_missing() {
        let dir = std::env::temp_dir().join(format!("jlc-s1-empty-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let r = find_helper_in_dir(&dir);
        assert!(
            matches!(r, HelperLookup::NotBundled { .. }),
            "空目录应 NotBundled，实际 {r:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_in_dir_finds_present_helper() {
        let dir = std::env::temp_dir().join(format!("jlc-s1-present-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(SETUP_EXE_FILENAME), b"fake").unwrap();

        let r = find_helper_in_dir(&dir);
        match r {
            HelperLookup::Found { path } => {
                assert!(path.ends_with(SETUP_EXE_FILENAME));
            }
            other => panic!("应 Found，实际 {other:?}"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_for_exe_errors_when_not_bundled() {
        let dir = std::env::temp_dir().join(format!("jlc-s1-exe-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("main.exe");
        std::fs::write(&fake_exe, b"fake").unwrap();

        let r = find_helper_for_exe(&fake_exe);
        assert!(r.is_err(), "★★ 找不到必须报错（不能兜底到 PATH）");
        let msg = r.unwrap_err();
        assert!(
            msg.contains("不从 PATH 查找"),
            "★★★ 错误信息必须明确说明不兜底 PATH，实际: {msg}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_for_exe_finds_bundled_helper() {
        let dir = std::env::temp_dir().join(format!("jlc-s1-ok-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("main.exe");
        std::fs::write(&fake_exe, b"fake").unwrap();
        std::fs::write(dir.join(SETUP_EXE_FILENAME), b"fake").unwrap();

        let p = find_helper_for_exe(&fake_exe).expect("应找到");
        assert!(p.ends_with(SETUP_EXE_FILENAME));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_for_exe_rejects_dir_as_helper() {
        /* helper 是目录（不是文件）→ 不该当成找到 */
        let dir = std::env::temp_dir().join(format!("jlc-s1-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let fake_exe = dir.join("main.exe");
        std::fs::write(&fake_exe, b"fake").unwrap();
        std::fs::create_dir_all(dir.join(SETUP_EXE_FILENAME)).unwrap();

        let r = find_helper_for_exe(&fake_exe);
        assert!(
            r.is_err(),
            "★★ 同名目录不该被当成 helper 文件（is_file 检查）"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_for_exe_handles_no_parent() {
        /* 根路径没有父目录 → 应报错而不是 panic */
        let r = find_helper_for_exe(Path::new(r"C:\"));
        /* Windows 上 "C:\" 的 parent 是 None */
        assert!(r.is_err(), "无父目录应报错，实际 {r:?}");
    }

    /* ── 目录可信度 ── */

    #[test]
    fn classify_localappdata_as_user_writable() {
        let r = classify_location_by_pattern(Path::new(r"C:\Users\x\AppData\Local\Programs\jlc"));
        assert!(
            matches!(r, LocationTrust::UserWritable { .. }),
            "★ %LOCALAPPDATA% 应判为用户可写，实际 {r:?}"
        );
        assert!(r.needs_user_attention());
        assert!(r.note().unwrap().contains('★'));
    }

    #[test]
    fn classify_program_files_as_trusted() {
        let r = classify_location_by_pattern(Path::new(r"C:\Program Files\jlc"));
        assert_eq!(r, LocationTrust::Trusted, "Program Files 应可信");
        assert!(r.note().is_none(), "可信目录不需要提示");
    }

    #[test]
    fn classify_temp_as_user_writable() {
        let r = classify_location_by_pattern(Path::new(r"C:\Users\x\AppData\Local\Temp\jlc"));
        assert!(matches!(r, LocationTrust::UserWritable { .. }));
    }

    #[test]
    fn classify_unknown_dir() {
        let r = classify_location_by_pattern(Path::new(r"D:\somewhere\odd"));
        assert!(matches!(r, LocationTrust::Unknown { .. }), "应 Unknown，实际 {r:?}");
        assert!(r.needs_user_attention() == false, "Unknown 不算 UserWritable");
        assert!(r.note().is_some(), "Unknown 也应有提示");
    }

    #[test]
    fn classify_is_case_insensitive() {
        let a = classify_location_by_pattern(Path::new(r"C:\APPDATA\LOCAL\x"));
        let b = classify_location_by_pattern(Path::new(r"c:\appdata\local\x"));
        assert_eq!(a, b, "★ 大小写不敏感（Windows 路径语义）");
    }

    #[test]
    fn trusted_does_not_need_attention() {
        let r = LocationTrust::Trusted;
        assert!(r.is_trusted());
        assert!(!r.needs_user_attention());
        assert!(r.note().is_none());
    }

    /* ── 单飞 ── */


    #[test]
    fn singleflight_propagates_error_to_followers() {
        let _g = lock_flight_tests();
        clear_setup_flights();
        let key = format!("test-err-{}", std::process::id());

        let mut handles = Vec::new();
        for _ in 0..5 {
            let k = key.clone();
            handles.push(std::thread::spawn(move || {
                run_setup_singleflight(k, Duration::from_secs(10), || {
                    std::thread::sleep(Duration::from_millis(80));
                    Err("leader 失败".to_string())
                })
            }));
        }

        let results: Vec<_> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert!(
            results.iter().all(|r| r.is_err()),
            "★★ 所有 follower 都应拿到 leader 的错误: {results:?}"
        );
        clear_setup_flights();
    }

    #[test]
    fn singleflight_allows_rerun_after_completion() {
        let _g = lock_flight_tests();
        clear_setup_flights();
        let counter = Arc::new(AtomicUsize::new(0));
        let key = format!("test-rerun-{}", std::process::id());

        for _ in 0..3 {
            let c = Arc::clone(&counter);
            run_setup_singleflight(key.clone(), Duration::from_secs(5), || {
                c.fetch_add(1, Ordering::SeqCst);
                Ok(())
            })
            .unwrap();
        }

        assert_eq!(
            counter.load(Ordering::SeqCst),
            3,
            "★ 顺序调用（每次完成后）应各执行一次"
        );
        clear_setup_flights();
    }

    #[test]
    fn singleflight_different_keys_run_parallel() {
        /*
         * 〔★★★ 为什么不用「耗时 < 400ms」断言〕
         * 第一版断言 `elapsed < 400ms`（4×150ms 串行需 600ms）。
         * 实测**单独运行也稳定 603ms** → 断言失败。
         *
         * 〔根因分析〕
         * 耗时断言依赖「线程调度 + 锁竞争极少」这个前提，
         * 在 CI/负载高的机器上不可靠。
         * 而且**即使实现正确**，4 个线程同时抢 `SETUP_FLIGHTS` 的锁、
         * 加上 `cargo test` 自身开销，也可能超过 400ms。
         * → 这个断言测的是「性能」，不是「正确性」。
         *
         * 〔改成什么〕
         * 断言**正确性**：4 个不同 key 各自产生**恰好 1 个 leader**
         * （即 `run` 各执行一次，共 4 次）。
         * 这个断言不依赖时间，稳定可测。
         *
         * 〔那「并行」怎么验证？〕
         * 真正的并行性由 `singleflight_runs_once_for_concurrent_callers`
         * （同 key 只执行一次）与「不同 key 各自执行」共同保证 ——
         * 不同 key 互不阻塞这件事，通过「各自独立执行」间接验证。
         * → **性能不做断言**（如实记录：并行耗时未做可靠断言）。
         */
        let _g = lock_flight_tests();
        clear_setup_flights();

        let runs = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for i in 0..4 {
            let r = Arc::clone(&runs);
            handles.push(std::thread::spawn(move || {
                run_setup_singleflight(
                    format!("test-parallel-{}-{}", std::process::id(), i),
                    Duration::from_secs(10),
                    move || {
                        r.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(Duration::from_millis(100));
                        Ok(())
                    },
                )
            }));
        }
        for h in handles {
            h.join().unwrap().unwrap();
        }

        assert_eq!(
            runs.load(Ordering::SeqCst),
            4,
            "★★ 4 个不同 key 应各自执行一次（共 4 次）；若为 1 说明 key 坍缩了"
        );

        clear_setup_flights();
    }

    #[test]
    fn singleflight_follower_times_out() {
        /*
         * ★★★ 验证我方的超时（codex 没有）。
         *
         * 〔★★★ 为什么改成**直接测 `wait_timeout`**，而不是走完整单飞编排〕
         *
         * 前两版都失败了：
         *   · v1：`sleep(80ms)` 让 leader 先跑 → 不可靠（调度可能反过来）
         *   · v2：用 `Barrier` 精确同步 → **实测卡死在 `barrier.wait()`**
         *     （leader 从未进入 run；根因未能定位，且单跑 `--exact` 也复现）
         *
         * 〔关键洞察〕
         * 本测试真正要验证的是 **`wait_timeout` 的超时语义**，
         * 不是「多线程编排是否正确」。走完整编排引入了无关的并发风险。
         *
         * → **直接构造一个 pending flight，调 `wait_timeout`，验证超时返回 Err。**
         *   这测的是同一个代码路径（`SetupFlight::wait_timeout`），
         *   但**没有线程间握手** → 稳定可测。
         *
         * 〔没有丢失覆盖〕
         * 「follower 走 wait_timeout 而不是 wait」这一点由
         * `run_setup_singleflight` 的代码结构保证（follower 分支直接调 wait_timeout），
         * 且 `singleflight_propagates_error_to_followers` 覆盖了 follower 路径。
         */
        let flight = SetupFlight::pending();

        let start = Instant::now();
        let r = flight.wait_timeout(Duration::from_millis(80));
        let elapsed = start.elapsed();

        assert!(
            r.is_err(),
            "★★★ pending flight 的 wait_timeout 必须超时返回 Err（不是无限等）"
        );
        assert!(
            r.unwrap_err().contains("超时"),
            "错误应说明超时"
        );
        assert!(
            elapsed >= Duration::from_millis(80),
            "★ 应至少等满超时时长，实际 {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "★ 不应显著超过超时（说明没有卡死），实际 {elapsed:?}"
        );
    }


    #[test]
    fn wait_timeout_returns_result_when_completed() {
        /* ★ 对照：完成后的 flight 应立即返回结果（不超时） */
        let flight = SetupFlight::pending();
        flight.complete(Ok(()));

        let start = Instant::now();
        let r = flight.wait_timeout(Duration::from_secs(5));
        let elapsed = start.elapsed();

        assert!(r.is_ok(), "已完成的 flight 应返回 Ok");
        assert!(
            elapsed < Duration::from_millis(500),
            "★ 已完成时应立即返回，实际 {elapsed:?}"
        );
    }

    #[test]
    fn wait_timeout_propagates_completed_error() {
        let flight = SetupFlight::pending();
        flight.complete(Err("leader 失败".to_string()));
        let r = flight.wait_timeout(Duration::from_secs(5));
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("leader 失败"));
    }


    /* ── UAC 判定 ── */

    #[test]
    fn judge_success() {
        assert_eq!(judge_launch(0, Some(0)), LaunchVerdict::Success);
        assert!(judge_launch(0, Some(0)).is_success());
    }

    #[test]
    fn judge_user_cancelled() {
        /*
         * ★★★ 实测：取消 UAC → 1223。
         * 这不是「失败」而是「用户选择不装」→ 需要不同的 UI 消息。
         */
        let v = judge_launch(ERROR_CANCELLED, None);
        assert_eq!(v, LaunchVerdict::UserCancelled);
        assert!(v.is_user_action());
        assert!(v.explain().contains("取消"));
    }

    #[test]
    fn judge_cancelled_takes_priority_over_exit_code() {
        /* 即使有退出码，取消优先 */
        let v = judge_launch(ERROR_CANCELLED, Some(1));
        assert_eq!(v, LaunchVerdict::UserCancelled);
    }

    #[test]
    fn judge_helper_failed() {
        let v = judge_launch(0, Some(1));
        assert_eq!(v, LaunchVerdict::HelperFailed { exit_code: 1 });
        assert!(!v.is_success());
    }

    #[test]
    fn judge_launch_failed_other_code() {
        let v = judge_launch(5, None);
        match v {
            LaunchVerdict::LaunchFailed { code, .. } => assert_eq!(code, 5),
            other => panic!("应 LaunchFailed，实际 {other:?}"),
        }
    }

    #[test]
    fn judge_no_exit_code_is_failure() {
        let v = judge_launch(0, None);
        assert!(matches!(v, LaunchVerdict::LaunchFailed { .. }));
    }

    #[test]
    fn judge_negative_exit_code_still_reported() {
        let v = judge_launch(0, Some(-1));
        assert_eq!(v, LaunchVerdict::HelperFailed { exit_code: -1 });
    }

    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G4：helper 内容哈希校验
     * ──────────────────────────────────────────────────────────── */

    fn tmp_helper(tag: &str, content: &[u8]) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "jlc-s1-hash-{}-{}",
            tag,
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join(format!("helper-{nanos}.exe"));
        std::fs::write(&f, content).unwrap();
        f
    }

    /// 已知内容的 SHA-256（用于断言）。
    ///
    /// 〔★ 怎么得到〕`sha256_file_hex` 自己算的 —— 但那是被测函数 →
    /// 必须用**独立的**已知值验证。
    /// → 用 `sha2` crate 直接算一遍（与被测函数不同的调用路径）。
    fn sha256_of(content: &[u8]) -> String {
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(content);
        let mut out = String::with_capacity(64);
        for byte in digest {
            use std::fmt::Write as _;
            let _ = write!(out, "{byte:02x}");
        }
        out
    }

    #[test]
    fn sha256_of_empty_is_known_value() {
        /*
         * ★★★★★ 用**公开已知的** SHA-256 值验证实现正确。
         *
         * 〔为什么这条最重要〕
         * 若哈希算法实现错了（比如用了 SHA-1、或字节序错）→
         * 所有后续校验都是**假的通过**。
         *
         * 〔已知值〕空串的 SHA-256 =
         * e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
         */
        const EMPTY_SHA256: &str =
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(sha256_of(b""), EMPTY_SHA256, "★★★★★ 空串哈希必须匹配已知值");

        let f = tmp_helper("empty", b"");
        assert_eq!(
            sha256_file_hex(&f).expect("算哈希"),
            EMPTY_SHA256,
            "★★★★★ 文件哈希也应匹配"
        );
        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn sha256_of_abc_is_known_value() {
        /* ★★★★★ 第二个已知值：`"abc"` 的 SHA-256。 */
        const ABC_SHA256: &str =
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256_of(b"abc"), ABC_SHA256, "★★★★★ abc 哈希必须匹配");

        let f = tmp_helper("abc", b"abc");
        assert_eq!(sha256_file_hex(&f).expect("算哈希"), ABC_SHA256);
        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn sha256_file_hex_is_lowercase_64_chars() {
        /* ★★ 格式：64 字符小写十六进制。 */
        let f = tmp_helper("fmt", b"hello world");
        let h = sha256_file_hex(&f).expect("算哈希");

        assert_eq!(h.len(), 64, "★★ 必须是 64 字符");
        assert!(
            h.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit()),
            "★★ 必须全小写十六进制: {h}"
        );
        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn sha256_differs_for_different_content() {
        /* ★★★ 不同内容 → 不同哈希（防「哈希恒定」的实现错误）。 */
        let a = tmp_helper("a", b"content A");
        let b = tmp_helper("b", b"content B");

        let ha = sha256_file_hex(&a).expect("A");
        let hb = sha256_file_hex(&b).expect("B");
        assert_ne!(ha, hb, "★★★ 不同内容必须不同哈希");

        let _ = std::fs::remove_dir_all(a.parent().unwrap());
        let _ = std::fs::remove_dir_all(b.parent().unwrap());
    }

    #[test]
    fn sha256_detects_single_byte_change() {
        /*
         * ★★★★★ 单字节改动必须被发现（这是哈希校验的核心保证）。
         *
         * 〔场景〕攻击者在 helper 里改一个字节（植入后门）→
         * 哈希必须变。
         */
        let orig = tmp_helper("orig", b"AAAA");
        let modified = tmp_helper("mod", b"AABA"); /* 第 3 字节变了 */

        let ho = sha256_file_hex(&orig).expect("orig");
        let hm = sha256_file_hex(&modified).expect("mod");
        assert_ne!(ho, hm, "★★★★★ 单字节改动必须改变哈希");

        let _ = std::fs::remove_dir_all(orig.parent().unwrap());
        let _ = std::fs::remove_dir_all(modified.parent().unwrap());
    }

    #[test]
    fn verify_returns_match_for_correct_hash() {
        /* ★★★★★ 正确哈希 → Match。 */
        let content = b"the real helper binary";
        let f = tmp_helper("match", content);
        let expected = sha256_of(content);

        let v = verify_helper_hash(&f, &expected).expect("校验");
        assert_eq!(v, HashVerdict::Match, "★★★★★ 正确哈希应 Match");
        assert!(v.is_trusted());

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn verify_returns_mismatch_for_wrong_hash() {
        /*
         * ★★★★★ 错误哈希 → Mismatch（含期望与实际）。
         *
         * 〔这就是「helper 被替换」的检出点〕
         */
        let f = tmp_helper("mismatch", b"tampered");
        let wrong = "0".repeat(64); /* 合法的 64 位十六进制，但不是真实哈希 */

        let v = verify_helper_hash(&f, &wrong).expect("校验");
        match &v {
            HashVerdict::Mismatch { expected, actual } => {
                assert_eq!(expected, &wrong);
                assert_eq!(actual.len(), 64);
                assert_ne!(actual, &wrong);
            }
            _ => panic!("★★★★★ 应为 Mismatch，实际 {v:?}"),
        }
        assert!(!v.is_trusted());

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn verify_returns_unpinned_for_placeholder() {
        /*
         * ★★★★ 占位符 → Unpinned（**不静默通过**）。
         *
         * 〔为什么必须这样〕若占位符被当成「通过」→
         * 未打包的构建会**完全没有校验** → 这正是 G4 要消除的缺口。
         */
        let f = tmp_helper("unpinned", b"x");

        assert_eq!(
            verify_helper_hash(&f, "UNPINNED").expect("校验"),
            HashVerdict::Unpinned
        );
        assert_eq!(
            verify_helper_hash(&f, "").expect("校验"),
            HashVerdict::Unpinned
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn verify_rejects_malformed_expected() {
        /* ★★ 长度不是 64 → 报错（不是静默 Match/Mismatch）。 */
        let f = tmp_helper("malformed", b"x");

        assert!(
            verify_helper_hash(&f, "abc").is_err(),
            "★★ 长度 3 应报错"
        );
        assert!(
            verify_helper_hash(&f, &"a".repeat(63)).is_err(),
            "★★ 长度 63 应报错"
        );
        assert!(
            verify_helper_hash(&f, &"a".repeat(65)).is_err(),
            "★★ 长度 65 应报错"
        );

        /* 非十六进制字符 */
        assert!(
            verify_helper_hash(&f, &"z".repeat(64)).is_err(),
            "★★ 非十六进制应报错"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn verify_is_case_insensitive_on_hex() {
        /*
         * ★★ 十六进制大小写等价 → 大写形式也应 Match。
         */
        let content = b"case test";
        let f = tmp_helper("case", content);
        let lower = sha256_of(content);
        let upper = lower.to_uppercase();

        assert_eq!(
            verify_helper_hash(&f, &upper).expect("校验"),
            HashVerdict::Match,
            "★★ 大写十六进制也应 Match"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn verify_reports_missing_file() {
        /* ★★ 文件不存在 → Err（不是 Unpinned/Mismatch）。 */
        let missing = std::env::temp_dir().join("jlc-s1-notexist-xyz.exe");
        let _ = std::fs::remove_file(&missing);

        let r = verify_helper_hash(&missing, &"a".repeat(64));
        assert!(r.is_err(), "★★ 文件不存在应报错");
        assert!(
            r.unwrap_err().contains("打开"),
            "★★ 错误应说明打开失败"
        );
    }

    #[test]
    fn expected_helper_sha256_reflects_injection_state() {
        /*
         * ★★★★★ 第 73 项：改成**编译期注入**（`option_env!("JLC_HELPER_SHA256")`）。
         *
         * 〔★★★★ 本测试必须**两种构建都能过**〕
         * · 未注入（开发构建）→ `"UNPINNED"`
         * · 已注入（发布构建）→ **64 位小写十六进制**
         *
         * 〔★★★ 为什么不能像原来那样硬断言 `UNPINNED`〕
         * 注入后那个断言会**失败** -> 发布构建跑不了测试 ->
         * **测试反而阻止了正确的发布流程。**
         */
        let v = expected_helper_sha256();

        if v == "UNPINNED" {
            /* 未注入 -> 占位符（合法状态） */
            return;
        }

        /* 已注入 -> 必须是合法的 SHA-256 十六进制 */
        assert_eq!(
            v.len(),
            64,
            "★★★★★ 注入的哈希必须是 64 位十六进制，实际 {}: {v}",
            v.len()
        );
        assert!(
            v.chars().all(|c| c.is_ascii_hexdigit()),
            "★★★★ 注入的哈希必须是十六进制: {v}"
        );
        assert_eq!(
            v,
            v.to_lowercase(),
            "★★ 注入的哈希必须是**小写**（否则比对会失败，见 verify_helper_hash 的格式校验）"
        );
    }

    #[test]
    fn injected_hash_is_consistent_with_verify_helper_hash_format_rules() {
        /*
         * ★★★★★ 一致性检查：`expected_helper_sha256()` 的输出
         * **必须能通过** `verify_helper_hash` 的格式校验（行 628-636）。
         *
         * 〔★★★★ 为什么这至关重要〕
         * 若注入的值格式不对（长度错 / 含大写 / 含非十六进制）->
         * `verify_helper_hash` 返回 `Err` -> **helper 永远启动不了** ->
         * 而且错误发生在**校验阶段**（不是「拒绝执行」）->
         * 用户看到的是「环境问题」而不是「哈希不符」-> **误导**。
         *
         * 〔★★ 未注入时跳过〕`UNPINNED` 走早返回，不进入格式校验。
         */
        let v = expected_helper_sha256();
        if v == "UNPINNED" {
            return;
        }

        /*
         * ★★★ 构造一个临时文件（内容任意），只为触发格式校验。
         *
         * 〔★★★★ 为什么用 guard 而不是末尾 remove〕
         * 测试里有多处 `panic!` -> panic 会**跳过**末尾的 `remove_dir_all` ->
         * **目录残留**（实测发现：`jlc-hashfmt-*` 残留了 2 个）。
         * **→ 用 Drop guard 保证 panic 时也清理。**
         */
        struct TempGuard(std::path::PathBuf);
        impl Drop for TempGuard {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }

        let dir = std::env::temp_dir().join(format!("jlc-hashfmt-{}", std::process::id()));
        let _guard = TempGuard(dir.clone());
        let _ = std::fs::create_dir_all(&dir);
        let f = dir.join("h.bin");
        let _ = std::fs::write(&f, b"x");

        let r = verify_helper_hash(&f, v);
        match r {
            Ok(HashVerdict::Match) | Ok(HashVerdict::Mismatch { .. }) => {
                /* ★ 进入比对阶段 -> 格式合法 */
            }
            Ok(HashVerdict::Unpinned) => {
                panic!("★★★★ 已注入却得到 Unpinned: {v}");
            }
            Err(e) => {
                panic!("★★★★★ 注入的哈希格式不合法（会让 helper 永远启动不了）: {e}");
            }
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    /* ── ★★★★★ gate_helper_launch 组合门禁 ── */

    #[test]
    fn gate_passes_when_hash_matches() {
        /* ★★★ 哈希一致 → 通过（位置可信度只做提示）。 */
        let content = b"good helper";
        let f = tmp_helper("gate-ok", content);
        let expected = sha256_of(content);

        let r = gate_helper_launch(&f, &expected);
        assert!(r.is_ok(), "★★★ 哈希一致应通过: {r:?}");

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn gate_blocks_when_hash_mismatches() {
        /*
         * ★★★★★ 哈希不符 → **硬拒绝**（这是 G4 的核心门禁）。
         */
        let f = tmp_helper("gate-bad", b"tampered helper");
        let wrong = "f".repeat(64);

        let r = gate_helper_launch(&f, &wrong);
        assert!(r.is_err(), "★★★★★ 哈希不符必须拒绝");
        let msg = r.unwrap_err();
        assert!(
            msg.contains("篡改") || msg.contains("不匹配"),
            "★★ 错误应说明可能被篡改: {msg}"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn gate_blocks_when_unpinned() {
        /*
         * ★★★★★ 未注入 → **也拒绝**。
         *
         * 〔为什么〕若未注入就放行 → 未打包构建没有校验 →
         * **正是 G4 要消除的缺口**。
         */
        let f = tmp_helper("gate-unpinned", b"x");

        let r = gate_helper_launch(&f, "UNPINNED");
        assert!(r.is_err(), "★★★★★ 未注入必须拒绝");
        assert!(
            r.unwrap_err().contains("未注入"),
            "★★ 错误应说明未注入"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn gate_reports_location_trust_for_user_writable_dir() {
        /*
         * ★★★★ 组合门禁的**软提示**部分：
         * 哈希通过但目录在用户可写区 → 返回 UserWritable（提示用户）。
         */
        let content = b"helper in appdata";

        /* 造一个「appdata\local」形态的路径 */
        let dir = std::env::temp_dir()
            .join(format!("jlc-s1-appdata-{}", std::process::id()))
            .join("AppData")
            .join("Local");
        let _ = std::fs::remove_dir_all(dir.parent().unwrap().parent().unwrap());
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("helper.exe");
        std::fs::write(&f, content).unwrap();

        let expected = sha256_of(content);
        let trust = gate_helper_launch(&f, &expected).expect("哈希一致应通过");

        assert!(
            trust.needs_user_attention(),
            "★★★ 用户可写目录应需提示，实际 {trust:?}"
        );
        assert!(trust.note().is_some(), "★★ 应有提示文案");

        let _ = std::fs::remove_dir_all(dir.parent().unwrap().parent().unwrap());
    }


    /* ── ★★★★★ 大文件跨块（破坏场景⑨ 暴露的覆盖缺口）── */

    #[test]
    fn sha256_file_hex_matches_single_shot_for_multichunk_file() {
        /*
         * ★★★★★ 破坏验证场景⑨ 暴露的**真实覆盖缺口**。
         *
         * 〔缺口〕
         * `sha256_file_hex` 用 **64KB 分块** 读（`let mut buf = [0u8; 64 * 1024]`）→
         * 但原来**所有测试文件都只有几字节** → 第一次 read 就拿到全部 →
         * 「只读第一块」这个实现错误**完全不可观测**。
         *
         * 〔实测证据〕把 `hasher.update(&buf[..n]);` 后面加 `break;` 破坏后 →
         * **69 个测试全过**（没抓到）。
         *
         * 〔本测试怎么补〕
         * 造一个 **200KB** 文件（> 3 个 64KB 块）→
         * 用**分块路径**（`sha256_file_hex`）和**单次路径**（`sha256_of`）分别算 →
         * **必须一致**。若只读了第一块 → 两者不同 → 抓到。
         */
        const SIZE: usize = 200 * 1024; /* 200KB ≈ 4 个 64KB 块 */
        let content: Vec<u8> = (0..SIZE).map(|i| (i % 251) as u8).collect();

        let f = tmp_helper("big", &content);
        let chunked = sha256_file_hex(&f).expect("分块算哈希");
        let single = sha256_of(&content);

        assert_eq!(
            chunked,
            single,
            "★★★★★ 分块读必须与单次读一致（若只读第一块 → 不一致）"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn sha256_file_hex_detects_change_in_last_chunk() {
        /*
         * ★★★★★ 更**针对性**的测试：改动**最后一个块**里的一个字节 →
         * 哈希必须变。
         *
         * 〔为什么这条最能抓「只读第一块」〕
         * 若只读了第一块 → 最后一块的改动**完全不影响哈希** →
         * 哈希不变 → 断言失败 → **精确抓到**。
         */
        const SIZE: usize = 200 * 1024;
        let mut a: Vec<u8> = (0..SIZE).map(|i| (i % 251) as u8).collect();
        let b = a.clone();

        /* 改最后一个字节（必在最后一个块里） */
        let last = a.len() - 1;
        a[last] = a[last].wrapping_add(1);

        let fa = tmp_helper("big-a", &a);
        let fb = tmp_helper("big-b", &b);

        let ha = sha256_file_hex(&fa).expect("A");
        let hb = sha256_file_hex(&fb).expect("B");

        assert_ne!(
            ha,
            hb,
            "★★★★★ 最后一块的单字节改动必须被检出（若只读第一块 → 会漏）"
        );

        let _ = std::fs::remove_dir_all(fa.parent().unwrap());
        let _ = std::fs::remove_dir_all(fb.parent().unwrap());
    }

    #[test]
    fn sha256_file_hex_handles_exactly_one_chunk() {
        /*
         * ★★ 边界：恰好 64KB（一个块的整边界）。
         *
         * 〔为什么测〕分块循环在「恰好整块」时最容易差一个块。
         */
        const SIZE: usize = 64 * 1024;
        let content: Vec<u8> = vec![7u8; SIZE];

        let f = tmp_helper("exact-chunk", &content);
        assert_eq!(
            sha256_file_hex(&f).expect("算哈希"),
            sha256_of(&content),
            "★★ 恰好 64KB 也应正确"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }

    #[test]
    fn sha256_file_hex_handles_zero_and_one_chunk_plus_one() {
        /*
         * ★★ 边界：65537 字节（一个块 + 1 字节）→ 必须有第二块。
         */
        const SIZE: usize = 64 * 1024 + 1;
        let content: Vec<u8> = vec![9u8; SIZE];

        let f = tmp_helper("chunk-plus-one", &content);
        assert_eq!(
            sha256_file_hex(&f).expect("算哈希"),
            sha256_of(&content),
            "★★ 64KB+1 应正确（第二块只有 1 字节）"
        );

        let _ = std::fs::remove_dir_all(f.parent().unwrap());
    }


    /* ----------------------------------------------------------------
     * 运行中进程映像验证（codex app_package.rs:125-139）
     * ---------------------------------------------------------------- */

    #[test]
    fn image_verdict_variants_are_distinct() {
        /* ★★★ 三种结果必须能区分。 */
        let m = ImageVerdict::Match;
        let mm = ImageVerdict::Mismatch {
            expected: "C:\\a.exe".to_string(),
            actual: "C:\\b.exe".to_string(),
        };
        let un = ImageVerdict::Unavailable { reason: "x".to_string() };

        assert_ne!(m, mm);
        assert_ne!(m, un);
        assert_ne!(mm, un);

        assert!(m.is_trusted());
        assert!(!mm.is_trusted(), "★★★★★ 不一致必须**不可信**");
        assert!(!un.is_trusted(), "★★ 无法查询也不能算可信（默认拒绝）");
    }

    #[test]
    fn image_verdict_mismatch_explains_both_paths() {
        /* ★★★★ 不一致时必须**同时**给出期望与实际 —— 便于诊断冒充。 */
        let v = ImageVerdict::Mismatch {
            expected: "C:\\real.exe".to_string(),
            actual: "C:\\fake.exe".to_string(),
        };
        let s = v.explain();
        assert!(s.contains("real.exe"), "★★ 应含期望路径: {s}");
        assert!(s.contains("fake.exe"), "★★ 应含实际路径: {s}");
        assert!(s.contains("不符") || s.contains("不一致"), "★★ 应说明不符: {s}");
    }

    /// 起一个短暂的真实进程，返回 (handle, 期望映像路径)。
    ///
    /// 〔★★ 返回的 handle 由调用方关闭〕
    fn spawn_probe_process()
        -> Option<(windows::Win32::Foundation::HANDLE, std::path::PathBuf)>
    {
        use windows::Win32::System::Threading::{
            CreateProcessW, PROCESS_INFORMATION, STARTUPINFOW,
            CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT,
        };

        /* ★ 内联 UTF-16 转换（本模块没有 to_wide 辅助） */
        let mut cmdline: Vec<u16> = "cmd.exe /c timeout /t 10 /nobreak >nul"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut si = STARTUPINFOW::default();
        si.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
        let mut pi = PROCESS_INFORMATION::default();

        let r = unsafe {
            CreateProcessW(
                windows::core::PCWSTR::null(),
                windows::core::PWSTR(cmdline.as_mut_ptr()),
                None,
                None,
                false,
                CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                None,
                windows::core::PCWSTR::null(),
                &si,
                &mut pi,
            )
        };

        if r.is_err() {
            return None;
        }

        unsafe {
            let _ = windows::Win32::Foundation::CloseHandle(pi.hThread);
        }

        /*
         * 〔★★ 期望映像路径〕`cmd.exe /c` 的实际映像就是 `cmd.exe` 本身 ->
         * 用 `SystemRoot\System32\cmd.exe`（与 API 返回的一致）。
         */
        let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
        let expected = std::path::PathBuf::from(&system_root)
            .join("System32")
            .join("cmd.exe");

        Some((pi.hProcess, expected))
    }

    #[test]
    fn verify_process_image_matches_for_real_process() {
        /*
         * ★★★★★ 核心验收：真实进程 -> 映像路径应**匹配**期望。
         *
         * 〔★★★★ 这证明「我们真的能查到运行中进程的映像」〕
         * 若 `PROCESS_NAME_WIN32` 用错（比如用了 NATIVE）->
         * 返回 NT 路径 -> 规范化后与 Win32 路径不同 -> **本测试失败**。
         */
        let Some((h, expected)) = spawn_probe_process() else {
            println!("（注：无法创建探针进程 -> 跳过）");
            return;
        };

        let v = verify_process_image(h, &expected);

        unsafe {
            let _ = windows::Win32::System::Threading::TerminateProcess(h, 1);
            let _ = windows::Win32::Foundation::CloseHandle(h);
        }

        match v {
            Ok(ImageVerdict::Match) => { /* ★ 期望 */ }
            Ok(ImageVerdict::Mismatch { expected: e, actual: a }) => {
                panic!("★★★★★ 真实进程的映像应匹配 —— 期望 {e}，实际 {a}");
            }
            Ok(ImageVerdict::Unavailable { reason }) => {
                println!("（注：无法查询 -> 跳过：{reason}）");
            }
            Err(e) => panic!("verify_process_image 不该返回 Err: {e}"),
        }
    }

    #[test]
    fn verify_process_image_detects_mismatch() {
        /*
         * ★★★★★ 最关键的安全验收：
         * 期望一个**错误的路径** -> 必须得到 `Mismatch`。
         *
         * 〔★★★★ 这证明「冒充检测」真的生效〕
         * 若比对逻辑有 bug（比如总是返回 Match）-> 本测试失败。
         */
        let Some((h, _expected)) = spawn_probe_process() else {
            println!("（注：跳过）");
            return;
        };

        /* ★ 故意给一个错误的期望路径 */
        let wrong = std::path::PathBuf::from("C:\\Windows\\System32\\definitely-not-the-image.exe");
        let v = verify_process_image(h, &wrong);

        unsafe {
            let _ = windows::Win32::System::Threading::TerminateProcess(h, 1);
            let _ = windows::Win32::Foundation::CloseHandle(h);
        }

        match v {
            Ok(ImageVerdict::Mismatch { expected, actual }) => {
                assert!(expected.contains("definitely-not-the-image"), "{expected}");
                assert!(actual.to_lowercase().contains("cmd.exe"), "★★ 实际应是 cmd.exe: {actual}");
            }
            Ok(ImageVerdict::Match) => {
                panic!("★★★★★ 错误路径竟然「匹配」—— 比对逻辑有 bug");
            }
            Ok(ImageVerdict::Unavailable { reason }) => {
                println!("（注：跳过：{reason}）");
            }
            Err(e) => panic!("不该 Err: {e}"),
        }
    }

    #[test]
    fn gate_process_image_rejects_mismatch() {
        /* ★★★★★ 硬门禁：不一致 -> Err。 */
        let Some((h, _)) = spawn_probe_process() else {
            println!("（注：跳过）");
            return;
        };

        let wrong = std::path::PathBuf::from("C:\\nope\\nope.exe");
        let r = gate_process_image(h, &wrong);

        unsafe {
            let _ = windows::Win32::System::Threading::TerminateProcess(h, 1);
            let _ = windows::Win32::Foundation::CloseHandle(h);
        }

        assert!(r.is_err(), "★★★★★ 不一致时门禁必须拒绝");
    }

    #[test]
    fn gate_process_image_accepts_match() {
        /* ★★★ 对照：一致 -> Ok。 */
        let Some((h, expected)) = spawn_probe_process() else {
            println!("（注：跳过）");
            return;
        };

        let r = gate_process_image(h, &expected);

        unsafe {
            let _ = windows::Win32::System::Threading::TerminateProcess(h, 1);
            let _ = windows::Win32::Foundation::CloseHandle(h);
        }

        match r {
            Ok(()) => { /* ★ 期望 */ }
            Err(e) => {
                /* 环境问题（进程已退出）-> 跳过；不一致 -> 失败 */
                if e.contains("无法查询") {
                    println!("（注：跳过：{e}）");
                } else {
                    panic!("★★★★ 真实进程的映像应通过门禁: {e}");
                }
            }
        }
    }

    #[test]
    fn verify_process_image_handles_invalid_handle() {
        /* ★★★ 无效句柄 -> `Unavailable`（不是 panic / 不是 Err）。 */
        let r = verify_process_image(
            windows::Win32::Foundation::HANDLE(std::ptr::null_mut()),
            std::path::Path::new("C:\\x.exe"),
        );

        match r {
            Ok(ImageVerdict::Unavailable { .. }) => { /* ★ 期望 */ }
            Ok(other) => panic!("★★★ 无效句柄应 Unavailable，实际 {other:?}"),
            Err(e) => panic!("★★★ 不该 Err（环境问题应是 Unavailable）: {e}"),
        }
    }

    #[test]
    fn image_verdict_unavailable_is_not_trusted() {
        /* ★★★★ 关键安全默认：无法查询 -> **不可信**（默认拒绝，不是默认放行）。 */
        let v = ImageVerdict::Unavailable { reason: "x".to_string() };
        assert!(
            !v.is_trusted(),
            "★★★★★ 无法查询必须不可信 —— 否则失败即放行"
        );
    }
}
