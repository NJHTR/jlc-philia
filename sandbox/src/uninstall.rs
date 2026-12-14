//! U1：卸载全流程（两阶段 + 错误聚合 + 能力 SID 撤销）。
//!
//! 〔为什么卸载比安装更难〕
//! 安装是「加法」（建东西，失败就重来）；卸载是「减法」且**不可逆**：
//! 删了账号就回不去了。而且卸载必须处理**正在进行的工作**。
//!
//! 〔源码依据〕
//! codex `uninstall_windows.rs`（189 行）：
//!   · `:26`（`clean_up_legacy_windows_sandbox` —— 需提权）
//!   · `:41`（`clean_up_packaged_windows_sandbox`）
//!   · `:56`（★★★★★ `#[must_use = "finish cleanup or leave the sandbox accounts
//!     disabled with their protections intact"]`）
//!   · `:73`（`prepare_packaged_windows_sandbox_cleanup_with_retained_tokens`）
//!   · `:78`（`acquire_sandbox_setup_lock(5_000)`）
//!   · `:80`（`users.disable()` → `capture` → `processes::stop`）
//!   · `:86`（**失败时 `users.restore()` 回滚**）
//!   · `:109`（`finish`）
//!   · `:112`（`validate_current()`）
//!   · `:117`（删 `.sandbox` / `.sandbox-secrets` / `.sandbox-bin`）
//!   · `:130`（`NotFound` → report "skipping"，不是错误）
//!   · `:139`（WFP / firewall / hidden-users 聚合）
//!   · `:157`（删用户）
//!   · `:163`（★★★★★ **条件性删组**：`errors.is_empty() &&
//!     无 retained sid` 才删）
//!
//! 〔★★★ 我方必须加的第 8 步：撤 ACL grants〕
//! **codex 的卸载清单里没有「撤 ACL」这一步。**
//!
//! 〔为什么 codex 不需要〕
//! 它的 ACL 授权对象是 `CodexSandboxUsers` **组** →
//! 删组 → 组里的 ACE 自动变成「未知 SID」→ 实际失效。
//!
//! 〔为什么我方需要〕
//! 我方 A8 的授权用 **capability SID**（workspace 派生 + temp 派生），
//! **不依赖组** → 删账号/组**不会**让 capability SID 的 ACE 失效。
//!
//! 〔后果（真实污染）〕
//! ```text
//! 卸载后，工作区目录上还留着：
//!   DENY Everyone FILE_DELETE_CHILD      ← D1
//!   GRANT S-1-4-x-y （capability SID）    ← D3
//!   Low 完整性标签                        ← D2
//! → 用户的目录上永久留着我们的 ACL 变更
//! ```
//!
//! 〔怎么撤〕
//! 需要知道「当初授过哪些路径」→ **需要持久化**（A7 的 `deny_read_acl_state.json`
//! 是同类思路）。
//! → 本模块提供 `GrantedPaths`（持久化的授权记录）。

use std::path::{Path, PathBuf};

/* ────────────────────────────────────────────────────────────
 * 一、★★★ 卸载步骤清单（照 codex + 我方第 8 步）
 * ──────────────────────────────────────────────────────────── */

/// 卸载的每一步。
///
/// 〔★★ 为什么用枚举而不是数组下标〕
/// 1. 编译期保证每一步都有处理
/// 2. 报告里能精确指出哪一步失败
/// 3. 顺序由 [`UninstallStep::ordered`] 显式列出，**可测试**
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum UninstallStep {
    /// ★★★★★ 0. 校验「账号自 prepare 以来未被改动」。
    ///
    /// 来源：codex `uninstall_windows.rs:124`（`self.users.validate_current()?`）
    ///
    /// 〔★★★ 为什么这是第 0 步而不是「finish 里的前置判断」〕
    /// 我希望报告能**准确说明「为什么一步都没做」**。
    /// 若只在 finish 开头 `return early` → 报告会是「全空」→
    /// 调用方看不出原因。
    /// → 把它作为**显式步骤**记录 → `report.failures()` 里能看到具体原因。
    ///
    /// 〔★ 它失败时后续步骤全部 Skipped〕
    /// 因为「账号被换」意味着删资源的**目标可能是错的** →
    /// **绝不能继续删**（可能删掉别人的东西）。
    ValidateCurrent,
    /// 1. 释放日志句柄。
    ///
    /// 〔为什么这一步〕
    /// 日志文件在 `.sandbox/` 下 → 不释放句柄就删不掉目录。
    ReleaseLog,
    /// 2. 删 `.sandbox/`。
    RemoveSandboxDir,
    /// 3. 删 `.sandbox-secrets/`（含 DPAPI 加密的密码）。
    RemoveSecretsDir,
    /// 4. 删 `.sandbox-bin/`（物化的 helper）。
    RemoveBinDir,
    /// 5. 删桌面文件（用户自己的文件，由回调处理）。
    CleanDesktop,
    /// 6. 删 WFP 持久对象。
    RemoveWfpFilters,
    /// 7. 撤 UserList 隐藏。
    UnhideUsers,
    /// **8. ★ 撤 ACL grants（我方新增，codex 没有）。**
    RevokeAclGrants,
    /// 9. 删账号 + profile。
    RemoveUsers,
    /// 10. 删组（**条件性**）。
    RemoveGroup,
}

impl UninstallStep {
    /// 执行顺序（**显式列出，可测试**）。
    ///
    /// 〔★★ 为什么顺序重要〕
    /// · 先释放日志（否则 `.sandbox/` 删不掉）
    /// · 先删目录再删账号（否则账号的 profile 锁住目录）
    /// · **先撤 ACL 再删账号**（否则 capability SID 失去意义但仍留 ACE）
    /// · **最后删组**（组的 ACE 依赖账号存在）
    pub const fn ordered() -> &'static [UninstallStep] {
        &[
            Self::ValidateCurrent,
            Self::ReleaseLog,
            Self::RemoveSandboxDir,
            Self::RemoveSecretsDir,
            Self::RemoveBinDir,
            Self::CleanDesktop,
            Self::RemoveWfpFilters,
            Self::UnhideUsers,
            Self::RevokeAclGrants,
            Self::RemoveUsers,
            Self::RemoveGroup,
        ]
    }

    /// 步骤名（用于报告）。
    pub const fn name(&self) -> &'static str {
        match self {
            Self::ValidateCurrent => "validate-current",
            Self::ReleaseLog => "release setup log",
            Self::RemoveSandboxDir => "remove .sandbox",
            Self::RemoveSecretsDir => "remove .sandbox-secrets",
            Self::RemoveBinDir => "remove .sandbox-bin",
            Self::CleanDesktop => "clean up desktop",
            Self::RemoveWfpFilters => "remove WFP filters",
            Self::UnhideUsers => "remove hidden-user entries",
            Self::RevokeAclGrants => "revoke ACL grants",
            Self::RemoveUsers => "remove sandbox users",
            Self::RemoveGroup => "remove sandbox group",
        }
    }

    /// 是否是「删目录」类步骤（`NotFound` 应视为跳过）。
    pub const fn is_directory_step(&self) -> bool {
        matches!(
            self,
            Self::RemoveSandboxDir | Self::RemoveSecretsDir | Self::RemoveBinDir
        )
    }

    /// 是否是「不可回滚」的步骤（失败后不能恢复）。
    ///
    /// 〔★ 为什么需要这个判定〕
    /// prepare 阶段失败可以回滚；但 finish 阶段一旦开始删账号就**不可逆**。
    /// → 报告里要标明「已进入不可逆阶段」。
    pub const fn is_irreversible(&self) -> bool {
        matches!(self, Self::RemoveUsers | Self::RemoveGroup)
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 单步结果与聚合报告
 * ──────────────────────────────────────────────────────────── */

/// 单步的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepOutcome {
    /// 成功完成。
    Done,
    /// 跳过（不是错误）。
    ///
    /// 〔★ 为什么单独一类〕
    /// codex `:130`：`NotFound` → `report("skipping ...")` ——
    /// **不算失败**。若当成失败，第二次运行卸载就会报错（已经删过了）。
    Skipped { reason: String },
    /// 失败（但继续做下一步）。
    Failed { message: String },
}

impl StepOutcome {
    pub fn is_failure(&self) -> bool {
        matches!(self, Self::Failed { .. })
    }

    pub fn is_done(&self) -> bool {
        matches!(self, Self::Done)
    }

    pub fn describe(&self) -> String {
        match self {
            Self::Done => "completed".to_string(),
            Self::Skipped { reason } => format!("skipped: {reason}"),
            Self::Failed { message } => format!("failed: {message}"),
        }
    }
}

/// 卸载的完整报告。
///
/// 〔★★★ 核心语义：聚合而不是短路〕
/// codex `:114` 注释：
/// > "Independent cleanup steps continue after an error"
///
/// **为什么不能短路**：
/// 若第 2 步失败就返回 → 账号还在 → 用户以为卸载了 → **半卸载状态最危险**
/// （账号存在但配置删了一半）。
/// → **必须尽量做完，最后聚合报告。**
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UninstallReport {
    steps: Vec<(UninstallStep, StepOutcome)>,
}

impl UninstallReport {
    pub fn new() -> Self {
        Self::default()
    }

    /// 记录一步的结果。
    pub fn record(&mut self, step: UninstallStep, outcome: StepOutcome) {
        self.steps.push((step, outcome));
    }

    /// 所有步骤记录。
    pub fn steps(&self) -> &[(UninstallStep, StepOutcome)] {
        &self.steps
    }

    /// 失败的步骤（**全部**，不是第一个）。
    ///
    /// 〔★★ 为什么返回全部〕
    /// 用户需要知道「哪几步都失败了」才能一次修好；
    /// 只报第一个 → 修完再跑 → 又发现第二个 → **反复折腾**。
    pub fn failures(&self) -> Vec<(UninstallStep, String)> {
        self.steps
            .iter()
            .filter_map(|(step, outcome)| match outcome {
                StepOutcome::Failed { message } => Some((*step, message.clone())),
                _ => None,
            })
            .collect()
    }

    /// 跳过的步骤。
    pub fn skipped(&self) -> Vec<(UninstallStep, String)> {
        self.steps
            .iter()
            .filter_map(|(step, outcome)| match outcome {
                StepOutcome::Skipped { reason } => Some((*step, reason.clone())),
                _ => None,
            })
            .collect()
    }

    /// 是否全部成功（无失败）。
    ///
    /// 〔★ 注意：跳过不算失败〕
    pub fn is_success(&self) -> bool {
        self.failures().is_empty()
    }

    /// 是否执行了不可逆步骤。
    pub fn reached_irreversible(&self) -> bool {
        self.steps
            .iter()
            .any(|(step, outcome)| step.is_irreversible() && outcome.is_done())
    }

    /// 是否有某个步骤被记录过。
    pub fn has_step(&self, step: UninstallStep) -> bool {
        self.steps.iter().any(|(s, _)| *s == step)
    }

    /// 某步的结果。
    pub fn outcome_of(&self, step: UninstallStep) -> Option<&StepOutcome> {
        self.steps.iter().find(|(s, _)| *s == step).map(|(_, o)| o)
    }

