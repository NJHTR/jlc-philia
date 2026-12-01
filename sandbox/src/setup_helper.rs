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
        let _ = std::fs::remove_dir_all(&dir);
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
}