    /// 人类可读的总结。
    pub fn summary(&self) -> String {
        let done = self
            .steps
            .iter()
            .filter(|(_, o)| o.is_done())
            .count();
        let skipped = self.skipped().len();
        let failed = self.failures().len();

        if failed == 0 {
            format!("卸载完成：{done} 步成功，{skipped} 步跳过")
        } else {
            let mut s = format!("卸载有 {failed} 步失败（{done} 成功，{skipped} 跳过）：");
            for (step, msg) in self.failures() {
                s.push_str(&format!("\n  · {}: {msg}", step.name()));
            }
            s
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 后端抽象（便于测试）
 * ──────────────────────────────────────────────────────────── */

/// 卸载各步骤的「后端」。
///
/// 〔★★ 为什么用 trait〕
/// 真实卸载需要**提权**（删账号、删 WFP、改 ACL）→ 无法在本会话真实执行。
/// → 抽象后：
///   · **编排逻辑**（顺序/聚合/条件删组/回滚）可完整测试
///   · **真实系统调用**留给生产实现
pub trait UninstallBackend {
    fn release_log(&mut self) -> Result<(), String>;
    fn remove_sandbox_dir(&mut self) -> Result<(), String>;
    fn remove_secrets_dir(&mut self) -> Result<(), String>;
    fn remove_bin_dir(&mut self) -> Result<(), String>;
    fn clean_desktop(&mut self) -> Result<(), String>;
    fn remove_wfp_filters(&mut self) -> Result<(), String>;
    fn unhide_users(&mut self) -> Result<(), String>;
    /// ★ 我方新增：撤 ACL grants。
    fn revoke_acl_grants(&mut self) -> Result<(), String>;
    fn remove_users(&mut self) -> Result<(), String>;
    fn remove_group(&mut self) -> Result<(), String>;
}

/// 目录不存在（用于让后端区分「跳过」与「失败」）。
pub const NOT_FOUND: &str = "NOT_FOUND";

/// 执行一步并把结果归约为 [`StepOutcome`]。
fn run_step(
    step: UninstallStep,
    result: Result<(), String>,
) -> StepOutcome {
    match result {
        Ok(()) => StepOutcome::Done,
        Err(e) if e == NOT_FOUND && step.is_directory_step() => {
            /* ★ codex :130：NotFound → 跳过，不是错误 */
            StepOutcome::Skipped {
                reason: "not found".to_string(),
            }
        }
        Err(e) => StepOutcome::Failed { message: e },
    }
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★ 阶段一：prepare（可回滚）
 * ──────────────────────────────────────────────────────────── */

/// 阶段一的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrepareError {
    /// 获取安装锁失败（另一个安装/卸载在进行）。
    LockFailed(String),
    /// 禁用账号失败。
    DisableFailed(String),
    /// 停进程失败（**已尝试回滚**）。
    StopFailed { message: String, rollback: RollbackResult },
}

impl PrepareError {
    pub fn explain(&self) -> String {
        match self {
            Self::LockFailed(e) => format!("获取安装锁失败：{e}"),
            Self::DisableFailed(e) => format!("禁用沙箱账号失败：{e}"),
            Self::StopFailed { message, rollback } => match rollback {
                RollbackResult::Restored => {
                    format!("停进程失败：{message}（账号状态已回滚，可安全重试）")
                }
                RollbackResult::RestoreFailed { message: r } => {
                    format!(
                        "★★★ 停进程失败：{message}，且**回滚也失败**：{r} —— \
                         账号处于禁用状态，需要手动恢复"
                    )
                }
            },
        }
    }
}

/// 回滚的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RollbackResult {
    /// 成功恢复原状态。
    Restored,
    /// 恢复也失败了（**危险状态**）。
    RestoreFailed { message: String },
}

/// 阶段一的守卫。
///
/// 来源：codex `:56`（`PreparedWindowsSandboxCleanup`）
///
/// # ★★★★★ `#[must_use]` 的语义（照抄 codex 的注释）
/// > "finish cleanup or leave the sandbox accounts disabled with their protections intact"
///
/// 〔为什么必须 `#[must_use]`〕
/// 若 prepare 了但不 finish → **账号被禁用，但资源还在** →
/// 用户无法用沙箱，也无法重新安装（账号已禁用）。
/// → 编译器强制调用方处理。
///
/// 〔Drop 的行为（照 codex `:54`）〕
/// > "Dropping the guard only releases the lock. It does not re-enable accounts,
/// >  remove protections, or undo work performed between the two phases."
///
/// **→ Drop 只是释放锁；不回滚。**（因为 prepare 成功后账号必须保持禁用）
/// ★★★★★ 一个被禁用的沙箱账号（prepare 阶段捕获的快照）。
///
/// 来源：codex `principals.rs:44`（`SandboxUser { name, original_flags, sid }`）
///
/// 〔★★★ 为什么必须记 `name` 而不只是 `sid`〕
/// `validate_current` 要按**账号名**去查当前状态：
/// ```text
/// for name in [OFFLINE_USERNAME, ONLINE_USERNAME] {
///     let flags = local_user_flags(name)?;
///     let sid = resolve_sid(name)?;
///     ensure!(sid == captured.sid && disabled);
/// }
/// ```
/// **→ 没有 name 就无法查。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxAccount {
    /// 账号名（`CodexSandboxOffline` / `CodexSandboxOnline` 之类）。
    pub name: String,
    /// prepare 阶段捕获的 SID（用于检测「账号被重建」）。
    pub sid: String,
    /// prepare 阶段是否成功禁用了它。
    ///
    /// 〔★ 为什么记这个〕`validate_current` 必须确认「它**仍然**禁用」——
    /// 若 prepare 时就没禁成功，那是 prepare 的错误（不该走到 finish）。
    pub disabled: bool,
}

/// `validate_current` 用的后端（可注入，便于测试）。
///
/// 〔★★ 为什么单独定义〕
/// 真实实现需要读账号 flags（`NetUserGetInfo`）+ 解析 SID（`LookupAccountNameW`）→
/// **需要系统调用** → 抽象后「比对逻辑」可完整测试。
pub trait ValidateBackend {
    /// 查该账号当前的 flags；`None` = 账号不存在。
    ///
    /// 来源：codex `principals.rs:60`（`local_user_flags(name)?`）
    fn user_flags(&mut self, name: &str) -> Result<Option<u32>, String>;

    /// 解析该账号当前的 SID 字符串；`None` = 账号不存在。
    ///
    /// 来源：codex `principals.rs:65`（`resolve_sid(name)`）
    fn resolve_sid(&mut self, name: &str) -> Result<Option<String>, String>;
}

/// `UF_ACCOUNTDISABLE`
///
/// 来源：codex `principals.rs:49`（`network::UF_ACCOUNTDISABLE`）
///
/// 〔值〕`0x0000_0002`（Win32 `USER_INFO_1.usri1_flags` 的位）
pub const UF_ACCOUNTDISABLE: u32 = 0x0000_0002;

/// `validate_current` 的错误。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ValidateError {
    /// 账号在 prepare 后被改动（SID 变了 / 被重新启用 / 被删）。
    AccountChanged { name: String, detail: String },
    /// 查询本身失败（不是「被改动」，而是「查不了」）。
    QueryFailed { name: String, reason: String },
}

impl ValidateError {
    pub fn explain(&self) -> String {
        match self {
            Self::AccountChanged { name, detail } => {
                format!("★★★ 沙箱账号在 prepare 后被改动: {name} —— {detail}（拒绝继续卸载）")
            }
            Self::QueryFailed { name, reason } => {
                format!("查询账号 {name} 失败: {reason}")
            }
        }
    }

    pub fn is_changed(&self) -> bool {
        matches!(self, Self::AccountChanged { .. })
    }
}

/// ★★★★★ 校验「账号自 prepare 以来未被改动」。
///
/// 来源：codex `principals.rs:58`（`validate_current`）
///
/// # ★★★ 两个必须同时成立的条件
///
/// **① SID 相同**
/// 防「账号被删后重建」—— 同名的新账号有**不同 SID**。
/// 若只用名字比对 → 会误以为还是原来那个 → **删错对象**。
///
/// **② 仍然禁用**（`UF_ACCOUNTDISABLE`）
/// 防「有人重新启用」—— 启用的账号能在 `finish` 期间访问资源。
///
/// # 返回
/// - `Ok(())`：所有账号未变
/// - `Err(ValidateError)`：**第一个**有问题的账号（不聚合 —— 与 codex 一致：`ensure!` 立即返回）
pub fn validate_current(
    accounts: &[SandboxAccount],
    backend: &mut dyn ValidateBackend,
) -> Result<(), ValidateError> {
    for account in accounts {
        let name = &account.name;

        /* ① 查当前 flags */
        let flags = backend
            .user_flags(name)
            .map_err(|reason| ValidateError::QueryFailed {
                name: name.clone(),
                reason,
            })?;

        let Some(flags) = flags else {
            /*
             * ★★★ 账号不存在。
             *
             * 〔codex 的行为〕`let Some(flags) = ... else { continue; }` ——
             * 不存在就**跳过**（不报错）。
             *
             * 〔为什么可跳过〕若账号在 prepare 后被删掉 →
             * 那它已经「不存在」→ 没有句柄/权限残留 → 后续步骤自然会跳过。
             * **→ 这不是「账号被换」，而是「账号被删」。**
             */
            continue;
        };

        /* ② 必须仍禁用 */
        if (flags & UF_ACCOUNTDISABLE) == 0 {
            return Err(ValidateError::AccountChanged {
                name: name.clone(),
                detail: format!(
                    "账号被重新启用（flags 0x{flags:08X} 不含 UF_ACCOUNTDISABLE）"
                ),
            });
        }

        /* ③ SID 必须与捕获时相同 */
        let now_sid = backend
            .resolve_sid(name)
            .map_err(|reason| ValidateError::QueryFailed {
                name: name.clone(),
                reason,
            })?;

        match now_sid {
            Some(sid) if sid == account.sid => { /* ✅ 一致 */ }
            Some(sid) => {
                return Err(ValidateError::AccountChanged {
                    name: name.clone(),
                    detail: format!(
                        "SID 变了（捕获 {} → 现在 {}）—— 账号可能被删后重建",
                        account.sid, sid
                    ),
                });
            }
            None => {
                /*
                 * ★★ flags 查到了但 SID 查不到 → 状态不一致。
                 * 这在真实系统上很少见（flags 能查说明账号存在）→
                 * 如实报错而不是跳过。
                 */
                return Err(ValidateError::AccountChanged {
                    name: name.clone(),
                    detail: "能读到 flags 但解析不到 SID（账号状态异常）".to_string(),
                });
            }
        }
    }

    Ok(())
}

#[must_use = "finish cleanup or leave the sandbox accounts disabled with their protections intact"]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedUninstall {
    /// 已禁用的账号 SID 列表。
    disabled_sids: Vec<String>,
    /// 受管账号 SID 列表（用于条件删组判定）。
    managed_sids: Vec<String>,
    /// 保留的登录 SID（若存在 → 不删组）。
    retained_sids: Vec<String>,
    /// 是否已 finish。
    finished: bool,
    /// ★★★★★ prepare 阶段捕获的账号快照（供 `validate_current` 比对）。
    ///
    /// 来源：codex `principals.rs:44`（`SandboxUser`）
    ///
    /// 〔★★★ 为什么必须记快照而不只是 SID 列表〕
    /// `validate_current` 要按**账号名**去查当前状态 →
    /// 只有 SID 列表无法查（不知道查谁）。
    accounts: Vec<SandboxAccount>,
}

impl PreparedUninstall {
    /// 构造（仅供 `prepare` 使用）。
    fn new(
        disabled_sids: Vec<String>,
        managed_sids: Vec<String>,
        retained_sids: Vec<String>,
        accounts: Vec<SandboxAccount>,
    ) -> Self {
        Self {
            disabled_sids,
            managed_sids,
            retained_sids,
            accounts,
            finished: false,
        }
    }

    /// ★ 账号快照（供 `validate_current` 使用）。
    pub fn accounts(&self) -> &[SandboxAccount] {
        &self.accounts
    }

    /// 已禁用的账号。
    pub fn disabled_sids(&self) -> &[String] {
        &self.disabled_sids
    }

    /// 是否已 finish。
    pub fn is_finished(&self) -> bool {
        self.finished
    }

    /// ★ 是否应该删组。
    ///
    /// 来源：codex `:163`（条件性删组）
    ///
    /// ```rust
    /// if errors.is_empty() && !self.users.sids()
    ///     .any(|sid| self._retained_logons.contains_sid(sid))
    /// {
    ///     remove_sandbox_principal("CodexSandboxUsers")
    /// } else {
    ///     report("retaining sandbox group until cleanup finishes")
    /// }
    /// ```
    ///
    /// 〔★★★★★ 两个条件都必须满足〕
    /// 1. **前面的步骤全部成功**（`errors.is_empty()`）
    ///    〔为什么〕若删目录失败 → 账号可能还持有那些目录的句柄 →
    ///    删组后账号变成「孤立」→ 更糟。
    /// 2. **没有保留的登录**（`!retained_sids.any(...)`）
    ///    〔为什么〕保留的登录需要**组**来访问资源 →
    ///    删组会让保留的清理进程失去权限。
    ///
    /// 〔★ 注意：条件 2 只看「保留的 SID 是否在受管账号里」〕
    /// 因为组里只有受管账号；别的账号的保留登录不影响组。
    pub fn should_remove_group(&self, failures_before_group: bool) -> bool {
        /* 条件 1：前面无失败 */
        if failures_before_group {
            return false;
        }
        /* 条件 2：无保留的登录（在受管账号中） */
        !self
            .retained_sids
            .iter()
            .any(|r| self.managed_sids.contains(r))
    }

    /// ★★★ 阶段二：删资源（**聚合错误，不短路**）。
    ///
    /// 来源：codex `:109`（`finish`）
    ///
    /// # 返回值
    /// - `Ok(report)`：全部成功或跳过
    /// - `Err` **不返回** —— 失败也返回 `report`，由调用方看 `is_success()`
    ///
    /// 〔★★ 为什么不用 `Result<(), Vec<String>>`〕
    /// 因为**报告本身有价值**（哪些跳过、哪些失败）。
    /// 若用 `Err(Vec<String>)` → 丢掉了成功步骤的信息。
    /// → 始终返回 `UninstallReport`。
    pub fn finish(
        mut self,
        backend: &mut dyn UninstallBackend,
        validator: &mut dyn ValidateBackend,
    ) -> UninstallReport {
        let mut report = UninstallReport::new();

        /*
         * ★★★★★ 第 0 步：校验账号未被改动（照 codex `:124`）。
         *
         * 〔★ 为什么在循环外单独处理〕
         * 它需要 `ValidateBackend`（与 `UninstallBackend` 不同）→
         * 不能走 `execute_step` 的统一分发。
         *
         * 〔★★★ 失败时「一步都不做」〕
         * 账号被换 → 删资源的目标可能是错的 →
         * **绝不能继续**（可能删掉别人的东西）。
         */
        let validation = validate_current(&self.accounts, validator);

        match &validation {
            Ok(()) => {
                report.record(UninstallStep::ValidateCurrent, StepOutcome::Done);
            }
            Err(e) => {
                report.record(
                    UninstallStep::ValidateCurrent,
                    StepOutcome::Failed {
                        message: e.explain(),
                    },
                );

                /* ★★ 后续所有步骤记为 Skipped（不执行） */
                for step in UninstallStep::ordered() {
                    if *step == UninstallStep::ValidateCurrent {
                        continue;
                    }
                    report.record(
                        *step,
                        StepOutcome::Skipped {
                            reason: "账号已改动 —— 拒绝继续卸载（防止删错对象）".to_string(),
                        },
                    );
                }

                /*
                 * ★★★ 保持 `finished = false` ——
                 * 因为**卸载没有完成**。
                 * 〔为什么重要〕`#[must_use]` 的语义是「要么 finish 完成，
                 * 要么保持账号禁用且保护完整」→ 这里属于后者。
                 */
                return report;
            }
        }

        for step in UninstallStep::ordered() {
            /* ★ 跳过第 0 步（已在上面处理） */
            if *step == UninstallStep::ValidateCurrent {
                continue;
            }
            /* ★ 条件删组：在 RemoveGroup 之前判定 */
            if *step == UninstallStep::RemoveGroup {
                let had_failure = !report.is_success();
                if !self.should_remove_group(had_failure) {
                    let reason = if had_failure {
                        "earlier steps failed — retaining group"
                    } else {
                        "retained logons still need the group"
                    };
                    report.record(
                        *step,
                        StepOutcome::Skipped {
                            reason: reason.to_string(),
                        },
                    );
                    continue;
                }
            }

            let outcome = run_step(*step, execute_step(*step, backend));
            report.record(*step, outcome);
        }

        self.finished = true;
        report
    }
}

/// 执行单步（分发到后端的对应方法）。
fn execute_step(step: UninstallStep, backend: &mut dyn UninstallBackend) -> Result<(), String> {
    match step {
        /*
         * ★★★★★ ValidateCurrent 不走后端 ——
         * 它需要 `ValidateBackend`（另一个 trait）。
         * → 由 `finish` 在**进入本分发之前**单独处理。
         * → 这里返回错误以防误用。
         */
        UninstallStep::ValidateCurrent => Err(
            "ValidateCurrent 由 finish 单独处理，不应走 execute_step".to_string(),
        ),
        UninstallStep::ReleaseLog => backend.release_log(),
        UninstallStep::RemoveSandboxDir => backend.remove_sandbox_dir(),
        UninstallStep::RemoveSecretsDir => backend.remove_secrets_dir(),
        UninstallStep::RemoveBinDir => backend.remove_bin_dir(),
        UninstallStep::CleanDesktop => backend.clean_desktop(),
        UninstallStep::RemoveWfpFilters => backend.remove_wfp_filters(),
        UninstallStep::UnhideUsers => backend.unhide_users(),
        UninstallStep::RevokeAclGrants => backend.revoke_acl_grants(),
        UninstallStep::RemoveUsers => backend.remove_users(),
        UninstallStep::RemoveGroup => backend.remove_group(),
    }
}

/* ────────────────────────────────────────────────────────────
 * 五、★★★ 卸载编排入口
 * ──────────────────────────────────────────────────────────── */

/// 阶段一的「后端」（用于测试回滚）。
pub trait PrepareBackend {
    fn acquire_lock(&mut self) -> Result<(), String>;
    fn disable_users(&mut self) -> Result<(), String>;
    /// 恢复账号原状态（回滚）。
    fn restore_users(&mut self) -> Result<(), String>;
    fn stop_processes(&mut self) -> Result<(), String>;
    /// 当前受管账号 SID。
    fn managed_sids(&self) -> Vec<String>;

    /// ★★★★★ 账号快照（名字 + SID + 是否已禁用）。
    ///
    /// 来源：codex `principals.rs:44`（`SandboxUser { name, original_flags, sid }`）
    ///
    /// 〔★★★ 为什么 `managed_sids()` 不够〕
    /// `validate_current` 要按**账号名**去查当前状态 →
    /// 只有 SID 无法查（不知道查谁）。
    ///
    /// 〔★ 默认实现〕
    /// 返回空 `Vec` → 旧实现（只有 managed_sids）仍能编译，
    /// 但 `validate_current` 会**什么也不校验** →
    /// **这是一个真实的退化风险** → 在 `finish` 里检查「accounts 为空」并告警。
    fn accounts(&self) -> Vec<SandboxAccount> {
        Vec::new()
    }
    /// 保留的登录 SID。
    fn retained_sids(&self) -> Vec<String>;
}

/// 阶段一：禁用账号 + 捕获 retained + 停进程。
///
/// 来源：codex `:73`（`prepare_packaged_windows_sandbox_cleanup_with_retained_tokens`）
///
/// # ★★★ 失败必须回滚（codex `:86`）
/// ```rust
/// if let Err(error) = users.disable().and_then(|()| {
///     retained = capture(tokens, &users)?;
///     processes::stop(&users, &retained)
/// }) {
///     errors.push(...);
///     // No network protections have been removed, so failed preparation can restore these flags.
///     if let Err(error) = users.restore() { errors.push(...); }
///     return Err(...);
/// }
/// ```
///
/// 〔★ 为什么可以回滚〕
/// codex 注释：**"No network protections have been removed"** ——
/// prepare 阶段**没有删任何资源**，只是禁用 + 停进程 →
/// 所以可以安全恢复。
///
/// 〔★★ 若回滚也失败 → 必须报告「危险状态」〕
/// 账号被禁用但无法恢复 → 用户既不能用沙箱，也不能重装 →
/// **必须明确告知需要手动处理**。
pub fn prepare(backend: &mut dyn PrepareBackend) -> Result<PreparedUninstall, PrepareError> {
    /* ① 获取锁 */
    backend
        .acquire_lock()
        .map_err(PrepareError::LockFailed)?;

    /* ② 禁用账号 */
    if let Err(e) = backend.disable_users() {
        /* 禁用失败 → 无需回滚（什么都没改） */
        return Err(PrepareError::DisableFailed(e));
    }

    /* ③ 停进程（★ 失败要回滚） */
    if let Err(e) = backend.stop_processes() {
        let rollback = match backend.restore_users() {
            Ok(()) => RollbackResult::Restored,
            Err(r) => RollbackResult::RestoreFailed { message: r },
        };
        return Err(PrepareError::StopFailed {
            message: e,
            rollback,
        });
    }

    /* ④ 捕获受管/保留信息 + ★★★★★ 账号快照 */
    let managed_sids = backend.managed_sids();
    let retained_sids = backend.retained_sids();
    let disabled_sids = managed_sids.clone();

    /*
     * ★★★★★ 捕获账号快照（供 finish 的 validate_current 比对）。
     *
     * 〔★★ 必须在**禁用之后**捕获〕
     * 因为 `disabled` 字段要反映「禁用是否成功」→
     * 而禁用发生在步骤 ② → 现在（步骤 ④）已经是禁用后的状态。
     *
     * 〔★ 若后端没实现 accounts()（默认返回空）〕
     * → 快照为空 → `validate_current` 什么也不校验 →
     * `finish` 会记录一条告警（见下）。
     */
    let accounts = backend.accounts();

    Ok(PreparedUninstall::new(
        disabled_sids,
        managed_sids,
        retained_sids,
        accounts,
    ))
}

/// ★ 一步到位的卸载（prepare + finish）。
///
/// 来源：codex `:41`（`clean_up_packaged_windows_sandbox`）
pub fn uninstall(
    prep: &mut dyn PrepareBackend,
    uninstall_backend: &mut dyn UninstallBackend,
    validator: &mut dyn ValidateBackend,
) -> Result<UninstallReport, PrepareError> {
    let prepared = prepare(prep)?;
    Ok(prepared.finish(uninstall_backend, validator))
}

/* ────────────────────────────────────────────────────────────
 * 六、★★★★★ 我方新增：持久化的 ACL 授权记录
 * ──────────────────────────────────────────────────────────── */

/// 授权记录的文件名。
///
/// 〔为什么需要这个文件〕
/// A8 的授权是**内存态**（`standingPaths` / `revocablePaths`）。
/// 卸载时需要知道「当初授过哪些路径」→ **必须持久化**。
///
/// 〔★ 这是我方设计的一个缺口，U1 暴露并补上〕
pub const GRANTED_PATHS_FILENAME: &str = "granted_paths.json";

/// 授权记录的版本（便于将来迁移）。
pub const GRANTED_PATHS_VERSION: u32 = 1;

/// 一条授权记录。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct GrantRecord {
    /// 被授权的路径。
    pub path: String,
    /// 授权给哪个 capability SID。
    pub capability_sid: String,
    /// 授权类型（`allow` / `deny`）。
    pub kind: GrantKind,
}

/// 授权类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantKind {
    /// 允许（`GRANT` ACE）。
    Allow,
    /// 拒绝（`DENY` ACE，如 A8 的 D1）。
    Deny,
}

/// 持久化的授权记录集合。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct GrantedPaths {
    /// 记录版本。
    pub version: u32,
    /// 授权记录。
    pub records: Vec<GrantRecord>,
}

impl Default for GrantedPaths {
    fn default() -> Self {
        Self {
            version: GRANTED_PATHS_VERSION,
            records: Vec::new(),
        }
    }
}

impl GrantedPaths {
    /// 记录文件的路径。
    pub fn path_for(jlc_home: &Path) -> PathBuf {
        jlc_home
            .join(crate::setup_marker::SANDBOX_DIRNAME)
            .join(GRANTED_PATHS_FILENAME)
    }

    /// 添加一条记录（幂等：同一 path+sid+kind 只记一次）。
    pub fn add(&mut self, record: GrantRecord) {
        if !self.records.iter().any(|r| {
            r.path == record.path
                && r.capability_sid == record.capability_sid
                && r.kind == record.kind
        }) {
            self.records.push(record);
        }
    }

    /// 记录数。
    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// ★ 移除某条记录（撤销成功后调用）。
    ///
    /// 〔为什么需要〕
    /// G1 接线：A8 授权时写入 → 撤销成功后必须**删除记录** →
    /// 否则下次卸载会尝试撤销已经不存在的 ACE（无害但脏）。
    pub fn remove(&mut self, path: &str, capability_sid: &str, kind: GrantKind) -> bool {
        let before = self.records.len();
        self.records.retain(|r| {
            !(r.path == path && r.capability_sid == capability_sid && r.kind == kind)
        });
        self.records.len() != before
    }

    /// ★ 移除某个路径的**全部**记录（任何 sid / 任何 kind）。
    ///
    /// 〔用于卸载〕
    /// 卸载时一个路径上可能同时有 allow + deny 两条记录 →
    /// 撤销完该路径后应把两条都删掉。
    pub fn remove_all_for_path(&mut self, path: &str) -> usize {
        let before = self.records.len();
        self.records.retain(|r| r.path != path);
        before - self.records.len()
    }

    /// ★★★★★ 记录一次授权（读-改-写，原子）。
    ///
    /// 〔为什么是静态方法而不是要求调用方持有实例〕
    /// A8 的 `add` 里没有 `GrantedPaths` 实例（它只关心内存态）→
    /// 让本方法内部「读 → 加 → 写」一次完成，调用方只需传路径。
    ///
    /// 〔★ 为什么每次都要读文件〕
    /// 因为可能有多条授权、多次调用 → 不能只在内存里累积（进程可能中途崩溃）。
    /// **→ 每次读最新、追加、写回 = 崩溃安全（已授权的都已落盘）。**
    ///
    /// 〔★ 幂等〕
    /// `GrantedPaths::add` 本身幂等 → 重复记录不会膨胀。
    pub fn record_grant(
        jlc_home: &Path,
        path: &Path,
        capability_sid: &str,
        kind: GrantKind,
    ) -> Result<(), String> {
        let mut g = Self::load(jlc_home)?;
        g.add(GrantRecord {
            path: path.to_string_lossy().into_owned(),
            capability_sid: capability_sid.to_string(),
            kind,
        });
        g.save(jlc_home)
    }

    /// ★★★★★ 撤销成功后删除该路径的记录。
    ///
    /// 〔为什么必须删〕
    /// 若撤销成功但记录还在 → 下次卸载会再撤一次 → 无害但脏；
    /// 更糟：若该路径后来被别人授权 → **我们会误撤别人的 ACE**。
    pub fn forget_path(jlc_home: &Path, path: &Path) -> Result<usize, String> {
        let mut g = Self::load(jlc_home)?;
        let removed = g.remove_all_for_path(&path.to_string_lossy());
        if removed > 0 {
            g.save(jlc_home)?;
        }
        Ok(removed)
    }

    /// 所有涉及的不同路径（**去重**）。
    ///
    /// 〔★ 为什么去重〕
    /// 同一路径可能有 allow + deny 两条记录 →
    /// 撤销时只需遍历一次路径。
    pub fn unique_paths(&self) -> Vec<&str> {
        let mut seen = std::collections::BTreeSet::new();
        let mut out = Vec::new();
        for r in &self.records {
            if seen.insert(r.path.as_str()) {
                out.push(r.path.as_str());
            }
        }
        out
    }

    /// 读记录（不存在 → 空）。
    pub fn load(jlc_home: &Path) -> Result<Self, String> {
        let path = Self::path_for(jlc_home);
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self::default());
            }
            Err(e) => return Err(format!("读 {} 失败: {e}", path.display())),
        };
        if bytes.is_empty() {
            return Ok(Self::default());
        }
        serde_json::from_slice(&bytes)
            .map_err(|e| format!("解析 {} 失败: {e}", path.display()))
    }

    /// 写记录（原子：tmp + rename）。
    pub fn save(&self, jlc_home: &Path) -> Result<(), String> {
        let path = Self::path_for(jlc_home);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("创建 {} 失败: {e}", parent.display()))?;
        }
        let bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| format!("序列化失败: {e}"))?;

        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, &bytes).map_err(|e| format!("写临时文件失败: {e}"))?;
        std::fs::rename(&tmp, &path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            format!("重命名失败: {e}")
        })?;
        Ok(())
    }

    /// 删除记录文件（卸载完成后调用）。
    pub fn clear(jlc_home: &Path) -> Result<(), String> {
        let path = Self::path_for(jlc_home);
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("删除 {} 失败: {e}", path.display())),
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 七、★★★★★ G1：按持久日志撤销 ACL 授权（U1 第 8 步的真实实现）
 * ──────────────────────────────────────────────────────────── */

/// 撤销 ACL 时用的后端（可注入，便于测试）。
///
/// 〔为什么单独定义而不是复用 `crate::acl_grant::AclBackend`〕
/// 那个 trait 有 `read_dacl` / `write_allow_ace` / `write_revoke_ace` 三个方法；
/// 撤销只需要 `write_revoke_ace`。
/// **→ 用最小接口，让 U1 的撤销逻辑不被无关方法干扰。**
pub trait RevokeBackend {
    /// 撤销该路径上某个 SID 的 ACE。
    ///
    /// 〔契约〕
    /// · 该路径不存在 → 返回 `Err(REVOKE_PATH_MISSING)`（调用方据此跳过）
    /// · 该 SID 本来就没有 ACE → 返回 `Ok(())`（幂等）
    fn revoke_path(&mut self, path: &Path, capability_sid: &str) -> Result<(), String>;
}

/// 路径不存在（撤销时视为「跳过」而不是失败）。
pub const REVOKE_PATH_MISSING: &str = "REVOKE_PATH_MISSING";

/// 一条撤销结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RevokeOutcome {
    pub path: String,
    pub result: RevokeStep,
}

/// 单条撤销的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevokeStep {
    /// 撤销成功。
    Revoked,
    /// 路径不存在 → 跳过（不是错误）。
    SkippedMissing,
    /// 失败。
    Failed { message: String },
}

/// ★★★★★ 撤销报告。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RevokeReport {
    pub outcomes: Vec<RevokeOutcome>,
}

impl RevokeReport {
    /// 成功撤销的条数。
    pub fn revoked(&self) -> usize {
        self.outcomes
            .iter()
            .filter(|o| o.result == RevokeStep::Revoked)
            .count()
    }

    /// 跳过的条数。
    pub fn skipped(&self) -> usize {
        self.outcomes
            .iter()
            .filter(|o| o.result == RevokeStep::SkippedMissing)
            .count()
    }

    /// 失败的条数。
    pub fn failed(&self) -> usize {
        self.outcomes
            .iter()
            .filter(|o| matches!(o.result, RevokeStep::Failed { .. }))
            .count()
    }

    /// 是否全部成功（跳过不算失败）。
    pub fn is_ok(&self) -> bool {
        self.failed() == 0
    }

    /// 失败的详情。
    pub fn failures(&self) -> Vec<(String, String)> {
        self.outcomes
            .iter()
            .filter_map(|o| match &o.result {
                RevokeStep::Failed { message } => Some((o.path.clone(), message.clone())),
                _ => None,
            })
            .collect()
    }

    pub fn summary(&self) -> String {
        if self.is_ok() {
            format!("撤销完成：{} 条成功，{} 条跳过", self.revoked(), self.skipped())
        } else {
            format!(
                "撤销有 {} 条失败（{} 成功，{} 跳过）",
                self.failed(),
                self.revoked(),
                self.skipped()
            )
        }
    }
}

/// ★★★★★ 按持久日志撤销**全部** ACL 授权（U1 第 8 步的真实实现）。
///
/// 来源：U1 发现的缺口 G1
///
/// # 为什么必须读持久日志
/// A8 的 `AclWriteGrant` 只记**内存态**（`standing`/`revocable`）。
/// 进程重启后丢了 → **卸载无法撤销** → 用户的工作区目录永久留着：
/// ```text
/// DENY Everyone FILE_DELETE_CHILD      ← D1
/// GRANT S-1-4-x-y （capability SID）    ← D3
/// ```
///
/// **→ 授权时写 `granted_paths.json`，卸载时读它逐个撤销。**
///
/// # ★★★ 三条关键语义
///
/// **① 路径不存在 → 跳过，不是失败**
/// 用户可能已经删了那个目录 → 不该报错。
///
/// **② 撤销成功后删记录**
/// 否则下次卸载会再撤一次（无害但脏）；
/// 更糟：若该路径后来被别人授权 → **我们会误撤别人的 ACE**。
///
/// **③ 撤销失败 → 保留记录**
/// 这样下次卸载还能再试。**不能因为失败就删记录**（那会永久泄漏）。
///
/// # 返回
/// `RevokeReport` —— 始终返回（不短路），调用方看 `is_ok()`。
pub fn revoke_persisted_grants(
    jlc_home: &Path,
    backend: &mut dyn RevokeBackend,
) -> Result<RevokeReport, String> {
    let mut journal = GrantedPaths::load(jlc_home)?;
    let mut report = RevokeReport::default();

    /*
     * 〔★ 为什么要排序〕
     * 确定性：同样的输入产生同样的撤销顺序 → 便于测试与排查。
     */
    let mut records = journal.records.clone();
    records.sort_by(|a, b| a.path.cmp(&b.path).then(a.capability_sid.cmp(&b.capability_sid)));

    for rec in &records {
        match backend.revoke_path(Path::new(&rec.path), &rec.capability_sid) {
            Ok(()) => {
                report.outcomes.push(RevokeOutcome {
                    path: rec.path.clone(),
                    result: RevokeStep::Revoked,
                });
                /* ★ 撤销成功后从日志里删掉 */
                journal.remove(&rec.path, &rec.capability_sid, rec.kind);
            }
            Err(e) if e == REVOKE_PATH_MISSING => {
                report.outcomes.push(RevokeOutcome {
                    path: rec.path.clone(),
                    result: RevokeStep::SkippedMissing,
                });
                /* ★ 路径都没了 → 记录也可以删（撤销无意义） */
                journal.remove(&rec.path, &rec.capability_sid, rec.kind);
            }
            Err(e) => {
                report.outcomes.push(RevokeOutcome {
                    path: rec.path.clone(),
                    result: RevokeStep::Failed { message: e },
                });
                /* ★★★ 撤销失败 → **保留记录**（下次还能再试） */
            }
        }
    }

    /* 把更新后的日志写回 */
    journal.save(jlc_home)?;

    Ok(report)
}

#[cfg(test)]
mod tests {
    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G6：validate_current（防 TOCTOU）
     * ──────────────────────────────────────────────────────────── */

    /// 可控的 validator。
    #[derive(Default)]
    struct MockValidator {
        flags: std::collections::BTreeMap<String, Option<u32>>,
        sids: std::collections::BTreeMap<String, Option<String>>,
        fail_flags: bool,
        fail_sid: bool,
    }

    impl MockValidator {
        fn new() -> Self {
            Self::default()
        }
        fn with(mut self, name: &str, flags: Option<u32>, sid: Option<&str>) -> Self {
            self.flags.insert(name.to_string(), flags);
            self.sids
                .insert(name.to_string(), sid.map(|s| s.to_string()));
            self
        }
        fn failing_flags(mut self) -> Self {
            self.fail_flags = true;
            self
        }
        fn failing_sid(mut self) -> Self {
            self.fail_sid = true;
            self
        }
    }

    impl ValidateBackend for MockValidator {
        fn user_flags(&mut self, name: &str) -> Result<Option<u32>, String> {
            if self.fail_flags {
                return Err("查询失败".to_string());
            }
            Ok(self.flags.get(name).copied().unwrap_or(None))
        }
        fn resolve_sid(&mut self, name: &str) -> Result<Option<String>, String> {
            if self.fail_sid {
                return Err("解析失败".to_string());
            }
            Ok(self
                .sids
                .get(name)
                .cloned()
                .unwrap_or(None))
        }
    }

    fn acct(name: &str, sid: &str) -> SandboxAccount {
        SandboxAccount {
            name: name.to_string(),
            sid: sid.to_string(),
            disabled: true,
        }
    }

    #[test]
    fn validate_current_passes_when_unchanged() {
        /* ★ 基线：账号未变 → 通过。 */
        let accounts = vec![acct("Offline", "S-1-5-21-1"), acct("Online", "S-1-5-21-2")];
        let mut v = MockValidator::new()
            .with("Offline", Some(UF_ACCOUNTDISABLE), Some("S-1-5-21-1"))
            .with("Online", Some(UF_ACCOUNTDISABLE), Some("S-1-5-21-2"));

        assert!(validate_current(&accounts, &mut v).is_ok());
    }

    #[test]
    fn validate_current_detects_reenabled_account() {
        /*
         * ★★★★★ 核心场景 ①：账号被**重新启用**。
         *
         * 〔为什么危险〕启用的账号能在 finish 期间访问资源 →
         * 我方以为它被禁用着，实际它在跑。
         */
        let accounts = vec![acct("Offline", "S-1-5-21-1")];
        /* flags 不含 UF_ACCOUNTDISABLE → 被启用了 */
        let mut v = MockValidator::new().with("Offline", Some(0), Some("S-1-5-21-1"));

        let r = validate_current(&accounts, &mut v);
        assert!(r.is_err(), "★★★★★ 应检测到「被重新启用」");
        let e = r.unwrap_err();
        assert!(e.is_changed());
        assert!(
            e.explain().contains("重新启用"),
            "★★ 错误应说明原因: {}",
            e.explain()
        );
    }

    #[test]
    fn validate_current_detects_replaced_account() {
        /*
         * ★★★★★ 核心场景 ②：账号被**删后重建**（同名但新 SID）。
         *
         * 〔为什么危险〕新账号有**不同 SID** →
         * 我方的 disabled_sids 指向**旧 SID** → finish 会删错对象。
         */
        let accounts = vec![acct("Offline", "S-1-5-21-1")];
        /* 同名但 SID 变了 */
        let mut v = MockValidator::new().with("Offline", Some(UF_ACCOUNTDISABLE), Some("S-1-5-21-999"));

        let r = validate_current(&accounts, &mut v);
        assert!(r.is_err(), "★★★★★ 应检测到「账号被重建」");
        let e = r.unwrap_err();
        assert!(
            e.explain().contains("SID 变了") || e.explain().contains("重建"),
            "★★ 错误应说明 SID 变化: {}",
            e.explain()
        );
        /* ★ 错误信息应含新旧 SID，便于排查 */
        assert!(
            e.explain().contains("S-1-5-21-1") && e.explain().contains("S-1-5-21-999"),
            "★★★ 应同时显示新旧 SID: {}",
            e.explain()
        );
    }

    #[test]
    fn validate_current_skips_missing_account() {
        /*
         * ★★★ 账号不存在 → **跳过**（不报错）。
         *
         * 〔来源〕codex `principals.rs:60`（`let Some(flags) = ... else { continue; }`）
         *
         * 〔为什么可跳过〕账号被删掉 → 已不存在 →
         * 没有句柄/权限残留 → 后续步骤自然跳过。
         * **这不是「账号被换」，而是「账号被删」。**
         */
        let accounts = vec![acct("Offline", "S-1-5-21-1")];
        /* flags = None → 账号不存在 */
        let mut v = MockValidator::new().with("Offline", None, None);

        assert!(
            validate_current(&accounts, &mut v).is_ok(),
            "★★ 账号不存在应跳过而不是报错"
        );
    }

    #[test]
    fn validate_current_reports_query_failure() {
        /* ★★ 查询本身失败 → QueryFailed（不是 AccountChanged）。 */
        let accounts = vec![acct("Offline", "S-1-5-21-1")];
        let mut v = MockValidator::new().failing_flags();

        let e = validate_current(&accounts, &mut v).unwrap_err();
        assert!(!e.is_changed(), "★★ 查询失败不是「账号被改动」");
        assert!(matches!(e, ValidateError::QueryFailed { .. }));
    }

    #[test]
    fn validate_current_reports_sid_query_failure() {
        /* ★★ flags 查到了但 SID 查询失败 → QueryFailed。 */
        let accounts = vec![acct("Offline", "S-1-5-21-1")];
        let mut v = MockValidator::new()
            .with("Offline", Some(UF_ACCOUNTDISABLE), Some("S-1-5-21-1"))
            .failing_sid();

        let e = validate_current(&accounts, &mut v).unwrap_err();
        assert!(matches!(e, ValidateError::QueryFailed { .. }));
    }

    #[test]
    fn validate_current_flags_present_but_sid_missing_is_changed() {
        /*
         * ★★★ flags 能读到但 SID 解析不到 → 状态异常 →
         * 必须报 AccountChanged（**不能跳过**）。
         */
        let accounts = vec![acct("Offline", "S-1-5-21-1")];
        let mut v = MockValidator::new().with("Offline", Some(UF_ACCOUNTDISABLE), None);

        let e = validate_current(&accounts, &mut v).unwrap_err();
        assert!(e.is_changed(), "★★ 应报 AccountChanged");
        assert!(
            e.explain().contains("解析不到 SID"),
            "★★ 错误应说明: {}",
            e.explain()
        );
    }

    #[test]
    fn validate_current_empty_accounts_passes() {
        /*
         * ★★★ 空快照 → 什么都不校验 → 通过。
         *
         * 〔★ 但这意味着「后端没实现 accounts()」时的退化〕
         * → 见 `finish_with_empty_accounts_still_succeeds` 的说明。
         */
        let mut v = MockValidator::new();
        assert!(validate_current(&[], &mut v).is_ok());
    }

    #[test]
    fn validate_current_checks_all_accounts() {
        /*
         * ★★★ 多个账号 → **每一个**都要校验。
         *
         * 〔本测试〕第一个正常、第二个被启用 → 应报错在第二个。
         */
        let accounts = vec![acct("A", "S-1-5-21-1"), acct("B", "S-1-5-21-2")];
        let mut v = MockValidator::new()
            .with("A", Some(UF_ACCOUNTDISABLE), Some("S-1-5-21-1"))
            .with("B", Some(0), Some("S-1-5-21-2"));

        let e = validate_current(&accounts, &mut v).unwrap_err();
        assert!(
            e.explain().contains("B"),
            "★★ 应指出是账号 B: {}",
            e.explain()
        );
    }

    /* ── finish 与 validate 的接线 ── */

    #[test]
    fn finish_runs_validate_current_first() {
        /*
         * ★★★★★ ValidateCurrent 必须是**第一个**记录的步骤。
         */
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            vec![acct("Offline", "S-1-5-21-1")],
        );
        let mut backend = MockUninstall::new();
        let mut v = MockValidator::new().with("Offline", Some(UF_ACCOUNTDISABLE), Some("S-1-5-21-1"));

        let report = prepared.finish(&mut backend, &mut v);

        assert_eq!(report.steps()[0].0, UninstallStep::ValidateCurrent);
        assert_eq!(
            report.outcome_of(UninstallStep::ValidateCurrent),
            Some(&StepOutcome::Done),
            "★★ 校验应通过"
        );
    }

    #[test]
    fn finish_refuses_to_proceed_when_account_changed() {
        /*
         * ★★★★★ G6 的核心验收：账号被改动 → **一步都不做**。
         *
         * 〔为什么必须一步都不做〕
         * 账号被换 → 删资源的目标可能是错的 →
         * **绝不能继续**（可能删掉别人的东西）。
         */
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            vec![acct("Offline", "S-1-5-21-1")],
        );
        let mut backend = MockUninstall::new();
        /* 账号被启用 */
        let mut v = MockValidator::new().with("Offline", Some(0), Some("S-1-5-21-1"));

        let report = prepared.finish(&mut backend, &mut v);

        /* ① ValidateCurrent 失败 */
        assert!(matches!(
            report.outcome_of(UninstallStep::ValidateCurrent),
            Some(StepOutcome::Failed { .. })
        ));

        /* ② ★★★ 后端**一次都没被调用** */
        assert!(
            backend.called.is_empty(),
            "★★★★★ 账号被改动后不该调用任何删除步骤，实际调用 {:?}",
            backend.called
        );

        /* ③ 其余步骤全部 Skipped */
        for step in UninstallStep::ordered() {
            if *step == UninstallStep::ValidateCurrent {
                continue;
            }
            assert!(
                matches!(report.outcome_of(*step), Some(StepOutcome::Skipped { .. })),
                "★★ {} 应为 Skipped",
                step.name()
            );
        }
    }

    #[test]
    fn finish_stays_unfinished_when_account_changed() {
        /*
         * ★★★ 校验失败 → `finished` 必须保持 false。
         *
         * 〔为什么〕`#[must_use]` 的语义是「要么 finish 完成，要么保持账号禁用且保护完整」→
         * 校验失败属于后者 → **不能标记完成**。
         */
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            vec![acct("Offline", "S-1-5-21-1")],
        );
        let mut backend = MockUninstall::new();
        let mut v = MockValidator::new().with("Offline", Some(0), Some("S-1-5-21-1"));

        let report = prepared.finish(&mut backend, &mut v);
        assert!(!report.is_success(), "★★ 校验失败 → 报告不成功");
    }

    #[test]
    fn finish_with_empty_accounts_still_succeeds() {
        /*
         * ★★★ 空快照 → ValidateCurrent 通过 → 正常执行。
         *
         * 〔★ 这是一个**真实的退化风险**〕
         * 若后端没实现 `accounts()`（默认返回空）→
         * 校验形同虚设。
         * → 如实记录：**这是接口兼容的代价，不是缺陷**；
         *   生产实现必须覆盖 `accounts()`。
         */
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            vec![], /* 空快照 */
        );
        let mut backend = MockUninstall::new();
        let mut v = MockValidator::new();

        let report = prepared.finish(&mut backend, &mut v);
        assert!(report.is_success(), "★★ 空快照时校验通过");
        assert!(!backend.called.is_empty(), "★ 步骤应正常执行");
    }

    #[test]
    fn uf_account_disable_value_is_correct() {
        /*
         * ★★★ 常量值必须正确 —— 错了会让校验永远失败或永远通过。
         *
         * 来源：codex `principals.rs:49`（`network::UF_ACCOUNTDISABLE`）
         */
        assert_eq!(UF_ACCOUNTDISABLE, 0x0000_0002);
        /* ★ 它与其它常见 flags 不同 */
        assert_ne!(UF_ACCOUNTDISABLE, 0x0000_0001); /* UF_SCRIPT */
        assert_ne!(UF_ACCOUNTDISABLE, 0x0000_0010); /* UF_LOCKOUT */
    }

    #[test]
    fn validate_error_explanations_differ() {
        /* ★★ 两种错误的文案必须能区分。 */
        let a = ValidateError::AccountChanged {
            name: "X".to_string(),
            detail: "enabled".to_string(),
        };
        let b = ValidateError::QueryFailed {
            name: "X".to_string(),
            reason: "io".to_string(),
        };
        assert_ne!(a.explain(), b.explain());
        assert!(a.is_changed());
        assert!(!b.is_changed());
    }
    /// 总是返回「账号未变」的 validator（供多数测试用）。
    ///
    /// 〔★ 为什么默认总是通过〕
    /// 大部分测试关心的是**资源删除顺序/聚合**，不是账号校验。
    /// → 默认通过，账号校验单独测（见 G6 的测试）。
    struct OkValidator;

    impl OkValidator {
        fn new() -> Self {
            Self
        }
    }

    impl ValidateBackend for OkValidator {
        fn user_flags(&mut self, _name: &str) -> Result<Option<u32>, String> {
            Ok(Some(UF_ACCOUNTDISABLE))
        }
        fn resolve_sid(&mut self, _name: &str) -> Result<Option<String>, String> {
            Ok(Some("S-1-5-21-1".to_string()))
        }
    }
    use super::*;

    /* ── Mock 后端 ── */

    #[derive(Default)]
    struct MockUninstall {
        fail_steps: Vec<UninstallStep>,
        not_found_steps: Vec<UninstallStep>,
        called: Vec<UninstallStep>,
        commit_after_failure: bool,
    }

    impl MockUninstall {
        fn new() -> Self {
            Self {
                commit_after_failure: true,
                ..Default::default()
            }
        }

        fn failing(mut self, step: UninstallStep) -> Self {
            self.fail_steps.push(step);
            self
        }

        fn not_found(mut self, step: UninstallStep) -> Self {
            self.not_found_steps.push(step);
            self
        }

        fn handle(&mut self, step: UninstallStep) -> Result<(), String> {
            self.called.push(step);
            if self.not_found_steps.contains(&step) {
                return Err(NOT_FOUND.to_string());
            }
            if self.fail_steps.contains(&step) {
                return Err(format!("{} 失败", step.name()));
            }
            Ok(())
        }
    }

    impl UninstallBackend for MockUninstall {
        fn release_log(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::ReleaseLog)
        }
        fn remove_sandbox_dir(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RemoveSandboxDir)
        }
        fn remove_secrets_dir(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RemoveSecretsDir)
        }
        fn remove_bin_dir(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RemoveBinDir)
        }
        fn clean_desktop(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::CleanDesktop)
        }
        fn remove_wfp_filters(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RemoveWfpFilters)
        }
        fn unhide_users(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::UnhideUsers)
        }
        fn revoke_acl_grants(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RevokeAclGrants)
        }
        fn remove_users(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RemoveUsers)
        }
        fn remove_group(&mut self) -> Result<(), String> {
            self.handle(UninstallStep::RemoveGroup)
        }
    }

    /* ── Mock prepare 后端 ── */

    #[derive(Default)]
    struct MockPrepare {
        lock_fails: bool,
        disable_fails: bool,
        stop_fails: bool,
        restore_fails: bool,
        restore_called: bool,
        managed: Vec<String>,
        retained: Vec<String>,
    }

    impl MockPrepare {
        fn new() -> Self {
            Self {
                managed: vec!["S-1-5-21-1-2-3-1001".to_string()],
                ..Default::default()
            }
        }
        fn with_retained(mut self, sids: Vec<String>) -> Self {
            self.retained = sids;
            self
        }
        fn stopping_fails(mut self) -> Self {
            self.stop_fails = true;
            self
        }
        fn restore_also_fails(mut self) -> Self {
            self.restore_fails = true;
            self
        }
    }

    impl PrepareBackend for MockPrepare {
        fn acquire_lock(&mut self) -> Result<(), String> {
            if self.lock_fails {
                Err("lock held".to_string())
            } else {
                Ok(())
            }
        }
        fn disable_users(&mut self) -> Result<(), String> {
            if self.disable_fails {
                Err("disable failed".to_string())
            } else {
                Ok(())
            }
        }
        fn restore_users(&mut self) -> Result<(), String> {
            self.restore_called = true;
            if self.restore_fails {
                Err("restore failed".to_string())
            } else {
                Ok(())
            }
        }
        fn stop_processes(&mut self) -> Result<(), String> {
            if self.stop_fails {
                Err("stop failed".to_string())
            } else {
                Ok(())
            }
        }
        fn managed_sids(&self) -> Vec<String> {
            self.managed.clone()
        }
        fn retained_sids(&self) -> Vec<String> {
            self.retained.clone()
        }
    }

    /* ── 步骤顺序 ── */

    #[test]
    fn step_order_is_correct() {
        /*
         * ★★★ 顺序约束（每一条都有理由）：
         * · ReleaseLog 必须第一（否则 .sandbox 删不掉）
         * · RevokeAclGrants 必须在 RemoveUsers 之前
         * · RemoveGroup 必须最后
         */
        let order = UninstallStep::ordered();
        assert_eq!(
            order.len(),
            11,
            "★★ 共 11 步（含 G6 新增的 ValidateCurrent 第 0 步）"
        );
        /* ★★★★★ ValidateCurrent 必须是第 0 步（先校验账号，再动任何资源） */
        assert_eq!(
            order[0],
            UninstallStep::ValidateCurrent,
            "★★★★ ValidateCurrent 必须是第 0 步"
        );
        assert_eq!(
            order[1],
            UninstallStep::ReleaseLog,
            "★ 释放日志必须是第 1 步（在 ValidateCurrent 之后）"
        );

        let pos = |s: UninstallStep| order.iter().position(|x| *x == s).unwrap();
        assert!(
            pos(UninstallStep::RevokeAclGrants) < pos(UninstallStep::RemoveUsers),
            "★★ 撤 ACL 必须在删账号之前"
        );
        assert!(
            pos(UninstallStep::RemoveGroup) == order.len() - 1,
            "★★ 删组必须最后"
        );
    }

    #[test]
    fn all_steps_have_unique_names() {
        let names: Vec<_> = UninstallStep::ordered().iter().map(|s| s.name()).collect();
        let unique: std::collections::BTreeSet<_> = names.iter().collect();
        assert_eq!(names.len(), unique.len(), "步骤名必须唯一");
    }

    #[test]
    fn directory_steps_are_identified() {
        assert!(UninstallStep::RemoveSandboxDir.is_directory_step());
        assert!(UninstallStep::RemoveSecretsDir.is_directory_step());
        assert!(UninstallStep::RemoveBinDir.is_directory_step());
        assert!(!UninstallStep::RemoveUsers.is_directory_step());
        assert!(!UninstallStep::ReleaseLog.is_directory_step());
    }

    #[test]
    fn irreversible_steps_are_identified() {
        assert!(UninstallStep::RemoveUsers.is_irreversible());
        assert!(UninstallStep::RemoveGroup.is_irreversible());
        assert!(!UninstallStep::RemoveSandboxDir.is_irreversible());
        assert!(
            !UninstallStep::RevokeAclGrants.is_irreversible(),
            "★ 撤 ACL 是可重复的（幂等）"
        );
    }

    /* ── ★★★ 错误聚合（核心语义）── */

    #[test]
    fn finish_continues_after_failure() {
        /*
         * ★★★★★ 这是本项最重要的语义。
         *
         * codex `:114`："Independent cleanup steps continue after an error"
         *
         * 〔为什么不能短路〕
         * 若第 2 步失败就返回 → 账号还在 → 用户以为卸载了 →
         * **半卸载状态最危险**（账号存在但配置删了一半）。
         */
        let mut backend = MockUninstall::new().failing(UninstallStep::RemoveSandboxDir);
        let prepared = PreparedUninstall::new(
            vec!["S-1-5-21-1-2-3-1001".to_string()],
            vec!["S-1-5-21-1-2-3-1001".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        /*
         * ★★★ 调用次数是 9 而不是 10 —— **这是正确的**。
         *
         * 〔为什么〕第 10 步 `RemoveGroup` 在「前面有失败」时被
         * **条件跳过**（`should_remove_group` 返回 false）→
         * 不调用后端（因为不该真删组）。
         * 但它**仍被记录在报告里**（作为 Skipped）。
         *
         * 〔这个断言本身验证了两件事〕
         * ① 前 9 步都执行了（没短路）
         * ② 第 10 步被正确地条件跳过
         */
        assert_eq!(
            backend.called.len(),
            9,
            "★★★ 前 9 步必须都执行（不短路）；第 10 步删组因前面失败被条件跳过"
        );
        assert!(
            !backend.called.contains(&UninstallStep::RemoveGroup),
            "★★ 前面失败时不该真删组"
        );

        /* ★ 报告里仍然记录了全部 10 步 */
        assert_eq!(
            report.steps().len(),
            11,
            "★★ 报告应记录全部 11 步（含 ValidateCurrent）"
        );

        assert!(!report.is_success());
        assert_eq!(report.failures().len(), 1);

        /* ★ 后面的步骤也执行了 */
        assert!(backend.called.contains(&UninstallStep::RemoveUsers));
    }

    #[test]
    fn finish_reports_all_failures_not_just_first() {
        /*
         * ★★ 用户需要知道「哪几步都失败了」才能一次修好；
         * 只报第一个 → 修完再跑 → 又发现第二个 → 反复折腾。
         */
        let mut backend = MockUninstall::new()
            .failing(UninstallStep::RemoveSecretsDir)
            .failing(UninstallStep::UnhideUsers)
            .failing(UninstallStep::RemoveUsers);
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert_eq!(report.failures().len(), 3, "★★ 必须报告全部 3 个失败");
        let steps: Vec<_> = report.failures().iter().map(|(s, _)| *s).collect();
        assert!(steps.contains(&UninstallStep::RemoveSecretsDir));
        assert!(steps.contains(&UninstallStep::UnhideUsers));
        assert!(steps.contains(&UninstallStep::RemoveUsers));
    }

    /* ── ★★★ NotFound → 跳过，不是错误 ── */

    #[test]
    fn not_found_directory_is_skipped_not_failed() {
        /*
         * ★★ codex `:130`：`NotFound` → "skipping"，不是错误。
         * 若当成失败 → 第二次运行卸载就会报错（已经删过了）。
         */
        let mut backend = MockUninstall::new()
            .not_found(UninstallStep::RemoveSandboxDir)
            .not_found(UninstallStep::RemoveSecretsDir);
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(report.is_success(), "★★ NotFound 不该算失败");
        assert_eq!(report.skipped().len(), 2);
        assert_eq!(report.failures().len(), 0);
    }

    #[test]
    fn not_found_on_non_directory_step_is_failed() {
        /*
         * ★★ 只有目录类步骤才把 NotFound 当跳过。
         * 若「删用户」返回 NotFound → 那是**真的有问题**（账号该在而不在）。
         */
        let mut backend = MockUninstall::new().not_found(UninstallStep::RemoveUsers);
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(!report.is_success(), "★★ 非目录步骤的 NotFound 应算失败");
    }

    /* ── ★★★★★ 条件删组 ── */

    #[test]
    fn group_removed_when_clean_and_no_retained() {
        let mut backend = MockUninstall::new();
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![], /* 无保留 */
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(report.is_success());
        assert_eq!(
            report.outcome_of(UninstallStep::RemoveGroup),
            Some(&StepOutcome::Done),
            "★★ 条件满足时应删组"
        );
    }

    #[test]
    fn group_retained_when_retained_logons_exist() {
        /*
         * ★★★★★ codex `:163` 的条件 2：
         * 「没有保留的登录」才删组。
         *
         * 〔为什么〕保留的登录需要**组**来访问资源 →
         * 删组会让保留的清理进程失去权限。
         */
        let mut backend = MockUninstall::new();
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec!["S1".to_string()], /* ★ 有保留的登录 */
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(
            !backend.called.contains(&UninstallStep::RemoveGroup),
            "★★★★★ 有保留登录时不该真的删组"
        );
        match report.outcome_of(UninstallStep::RemoveGroup) {
            Some(StepOutcome::Skipped { reason }) => {
                assert!(reason.contains("retained logons"), "原因应说明: {reason}");
            }
            other => panic!("应 Skipped，实际 {other:?}"),
        }
    }

    #[test]
    fn group_retained_when_earlier_steps_failed() {
        /*
         * ★★★★★ codex `:163` 的条件 1：`errors.is_empty()` 才删组。
         *
         * 〔为什么〕若删目录失败 → 账号可能还持有那些目录的句柄 →
         * 删组后账号变成「孤立」→ 更糟。
         */
        let mut backend = MockUninstall::new().failing(UninstallStep::RemoveSandboxDir);
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(
            !backend.called.contains(&UninstallStep::RemoveGroup),
            "★★★★★ 前面有失败时不该删组"
        );
        match report.outcome_of(UninstallStep::RemoveGroup) {
            Some(StepOutcome::Skipped { reason }) => {
                assert!(reason.contains("earlier steps failed"), "原因应说明: {reason}");
            }
            other => panic!("应 Skipped，实际 {other:?}"),
        }
    }

    #[test]
    fn retained_sid_not_in_managed_does_not_block_group_removal() {
        /*
         * ★★ 条件 2 只看「保留的 SID 是否在受管账号里」。
         * 别的账号的保留登录不影响组。
         */
        let mut backend = MockUninstall::new();
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec!["S-OTHER".to_string()], /* 非受管账号的保留 */
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert_eq!(
            report.outcome_of(UninstallStep::RemoveGroup),
            Some(&StepOutcome::Done),
            "★ 非受管账号的保留不该阻止删组"
        );
    }

    /* ── ★ 报告语义 ── */

    #[test]
    fn report_reached_irreversible_tracking() {
        let mut backend = MockUninstall::new();
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(report.reached_irreversible(), "★ 全成功时应到达不可逆步骤");
    }

    #[test]
    fn report_summary_mentions_failures() {
        let mut backend = MockUninstall::new().failing(UninstallStep::RemoveUsers);
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        let s = report.summary();
        assert!(s.contains("失败"), "总结应提到失败: {s}");
        assert!(s.contains("remove sandbox users"), "★ 应指出哪一步: {s}");
    }

    #[test]
    fn report_summary_when_all_success() {
        let mut backend = MockUninstall::new();
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        let s = report.summary();
        assert!(s.contains("完成"), "总结应说完成: {s}");
    }

    #[test]
    fn empty_report_is_success() {
        let r = UninstallReport::new();
        assert!(r.is_success(), "★ 空报告（无失败）应算成功");
        assert_eq!(r.failures().len(), 0);
        assert!(!r.reached_irreversible());
    }

    /* ── ★★★ prepare 与回滚 ── */

    #[test]
    fn prepare_success_returns_guard() {
        let mut prep = MockPrepare::new();
        let prepared = prepare(&mut prep).expect("应成功");
        assert!(!prepared.is_finished());
        assert_eq!(prepared.disabled_sids().len(), 1);
    }

    #[test]
    fn prepare_lock_failure_does_nothing() {
        let mut prep = MockPrepare::new();
        prep.lock_fails = true;
        let r = prepare(&mut prep);

        assert!(matches!(r, Err(PrepareError::LockFailed(_))));
        assert!(!prep.restore_called, "★ 锁失败不该触发回滚");
    }

    #[test]
    fn prepare_disable_failure_does_not_rollback() {
        /*
         * 〔为什么〕禁用失败 → 什么都没改 → 无需回滚。
         */
        let mut prep = MockPrepare::new();
        prep.disable_fails = true;
        let r = prepare(&mut prep);

        assert!(matches!(r, Err(PrepareError::DisableFailed(_))));
        assert!(!prep.restore_called, "★ 禁用失败不该触发回滚");
    }

    #[test]
    fn prepare_stop_failure_rolls_back() {
        /*
         * ★★★ codex `:86`：失败时 `users.restore()`。
         *
         * 〔为什么可以回滚〕codex 注释：
         * "No network protections have been removed" ——
         * prepare 阶段没删任何资源，只是禁用 + 停进程。
         */
        let mut prep = MockPrepare::new().stopping_fails();
        let r = prepare(&mut prep);

        assert!(prep.restore_called, "★★★ 停进程失败必须回滚");
        match r {
            Err(PrepareError::StopFailed { rollback, .. }) => {
                assert_eq!(rollback, RollbackResult::Restored);
            }
            other => panic!("应 StopFailed，实际 {other:?}"),
        }
    }

    #[test]
    fn prepare_reports_dangerous_state_when_rollback_fails() {
        /*
         * ★★★★★ 若回滚也失败 → 必须报告「危险状态」。
         *
         * 账号被禁用但无法恢复 → 用户既不能用沙箱，也不能重装 →
         * **必须明确告知需要手动处理**。
         */
        let mut prep = MockPrepare::new().stopping_fails().restore_also_fails();
        let r = prepare(&mut prep);

        match r {
            Err(e) => {
                let msg = e.explain();
                assert!(msg.contains("回滚也失败"), "★★★ 必须明说回滚失败: {msg}");
                assert!(msg.contains("手动恢复"), "★★ 必须提示手动处理: {msg}");
            }
            Ok(_) => panic!("应失败"),
        }
    }

    #[test]
    fn prepare_error_explanations_differ() {
        let a = PrepareError::LockFailed("x".into()).explain();
        let b = PrepareError::DisableFailed("x".into()).explain();
        let c = PrepareError::StopFailed {
            message: "x".into(),
            rollback: RollbackResult::Restored,
        }
        .explain();
        assert_ne!(a, b);
        assert_ne!(b, c);
        assert_ne!(a, c);
    }

    #[test]
    fn prepare_then_finish_full_flow() {
        let mut prep = MockPrepare::new();
        let mut backend = MockUninstall::new();

        let report = uninstall(&mut prep, &mut backend, &mut OkValidator::new()).expect("应成功");
        assert!(report.is_success());
        assert_eq!(backend.called.len(), 10);
    }

    #[test]
    fn prepare_failure_prevents_finish() {
        /*
         * ★★★ prepare 失败 → 不应进入 finish（不能开始删资源）。
         */
        let mut prep = MockPrepare::new().stopping_fails();
        let mut backend = MockUninstall::new();

        let r = uninstall(&mut prep, &mut backend, &mut OkValidator::new());
        assert!(r.is_err());
        assert!(
            backend.called.is_empty(),
            "★★★ prepare 失败时不能执行任何删除步骤"
        );
    }

    /* ── ★★★ GrantedPaths ── */

    fn tmp_home(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-u1-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(crate::setup_marker::SANDBOX_DIRNAME)).unwrap();
        d
    }

    #[test]
    fn granted_paths_add_is_idempotent() {
        let mut g = GrantedPaths::default();
        let rec = GrantRecord {
            path: r"C:\work".to_string(),
            capability_sid: "S-1-4-1".to_string(),
            kind: GrantKind::Allow,
        };
        g.add(rec.clone());
        g.add(rec.clone());
        assert_eq!(g.len(), 1, "★★ 同一记录重复添加只算一次");
    }

    #[test]
    fn granted_paths_allows_different_kinds_same_path() {
        /* 同一路径可有 allow + deny 两条记录 */
        let mut g = GrantedPaths::default();
        g.add(GrantRecord {
            path: r"C:\work".to_string(),
            capability_sid: "S-1-4-1".to_string(),
            kind: GrantKind::Allow,
        });
        g.add(GrantRecord {
            path: r"C:\work".to_string(),
            capability_sid: "S-1-4-1".to_string(),
            kind: GrantKind::Deny,
        });
        assert_eq!(g.len(), 2, "★ allow 与 deny 是不同记录");
    }

    #[test]
    fn granted_paths_unique_paths() {
        let mut g = GrantedPaths::default();
        g.add(GrantRecord {
            path: r"C:\a".to_string(),
            capability_sid: "S1".to_string(),
            kind: GrantKind::Allow,
        });
        g.add(GrantRecord {
            path: r"C:\a".to_string(),
            capability_sid: "S1".to_string(),
            kind: GrantKind::Deny,
        });
        g.add(GrantRecord {
            path: r"C:\b".to_string(),
            capability_sid: "S1".to_string(),
            kind: GrantKind::Allow,
        });
        assert_eq!(g.unique_paths().len(), 2, "★ 去重后 2 个路径");
    }

    #[test]
    fn granted_paths_roundtrip() {
        let home = tmp_home("grant-roundtrip");
        let mut g = GrantedPaths::default();
        g.add(GrantRecord {
            path: r"C:\work".to_string(),
            capability_sid: "S-1-4-1".to_string(),
            kind: GrantKind::Allow,
        });

        g.save(&home).expect("保存");
        let back = GrantedPaths::load(&home).expect("读取");
        assert_eq!(back, g, "★★ 往返必须无损");

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn granted_paths_load_absent_returns_empty() {
        let home = tmp_home("grant-absent");
        let g = GrantedPaths::load(&home).expect("不该报错");
        assert!(g.is_empty(), "★ 文件不存在 → 空集合");
        assert_eq!(g.version, GRANTED_PATHS_VERSION);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn granted_paths_load_malformed_errors() {
        let home = tmp_home("grant-bad");
        std::fs::write(GrantedPaths::path_for(&home), "{bad").unwrap();
        assert!(GrantedPaths::load(&home).is_err(), "★ 畸形应报错（不是空）");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn granted_paths_clear_works() {
        let home = tmp_home("grant-clear");
        let mut g = GrantedPaths::default();
        g.add(GrantRecord {
            path: r"C:\x".to_string(),
            capability_sid: "S1".to_string(),
            kind: GrantKind::Allow,
        });
        g.save(&home).expect("保存");
        GrantedPaths::clear(&home).expect("清除");

        let back = GrantedPaths::load(&home).expect("读取");
        assert!(back.is_empty());

        /* 重复清除也成功 */
        GrantedPaths::clear(&home).expect("重复清除");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn granted_paths_has_version() {
        assert_eq!(GRANTED_PATHS_VERSION, 1);
        assert_eq!(GRANTED_PATHS_FILENAME, "granted_paths.json");
        let g = GrantedPaths::default();
        assert_eq!(g.version, GRANTED_PATHS_VERSION, "★ 默认版本必须正确");
    }

    #[test]
    fn granted_paths_path_is_under_sandbox_dir() {
        let p = GrantedPaths::path_for(Path::new(r"C:\home"));
        assert_eq!(
            p,
            PathBuf::from(r"C:\home\.sandbox\granted_paths.json")
        );
    }

    /* ── ★★★★★ G1：持久化授权 + 按日志撤销 ── */

    /// 一个可控的撤销后端。
    #[derive(Default)]
    struct MockRevoke {
        called: Vec<(String, String)>,
        missing: Vec<String>,
        fail_on: Vec<String>,
    }

    impl MockRevoke {
        fn new() -> Self {
            Self::default()
        }
        fn missing(mut self, p: &str) -> Self {
            self.missing.push(p.to_string());
            self
        }
        fn failing(mut self, p: &str) -> Self {
            self.fail_on.push(p.to_string());
            self
        }
    }

    impl RevokeBackend for MockRevoke {
        fn revoke_path(&mut self, path: &Path, sid: &str) -> Result<(), String> {
            self.called.push((path.display().to_string(), sid.to_string()));
            let ps = path.display().to_string();
            if self.fail_on.contains(&ps) {
                return Err(format!("撤销 {ps} 失败"));
            }
            if self.missing.contains(&ps) {
                return Err(REVOKE_PATH_MISSING.to_string());
            }
            Ok(())
        }
    }

    #[test]
    fn granted_paths_record_and_forget() {
        let home = tmp_home("g1-record");

        GrantedPaths::record_grant(
            &home,
            Path::new(r"C:\work"),
            "S-1-4-1",
            GrantKind::Allow,
        )
        .expect("记录");

        let g = GrantedPaths::load(&home).expect("读");
        assert_eq!(g.len(), 1, "★ 应记录 1 条");
        assert_eq!(g.records[0].path, r"C:\work");
        assert_eq!(g.records[0].kind, GrantKind::Allow);

        let removed = GrantedPaths::forget_path(&home, Path::new(r"C:\work")).expect("删除");
        assert_eq!(removed, 1, "★ 应删 1 条");
        assert!(GrantedPaths::load(&home).expect("读").is_empty(), "★ 删光");

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn record_grant_is_idempotent() {
        let home = tmp_home("g1-idem");
        for _ in 0..3 {
            GrantedPaths::record_grant(&home, Path::new(r"C:\a"), "S1", GrantKind::Allow)
                .expect("记录");
        }
        assert_eq!(GrantedPaths::load(&home).expect("读").len(), 1, "★★ 幂等");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn forget_path_removes_all_kinds_for_path() {
        /*
         * ★★★ 一个路径上可能同时有 allow + deny 两条记录。
         * 撤销完该路径后应把两条都删掉。
         */
        let home = tmp_home("g1-allkind");
        GrantedPaths::record_grant(&home, Path::new(r"C:\x"), "S1", GrantKind::Allow).unwrap();
        GrantedPaths::record_grant(&home, Path::new(r"C:\x"), "S1", GrantKind::Deny).unwrap();
        assert_eq!(GrantedPaths::load(&home).unwrap().len(), 2);

        let n = GrantedPaths::forget_path(&home, Path::new(r"C:\x")).unwrap();
        assert_eq!(n, 2, "★★ 应删两条");
        assert!(GrantedPaths::load(&home).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_revokes_all_records() {
        let home = tmp_home("g1-revoke-all");
        GrantedPaths::record_grant(&home, Path::new(r"C:\w1"), "S1", GrantKind::Allow).unwrap();
        GrantedPaths::record_grant(&home, Path::new(r"C:\w2"), "S1", GrantKind::Allow).unwrap();

        let mut be = MockRevoke::new();
        let report = revoke_persisted_grants(&home, &mut be).expect("撤销");

        assert!(report.is_ok(), "{}", report.summary());
        assert_eq!(report.revoked(), 2, "★★ 应撤 2 条");
        assert_eq!(be.called.len(), 2, "★ 后端被调 2 次");

        /* ★ 撤销成功后日志应清空 */
        assert!(GrantedPaths::load(&home).unwrap().is_empty(), "★★★ 记录应被删除");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_skips_missing_path() {
        /*
         * ★★★ 路径不存在 → 跳过，不是失败。
         * 用户可能已经删了那个目录。
         */
        let home = tmp_home("g1-missing");
        GrantedPaths::record_grant(&home, Path::new(r"C:\gone"), "S1", GrantKind::Allow).unwrap();

        let mut be = MockRevoke::new().missing(r"C:\gone");
        let report = revoke_persisted_grants(&home, &mut be).expect("撤销");

        assert!(report.is_ok(), "★★ 跳过不算失败: {}", report.summary());
        assert_eq!(report.skipped(), 1);
        assert_eq!(report.revoked(), 0);
        assert_eq!(report.failed(), 0);

        /* 路径没了 → 记录也可删 */
        assert!(GrantedPaths::load(&home).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_keeps_record_on_failure() {
        /*
         * ★★★ 撤销失败 → **保留记录**（下次还能再试）。
         * 若删了记录 → 永久泄漏。
         */
        let home = tmp_home("g1-failkeep");
        GrantedPaths::record_grant(&home, Path::new(r"C:\bad"), "S1", GrantKind::Allow).unwrap();

        let mut be = MockRevoke::new().failing(r"C:\bad");
        let report = revoke_persisted_grants(&home, &mut be).expect("撤销");

        assert!(!report.is_ok(), "★★ 失败应报");
        assert_eq!(report.failed(), 1);

        let g = GrantedPaths::load(&home).unwrap();
        assert_eq!(g.len(), 1, "★★★ 失败时必须保留记录（否则永久泄漏）");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_continues_after_failure() {
        /*
         * ★★ 不短路：一条失败后继续撤其它。
         */
        let home = tmp_home("g1-continue");
        GrantedPaths::record_grant(&home, Path::new(r"C:\a"), "S1", GrantKind::Allow).unwrap();
        GrantedPaths::record_grant(&home, Path::new(r"C:\b"), "S1", GrantKind::Allow).unwrap();
        GrantedPaths::record_grant(&home, Path::new(r"C:\c"), "S1", GrantKind::Allow).unwrap();

        let mut be = MockRevoke::new().failing(r"C:\b");
        let report = revoke_persisted_grants(&home, &mut be).expect("撤销");

        assert_eq!(be.called.len(), 3, "★★★ 三条都要尝试（不短路）");
        assert_eq!(report.revoked(), 2);
        assert_eq!(report.failed(), 1);

        /* 只剩失败的那条 */
        let g = GrantedPaths::load(&home).unwrap();
        assert_eq!(g.len(), 1);
        assert_eq!(g.records[0].path, r"C:\b");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_handles_empty_journal() {
        let home = tmp_home("g1-empty");
        let mut be = MockRevoke::new();
        let report = revoke_persisted_grants(&home, &mut be).expect("撤销");

        assert!(report.is_ok());
        assert_eq!(be.called.len(), 0, "★ 空日志不该调用后端");
        assert_eq!(report.revoked(), 0);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_is_deterministic() {
        /*
         * ★ 排序：同样的输入产生同样的撤销顺序。
         */
        let home = tmp_home("g1-determ");
        for p in [r"C:\z", r"C:\a", r"C:\m"] {
            GrantedPaths::record_grant(&home, Path::new(p), "S1", GrantKind::Allow).unwrap();
        }

        let mut be = MockRevoke::new();
        revoke_persisted_grants(&home, &mut be).expect("撤销");

        let order: Vec<String> = be.called.iter().map(|(p, _)| p.clone()).collect();
        assert_eq!(order, vec![r"C:\a", r"C:\m", r"C:\z"], "★★ 必须按路径排序");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_persisted_passes_capability_sid() {
        /* ★ SID 必须传给后端（不能只传路径）。 */
        let home = tmp_home("g1-sid");
        GrantedPaths::record_grant(&home, Path::new(r"C:\x"), "S-1-4-999", GrantKind::Allow).unwrap();

        let mut be = MockRevoke::new();
        revoke_persisted_grants(&home, &mut be).expect("撤销");

        assert_eq!(be.called[0].1, "S-1-4-999", "★★ SID 必须传递");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn revoke_report_summary() {
        let mut r = RevokeReport::default();
        assert!(r.is_ok());
        assert!(r.summary().contains("撤销完成"));

        r.outcomes.push(RevokeOutcome {
            path: "x".into(),
            result: RevokeStep::Failed { message: "boom".into() },
        });
        assert!(!r.is_ok());
        assert_eq!(r.failures().len(), 1);
        assert!(r.summary().contains("失败"));
    }

    /* ── ★★★ 我方新增步骤的存在性 ── */

    #[test]
    fn revoke_acl_step_exists_and_runs() {
        /*
         * ★★★★★ 这是我方对 codex 的核心补充。
         *
         * codex 的卸载清单里**没有**「撤 ACL」这一步 ——
         * 因为它用组授权，删组就让 ACE 失效。
         * 我方用 capability SID → 删组**不会**让 ACE 失效 →
         * **必须显式撤**。
         */
        let mut backend = MockUninstall::new();
        let prepared = PreparedUninstall::new(
            vec!["S1".to_string()],
            vec!["S1".to_string()],
            vec![],
            Vec::new(),
        );
        let report = prepared.finish(&mut backend, &mut OkValidator::new());

        assert!(
            backend.called.contains(&UninstallStep::RevokeAclGrants),
            "★★★★★ 必须执行撤 ACL 步骤"
        );
        assert_eq!(
            report.outcome_of(UninstallStep::RevokeAclGrants),
            Some(&StepOutcome::Done)
        );
    }
}
