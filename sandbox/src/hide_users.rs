//! I5：隐藏沙箱账号与 profile。
//!
//! 〔为什么需要〕
//! 沙箱账号会出现在 Windows 登录页与「其他用户」列表里。
//! 用户看到 `JlcSandboxOffline` / `JlcSandboxOnline` → 困惑（不是他建的）。
//! → 从 `Winlogon\SpecialAccounts\UserList` 隐藏。
//!
//! 〔源码依据〕
//! codex `hide_users.rs`（隐藏名/注册表路径/属性位/严格卸载）。
//! DSH **未实现**此功能 → 采 codex。
//!
//! 〔★★★ 实测依据（probe_hide_users）〕
//!   · `RegCreateKeyExW(HKLM..., KEY_WRITE)` → **5 = ERROR_ACCESS_DENIED**
//!     ⇒ **必须提权**才能写 UserList
//!   · 自己的 profile `SetFileAttributesW` → **成功**
//!     ⇒ 不提权也能改自己的 profile 属性
//!   · `C:\Users\Default` → **err=5**（别人的目录改不了）
//!
//! 〔★★★★★ 由实测推出的最关键设计约束〕
//! 既然「不提权也能改自己的 profile」，那么若把 `hide_current_user_profile_dir`
//! 错误地在**提权 helper**（以真实用户身份运行）里调用：
//!   `USERPROFILE` = `C:\Users\NJHTR` → `SetFileAttributesW` **成功**
//!   → **把用户自己的 home 目录变成 HIDDEN|SYSTEM** → 严重破坏
//!
//! codex 的 `hide_current_user_profile_dir` **没有防这个**（只靠调用方放对位置）。
//! **我方加运行时断言：当前用户名必须等于预期沙箱账号，否则拒绝执行。**
//! 这是本项最重要的加固。

use std::collections::BTreeMap;

/* ────────────────────────────────────────────────────────────
 * 常量（照 codex，带来源）
 * ──────────────────────────────────────────────────────────── */

/// `Winlogon\SpecialAccounts\UserList` 的 HKLM 相对路径。
///
/// 来源：codex `hide_users.rs:29-30`
pub const USERLIST_KEY_PATH: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList";

/// 隐藏值：`REG_DWORD 0`。
///
/// 来源：codex `hide_users.rs:126-137`
///
/// 〔语义〕
/// 值存在且为 `0` → 该账号**不出现在登录页**
/// 值不存在 / 为 `1` → 出现
///
/// 〔为什么用 `0` 而不是删除〕
/// 删除 = 「不指定」= 显示。
/// 写 `0` 才是「明确隐藏」。
pub const HIDDEN_VALUE: u32 = 0;

/// `FILE_ATTRIBUTE_HIDDEN`
pub const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;

/// `FILE_ATTRIBUTE_SYSTEM`
pub const FILE_ATTRIBUTE_SYSTEM: u32 = 0x0000_0004;

/// profile 要设置的属性组合：`HIDDEN | SYSTEM`。
///
/// 来源：codex `hide_users.rs:168-169`
pub const PROFILE_HIDDEN_ATTRS: u32 = FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM;

/* ────────────────────────────────────────────────────────────
 * L1：登录页可见性判定（纯逻辑）
 * ──────────────────────────────────────────────────────────── */

/// `UserList` 里某个账号的值。
///
/// 〔为什么要区分「不存在」与「值为 0」〕
/// 只有**存在且为 0** 才算隐藏。
/// 「不存在」表示未指定 → 显示。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UserListEntry {
    /// 值不存在 → 显示。
    Absent,
    /// 值为 0 → 隐藏。
    Hidden,
    /// 值为非 0 → 显示（显式指定为可见）。
    Visible,
}

impl UserListEntry {
    pub fn from_dword(v: Option<u32>) -> Self {
        match v {
            None => Self::Absent,
            Some(0) => Self::Hidden,
            Some(_) => Self::Visible,
        }
    }

    pub fn is_hidden(&self) -> bool {
        matches!(self, Self::Hidden)
    }

    /// 是否需要写入才能达到「隐藏」。
    pub fn needs_write_to_hide(&self) -> bool {
        !self.is_hidden()
    }

    /// 是否需要写入才能达到「显示」（卸载）。
    pub fn needs_write_to_show(&self) -> bool {
        self.is_hidden()
    }
}

/* ────────────────────────────────────────────────────────────
 * L2：系统调用抽象
 * ──────────────────────────────────────────────────────────── */

/// 隐藏所需的系统调用接口（可注入，便于测试）。
pub trait HideBackend {
    /// 读 `UserList\<username>` 的 DWORD 值。不存在返回 `None`。
    fn read_userlist_value(&mut self, username: &str) -> Result<Option<u32>, String>;

    /// 写 `UserList\<username> = value`（REG_DWORD）。
    ///
    /// **需要提权**（实测：未提权返回 5）。
    fn write_userlist_value(&mut self, username: &str, value: u32) -> Result<(), String>;

    /// 删除 `UserList\<username>` 的值（卸载用）。
    fn delete_userlist_value(&mut self, username: &str) -> Result<(), String>;

    /// 读文件/目录属性。
    fn read_attributes(&mut self, path: &str) -> Result<u32, String>;

    /// 设文件/目录属性。
    fn write_attributes(&mut self, path: &str, attrs: u32) -> Result<(), String>;

    /// 当前进程的用户名（`USERNAME`）。
    fn current_username(&mut self) -> Result<String, String>;

    /// 当前进程的 `USERPROFILE`。
    fn current_userprofile(&mut self) -> Result<String, String>;
}

/* ────────────────────────────────────────────────────────────
 * L3：三个操作
 * ──────────────────────────────────────────────────────────── */

/// 一次隐藏操作的结果（诊断用）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HideOutcome {
    /// 本次真的写入了（之前不是隐藏状态）。
    pub written: Vec<String>,
    /// 已经隐藏，跳过。
    pub already_hidden: Vec<String>,
    /// 失败（**best-effort：记录但不阻断**）。
    pub failures: Vec<String>,
}

/// 安装时：把新创建的账号从登录页隐藏。**best-effort**。
///
/// 来源：codex `hide_users.rs:29`（`hide_users_in_winlogon`）
///
/// 〔★★★ 为什么是 best-effort〕
/// 隐藏只是「好看」，**不是隔离能力**。
/// 若因为隐藏失败就装不上沙箱 → **把便利当成了必需**。
///
/// 〔但失败要记录〕
/// 我方不像 codex 只 `eprintln!`，而是返回 `HideOutcome.failures`
/// 让调用方能进诊断报告。
pub fn hide_newly_created_users(
    backend: &mut dyn HideBackend,
    usernames: &[String],
) -> HideOutcome {
    let mut out = HideOutcome::default();

    for name in usernames {
        match backend.read_userlist_value(name) {
            Ok(v) => {
                let entry = UserListEntry::from_dword(v);
                if entry.is_hidden() {
                    out.already_hidden.push(name.clone());
                    continue;
                }
                match backend.write_userlist_value(name, HIDDEN_VALUE) {
                    Ok(()) => out.written.push(name.clone()),
                    Err(e) => out
                        .failures
                        .push(format!("隐藏 {name} 失败: {e}（不阻断安装）")),
                }
            }
            Err(e) => out
                .failures
                .push(format!("读 {name} 的 UserList 值失败: {e}（不阻断安装）")),
        }
    }

    out
}

/// 卸载时：撤销隐藏。**必须报错**。
///
/// 来源：codex `hide_users.rs:38`（`unhide_sandbox_users`）
///
/// 〔★★★ 为什么这里**不能** best-effort〕
/// 卸载的目标是「机器回到干净状态」。
/// 若隐藏值残留 → 账号列表里留着垃圾 → **卸载没完成**。
/// codex 的注释也是这个意思（严格 `Result`）。
///
/// 〔「键/值不存在」视为成功〕
/// 来源：codex `hide_users.rs:45-47, 57-59`
/// 若值本来就没有 → 已经是「干净」状态 → 成功。
pub fn unhide_sandbox_users(
    backend: &mut dyn HideBackend,
    usernames: &[&str],
) -> Result<UnhideOutcome, Vec<String>> {
    let mut out = UnhideOutcome::default();
    let mut failures: Vec<String> = Vec::new();

    for name in usernames {
        match backend.read_userlist_value(name) {
            Ok(None) => {
                /* 值不存在 → 已经干净 */
                out.already_clean.push((*name).to_string());
            }
            Ok(Some(_)) => {
                /* 有值 → 删除 */
                match backend.delete_userlist_value(name) {
                    Ok(()) => out.deleted.push((*name).to_string()),
                    Err(e) => failures.push(format!("撤销隐藏 {name} 失败: {e}")),
                }
            }
            Err(e) => failures.push(format!("读 {name} 的 UserList 值失败: {e}")),
        }
    }

    if failures.is_empty() {
        Ok(out)
    } else {
        Err(failures)
    }
}

/// 卸载结果。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct UnhideOutcome {
    /// 删除了隐藏值。
    pub deleted: Vec<String>,
    /// 本来就是干净的（值不存在）。
    pub already_clean: Vec<String>,
}

/// 以沙箱用户身份运行时：隐藏自己的 profile 目录。
///
/// 来源：codex `hide_users.rs:81`（`hide_current_user_profile_dir`）
///
/// 〔★★★★★ 运行时断言（我方最重要的加固，codex 没有）〕
/// 实测（probe_hide_users）证明：**不提权也能改自己的 profile 属性**。
/// 若本函数被错误地在**提权 helper**（以真实用户身份运行）里调用：
///   `USERPROFILE` = `C:\Users\<真实用户>`
///   → `SetFileAttributesW` **会成功**
///   → **把用户自己的 home 变成 HIDDEN|SYSTEM** → 严重破坏
///
/// codex 只靠「调用方放对位置」。
/// 我方**在代码里拦住**：当前用户名必须等于 `expected_user`。
///
/// 〔为什么断言失败时是「拒绝执行」而不是「中止安装」〕
/// 这只是隐藏，不是隔离能力 → 拒绝执行即可（best-effort 语义）。
/// 但要打印**明确的警告**（因为这是一个本该被发现的设计错误）。
pub fn hide_current_user_profile_dir(
    backend: &mut dyn HideBackend,
    expected_user: &str,
) -> ProfileHideOutcome {
    /* ── ① ★★★ 运行时断言 ── */
    let current_user = match backend.current_username() {
        Ok(u) => u,
        Err(e) => {
            return ProfileHideOutcome::Refused {
                reason: format!("读当前用户名失败: {e}"),
            }
        }
    };

    if !current_user.eq_ignore_ascii_case(expected_user) {
        return ProfileHideOutcome::Refused {
            reason: format!(
                "当前用户是 {current_user}，不是预期沙箱账号 {expected_user} —— \
                 拒绝隐藏 profile（否则会隐藏真实用户的 home 目录）"
            ),
        };
    }

    /* ── ② 取 USERPROFILE ── */
    let profile = match backend.current_userprofile() {
        Ok(p) => p,
        Err(e) => {
            return ProfileHideOutcome::Failed {
                reason: format!("读 USERPROFILE 失败: {e}"),
            }
        }
    };

    /* ── ③ 读现有属性 ── */
    let attrs = match backend.read_attributes(&profile) {
        Ok(a) => a,
        Err(e) => {
            /*
             * 〔profile 可能还不存在〕
             * 来源：codex `hide_users.rs:87-89` —— profile 在**首次登录后**才创建。
             * 若不存在 → 跳过（不是错误）。
             */
            return ProfileHideOutcome::Skipped {
                reason: format!("profile 不存在或读不到（首次登录后才有）: {e}"),
            };
        }
    };

    /* ── ④ 已隐藏 → 静默跳过 ── */
    if attrs & PROFILE_HIDDEN_ATTRS == PROFILE_HIDDEN_ATTRS {
        return ProfileHideOutcome::AlreadyHidden;
    }

    /* ── ⑤ 设新属性（保留原有其它位）── */
    let new_attrs = attrs | PROFILE_HIDDEN_ATTRS;
    match backend.write_attributes(&profile, new_attrs) {
        Ok(()) => ProfileHideOutcome::Hidden {
            path: profile,
            old_attrs: attrs,
            new_attrs,
        },
        Err(e) => ProfileHideOutcome::Failed {
            reason: format!("设属性失败: {e}"),
        },
    }
}

/// profile 隐藏的结果。
///
/// 〔为什么要区分这么多种〕
/// 每种情况的**诊断信息与处置不同**：
///   · `Refused` → **设计错误**，必须醒目
///   · `Skipped` → 正常（首次登录前）
///   · `AlreadyHidden` → 正常
///   · `Failed` → 可忽略
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProfileHideOutcome {
    /// 成功设置。
    Hidden {
        path: String,
        old_attrs: u32,
        new_attrs: u32,
    },
    /// 已经隐藏。
    AlreadyHidden,
    /// ★★★ **拒绝执行**（运行时断言失败 —— 设计错误）。
    Refused { reason: String },
    /// profile 还不存在（首次登录后才有）。
    Skipped { reason: String },
    /// 失败（best-effort）。
    Failed { reason: String },
}

impl ProfileHideOutcome {
    pub fn is_refused(&self) -> bool {
        matches!(self, Self::Refused { .. })
    }
    pub fn is_hidden_or_already(&self) -> bool {
        matches!(self, Self::Hidden { .. } | Self::AlreadyHidden)
    }
    /// 人类可读的诊断（供 `jlc-sandbox-note:` 前缀使用）。
    pub fn note(&self) -> Option<String> {
        match self {
            Self::Hidden { path, .. } => Some(format!("已隐藏 profile: {path}")),
            Self::AlreadyHidden => None,
            Self::Refused { reason } => {
                Some(format!("★ 拒绝隐藏 profile —— {reason}"))
            }
            Self::Skipped { reason } => Some(format!("跳过隐藏 profile: {reason}")),
            Self::Failed { reason } => Some(format!("隐藏 profile 失败（不阻断）: {reason}")),
        }
    }
}

/// 恢复 profile 属性（卸载用）。
///
/// 〔为什么需要〕
/// codex 不做（卸载时不恢复 profile 属性）。
/// 但若用户后来真的要用这个账号登录（比如调试），profile 是隐藏的 →
/// 文件资源管理器里看不到 → 困惑。
/// → 卸载时恢复。
pub fn restore_profile_attributes(
    backend: &mut dyn HideBackend,
    expected_user: &str,
) -> Result<RestoreOutcome, String> {
    /* 同样要先过运行时断言 —— 绝不能改别人（尤其是真实用户）的属性 */
    let current_user = backend
        .current_username()
        .map_err(|e| format!("读当前用户名失败: {e}"))?;
    if !current_user.eq_ignore_ascii_case(expected_user) {
        return Err(format!(
            "当前用户是 {current_user}，不是预期沙箱账号 {expected_user} —— 拒绝改 profile 属性"
        ));
    }

    let profile = backend
        .current_userprofile()
        .map_err(|e| format!("读 USERPROFILE 失败: {e}"))?;

    let attrs = match backend.read_attributes(&profile) {
        Ok(a) => a,
        Err(e) => return Ok(RestoreOutcome::NotFound { reason: e.to_string() }),
    };

    if attrs & PROFILE_HIDDEN_ATTRS == 0 {
        return Ok(RestoreOutcome::AlreadyNormal);
    }

    let new_attrs = attrs & !PROFILE_HIDDEN_ATTRS;
    backend
        .write_attributes(&profile, new_attrs)
        .map_err(|e| format!("恢复属性失败: {e}"))?;

    Ok(RestoreOutcome::Restored {
        old_attrs: attrs,
        new_attrs,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestoreOutcome {
    Restored { old_attrs: u32, new_attrs: u32 },
    AlreadyNormal,
    NotFound { reason: String },
}

/* ────────────────────────────────────────────────────────────
 * L4：诊断汇总
 * ──────────────────────────────────────────────────────────── */

/// 把三个操作的结果汇总成诊断条目。
pub fn summarize(
    hide: &HideOutcome,
    profile: &ProfileHideOutcome,
    unhide: Option<&UnhideOutcome>,
) -> BTreeMap<&'static str, Vec<String>> {
    let mut m: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();

    if !hide.written.is_empty() {
        m.insert("userlist_hidden", hide.written.clone());
    }
    if !hide.already_hidden.is_empty() {
        m.insert("userlist_already_hidden", hide.already_hidden.clone());
    }
    if !hide.failures.is_empty() {
        m.insert("userlist_failures", hide.failures.clone());
    }
    if let Some(n) = profile.note() {
        m.insert("profile", vec![n]);
    }
    if let Some(u) = unhide {
        if !u.deleted.is_empty() {
            m.insert("unhide_deleted", u.deleted.clone());
        }
        if !u.already_clean.is_empty() {
            m.insert("unhide_already_clean", u.already_clean.clone());
        }
    }

    m
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    /* ── 常量 ── */

    #[test]
    fn constants_are_correct() {
        assert_eq!(HIDDEN_VALUE, 0, "隐藏值必须是 0");
        assert_eq!(PROFILE_HIDDEN_ATTRS, 0x0000_0006, "HIDDEN|SYSTEM = 0x6");
        assert!(USERLIST_KEY_PATH.contains("SpecialAccounts"));
        assert!(USERLIST_KEY_PATH.contains("UserList"));
    }

    /* ── UserListEntry ── */

    #[test]
    fn entry_from_dword() {
        assert_eq!(UserListEntry::from_dword(None), UserListEntry::Absent);
        assert_eq!(UserListEntry::from_dword(Some(0)), UserListEntry::Hidden);
        assert_eq!(UserListEntry::from_dword(Some(1)), UserListEntry::Visible);
    }

    #[test]
    fn only_zero_is_hidden() {
        /*
         * ★ 关键：只有「存在且为 0」才是隐藏。
         * 「不存在」= 未指定 = 显示。
         */
        assert!(!UserListEntry::Absent.is_hidden(), "★ 不存在 = 显示，不是隐藏");
        assert!(UserListEntry::Hidden.is_hidden());
        assert!(!UserListEntry::Visible.is_hidden());
    }

    #[test]
    fn needs_write_semantics() {
        assert!(UserListEntry::Absent.needs_write_to_hide());
        assert!(!UserListEntry::Hidden.needs_write_to_hide());
        assert!(UserListEntry::Hidden.needs_write_to_show());
        assert!(!UserListEntry::Absent.needs_write_to_show());
    }

    /* ── Mock backend ── */

    struct MockBackend {
        userlist: HashMap<String, u32>,
        attrs: HashMap<String, u32>,
        username: Result<String, String>,
        userprofile: Result<String, String>,
        fail_write_userlist: bool,
        fail_write_attrs: bool,
        calls: Vec<String>,
    }

    impl MockBackend {
        fn new() -> Self {
            Self {
                userlist: HashMap::new(),
                attrs: HashMap::new(),
                username: Ok("JlcSandboxOffline".to_string()),
                userprofile: Ok(r"C:\Users\JlcSandboxOffline".to_string()),
                fail_write_userlist: false,
                fail_write_attrs: false,
                calls: Vec::new(),
            }
        }
        fn with_userlist(mut self, name: &str, v: u32) -> Self {
            self.userlist.insert(name.to_string(), v);
            self
        }
        fn with_attrs(mut self, path: &str, a: u32) -> Self {
            self.attrs.insert(path.to_string(), a);
            self
        }
        fn as_user(mut self, u: &str) -> Self {
            self.username = Ok(u.to_string());
            self
        }
        fn with_profile(mut self, p: &str) -> Self {
            self.userprofile = Ok(p.to_string());
            self
        }
        fn fail_userlist_write(mut self) -> Self {
            self.fail_write_userlist = true;
            self
        }
    }

    impl HideBackend for MockBackend {
        fn read_userlist_value(&mut self, username: &str) -> Result<Option<u32>, String> {
            self.calls.push(format!("read_userlist:{username}"));
            Ok(self.userlist.get(username).copied())
        }
        fn write_userlist_value(&mut self, username: &str, value: u32) -> Result<(), String> {
            self.calls.push(format!("write_userlist:{username}={value}"));
            if self.fail_write_userlist {
                return Err("mock 拒绝（模拟未提权）".to_string());
            }
            self.userlist.insert(username.to_string(), value);
            Ok(())
        }
        fn delete_userlist_value(&mut self, username: &str) -> Result<(), String> {
            self.calls.push(format!("delete_userlist:{username}"));
            self.userlist.remove(username);
            Ok(())
        }
        fn read_attributes(&mut self, path: &str) -> Result<u32, String> {
            self.calls.push(format!("read_attrs:{path}"));
            self.attrs
                .get(path)
                .copied()
                .ok_or_else(|| "不存在".to_string())
        }
        fn write_attributes(&mut self, path: &str, attrs: u32) -> Result<(), String> {
            self.calls.push(format!("write_attrs:{path}={attrs:#x}"));
            if self.fail_write_attrs {
                return Err("mock 失败".to_string());
            }
            self.attrs.insert(path.to_string(), attrs);
            Ok(())
        }
        fn current_username(&mut self) -> Result<String, String> {
            self.username.clone()
        }
        fn current_userprofile(&mut self) -> Result<String, String> {
            self.userprofile.clone()
        }
    }

    /* ── hide_newly_created_users ── */

    #[test]
    fn hide_writes_zero_for_new_user() {
        let mut b = MockBackend::new();
        let r = hide_newly_created_users(&mut b, &["JlcSandboxOffline".to_string()]);
        assert_eq!(r.written, vec!["JlcSandboxOffline"]);
        assert_eq!(b.userlist["JlcSandboxOffline"], 0);
    }

    #[test]
    fn hide_skips_already_hidden() {
        let mut b = MockBackend::new().with_userlist("X", 0);
        let r = hide_newly_created_users(&mut b, &["X".to_string()]);
        assert_eq!(r.already_hidden, vec!["X"]);
        assert!(r.written.is_empty());
        assert!(
            !b.calls.iter().any(|c| c.starts_with("write_userlist:")),
            "★ 已隐藏不该重复写，实际: {:?}",
            b.calls
        );
    }

    #[test]
    fn hide_overwrites_visible_value() {
        /* 值为 1（显式显示）→ 应改为 0 */
        let mut b = MockBackend::new().with_userlist("X", 1);
        let r = hide_newly_created_users(&mut b, &["X".to_string()]);
        assert_eq!(r.written, vec!["X"]);
        assert_eq!(b.userlist["X"], 0);
    }

    #[test]
    fn hide_failure_is_recorded_not_blocking() {
        /*
         * ★★★ best-effort：失败记录但不阻断。
         * 模拟未提权（实测：RegCreateKeyExW → 5）。
         */
        let mut b = MockBackend::new().fail_userlist_write();
        let r = hide_newly_created_users(&mut b, &["X".to_string(), "Y".to_string()]);

        assert!(r.written.is_empty());
        assert_eq!(r.failures.len(), 2, "★ 两个账号都失败应都记录");
        assert!(r.failures[0].contains("不阻断"));
    }

    #[test]
    fn hide_handles_multiple_users() {
        let mut b = MockBackend::new();
        let r = hide_newly_created_users(
            &mut b,
            &["Offline".to_string(), "Online".to_string()],
        );
        assert_eq!(r.written.len(), 2);
    }

    /* ── unhide_sandbox_users ── */

    #[test]
    fn unhide_deletes_existing_value() {
        let mut b = MockBackend::new().with_userlist("X", 0);
        let r = unhide_sandbox_users(&mut b, &["X"]).expect("应成功");
        assert_eq!(r.deleted, vec!["X"]);
        assert!(!b.userlist.contains_key("X"));
    }

    #[test]
    fn unhide_absent_value_is_success() {
        /*
         * 来源：codex hide_users.rs:45-47, 57-59
         * 「键/值不存在」视为成功（已经干净）。
         */
        let mut b = MockBackend::new();
        let r = unhide_sandbox_users(&mut b, &["X"]).expect("应成功");
        assert_eq!(r.already_clean, vec!["X"]);
    }

    #[test]
    fn unhide_is_strict_about_failures() {
        /*
         * ★★★ 卸载必须报错（不能 best-effort）。
         * 用一个会失败的 backend 验证返回 Err。
         */
        struct FailBackend;
        impl HideBackend for FailBackend {
            fn read_userlist_value(&mut self, _u: &str) -> Result<Option<u32>, String> {
                Ok(Some(0))
            }
            fn write_userlist_value(&mut self, _u: &str, _v: u32) -> Result<(), String> {
                Ok(())
            }
            fn delete_userlist_value(&mut self, _u: &str) -> Result<(), String> {
                Err("mock 删除失败".to_string())
            }
            fn read_attributes(&mut self, _p: &str) -> Result<u32, String> {
                Err("n/a".to_string())
            }
            fn write_attributes(&mut self, _p: &str, _a: u32) -> Result<(), String> {
                Err("n/a".to_string())
            }
            fn current_username(&mut self) -> Result<String, String> {
                Ok("x".to_string())
            }
            fn current_userprofile(&mut self) -> Result<String, String> {
                Ok("x".to_string())
            }
        }

        let mut b = FailBackend;
        let r = unhide_sandbox_users(&mut b, &["X"]);
        assert!(r.is_err(), "★★★ 卸载失败必须返回 Err（不能静默）");
        let failures = r.unwrap_err();
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("撤销隐藏"));
    }

    /* ── ★★★★★ hide_current_user_profile_dir 的运行时断言 ── */

    #[test]
    fn profile_hide_refuses_when_user_mismatch() {
        /*
         * ★★★★★ 这是本项最重要的测试。
         *
         * 场景：函数被错误地在提权 helper（真实用户）里调用。
         * 实测证明：真实用户可以改自己的 profile → 会把 home 变成隐藏。
         *
         * → 必须拒绝执行。
         */
        let mut b = MockBackend::new()
            .as_user("NJHTR")                    // 当前是真实用户
            .with_profile(r"C:\Users\NJHTR")     // 真实用户的 home
            .with_attrs(r"C:\Users\NJHTR", 0);   // 普通目录

        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");

        assert!(
            r.is_refused(),
            "★★★★★ 用户不匹配时必须**拒绝**（否则会隐藏真实用户的 home），实际: {r:?}"
        );
        match r {
            ProfileHideOutcome::Refused { reason } => {
                assert!(reason.contains("NJHTR"), "应说明当前用户，实际: {reason}");
                assert!(reason.contains("JlcSandboxOffline"), "应说明期望用户");
            }
            _ => unreachable!(),
        }
        /* ★ 最关键：绝不能写属性 */
        assert!(
            !b.calls.iter().any(|c| c.starts_with("write_attrs:")),
            "★★★★★ 拒绝时绝不能写属性，实际调用: {:?}",
            b.calls
        );
    }

    #[test]
    fn profile_hide_refuses_case_insensitive_mismatch() {
        let mut b = MockBackend::new()
            .as_user("someoneelse")
            .with_profile(r"C:\Users\someoneelse")
            .with_attrs(r"C:\Users\someoneelse", 0);
        assert!(hide_current_user_profile_dir(&mut b, "JlcSandboxOffline").is_refused());
    }

    #[test]
    fn profile_hide_allows_case_insensitive_match() {
        /* 大小写不同但同一个用户 → 应允许 */
        let mut b = MockBackend::new()
            .as_user("jlcsandboxoffline")
            .with_profile(r"C:\Users\JlcSandboxOffline")
            .with_attrs(r"C:\Users\JlcSandboxOffline", 0);

        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");
        assert!(
            r.is_hidden_or_already(),
            "★ 大小写不同但是同一用户 → 应允许，实际: {r:?}"
        );
    }

    #[test]
    fn profile_hide_sets_hidden_and_system() {
        let mut b = MockBackend::new()
            .as_user("JlcSandboxOffline")
            .with_profile(r"C:\Users\JlcSandboxOffline")
            .with_attrs(r"C:\Users\JlcSandboxOffline", 0x10 /* DIRECTORY */);

        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");

        match r {
            ProfileHideOutcome::Hidden {
                path,
                old_attrs,
                new_attrs,
            } => {
                assert_eq!(path, r"C:\Users\JlcSandboxOffline");
                assert_eq!(old_attrs, 0x10);
                assert_eq!(
                    new_attrs & PROFILE_HIDDEN_ATTRS,
                    PROFILE_HIDDEN_ATTRS,
                    "★★ 必须同时设 HIDDEN 与 SYSTEM"
                );
                assert_eq!(
                    new_attrs & 0x10,
                    0x10,
                    "★ 必须保留原有属性位（不能清掉 DIRECTORY）"
                );
            }
            other => panic!("应 Hidden，实际 {other:?}"),
        }
    }

    #[test]
    fn profile_hide_skips_when_already_hidden() {
        let mut b = MockBackend::new()
            .as_user("JlcSandboxOffline")
            .with_profile(r"C:\Users\JlcSandboxOffline")
            .with_attrs(r"C:\Users\JlcSandboxOffline", PROFILE_HIDDEN_ATTRS);

        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");
        assert_eq!(r, ProfileHideOutcome::AlreadyHidden);
        assert!(
            !b.calls.iter().any(|c| c.starts_with("write_attrs:")),
            "★ 已隐藏不该重写"
        );
    }

    #[test]
    fn profile_hide_skips_when_profile_missing() {
        /*
         * 来源：codex hide_users.rs:87-89 —— profile 首次登录后才创建。
         * 不存在 → 跳过（不是错误）。
         */
        let mut b = MockBackend::new()
            .as_user("JlcSandboxOffline")
            .with_profile(r"C:\Users\JlcSandboxOffline");
        /* 不预先 with_attrs → read_attributes 会报「不存在」 */

        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");
        assert!(
            matches!(r, ProfileHideOutcome::Skipped { .. }),
            "★ profile 不存在应 Skipped（首次登录后才有），实际: {r:?}"
        );
        assert!(!r.is_refused());
    }

    #[test]
    fn profile_hide_records_failure_without_panic() {
        let mut b = MockBackend::new()
            .as_user("JlcSandboxOffline")
            .with_profile(r"C:\Users\JlcSandboxOffline")
            .with_attrs(r"C:\Users\JlcSandboxOffline", 0);
        b.fail_write_attrs = true;

        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");
        assert!(matches!(r, ProfileHideOutcome::Failed { .. }));
    }

    #[test]
    fn profile_hide_refuses_when_username_unreadable() {
        let mut b = MockBackend::new();
        b.username = Err("读不到".to_string());
        let r = hide_current_user_profile_dir(&mut b, "JlcSandboxOffline");
        assert!(r.is_refused(), "★ 读不到用户名时也必须拒绝（不能猜）");
    }

    /* ── restore_profile_attributes ── */

    #[test]
    fn restore_removes_hidden_and_system() {
        let mut b = MockBackend::new()
            .as_user("JlcSandboxOffline")
            .with_profile(r"C:\Users\JlcSandboxOffline")
            .with_attrs(r"C:\Users\JlcSandboxOffline", PROFILE_HIDDEN_ATTRS | 0x10);

        let r = restore_profile_attributes(&mut b, "JlcSandboxOffline").expect("应成功");
        match r {
            RestoreOutcome::Restored { new_attrs, .. } => {
                assert_eq!(new_attrs & PROFILE_HIDDEN_ATTRS, 0, "★ 应去掉 HIDDEN|SYSTEM");
                assert_eq!(new_attrs & 0x10, 0x10, "★ 应保留其它位");
            }
            other => panic!("应 Restored，实际 {other:?}"),
        }
    }

    #[test]
    fn restore_refuses_when_user_mismatch() {
        let mut b = MockBackend::new()
            .as_user("NJHTR")
            .with_profile(r"C:\Users\NJHTR")
            .with_attrs(r"C:\Users\NJHTR", PROFILE_HIDDEN_ATTRS);

        let r = restore_profile_attributes(&mut b, "JlcSandboxOffline");
        assert!(r.is_err(), "★★★ 用户不匹配时也必须拒绝（对称保护）");
        assert!(
            !b.calls.iter().any(|c| c.starts_with("write_attrs:")),
            "★★★ 拒绝时绝不能写属性"
        );
    }

    #[test]
    fn restore_on_normal_attrs_is_noop() {
        let mut b = MockBackend::new()
            .as_user("JlcSandboxOffline")
            .with_profile(r"C:\Users\JlcSandboxOffline")
            .with_attrs(r"C:\Users\JlcSandboxOffline", 0x10);

        let r = restore_profile_attributes(&mut b, "JlcSandboxOffline").expect("应成功");
        assert_eq!(r, RestoreOutcome::AlreadyNormal);
        assert!(!b.calls.iter().any(|c| c.starts_with("write_attrs:")));
    }

    /* ── summarize ── */

    #[test]
    fn summarize_includes_all_parts() {
        let hide = HideOutcome {
            written: vec!["A".into()],
            already_hidden: vec!["B".into()],
            failures: vec!["C 失败".into()],
        };
        let profile = ProfileHideOutcome::Hidden {
            path: "P".into(),
            old_attrs: 0,
            new_attrs: 6,
        };
        let unhide = UnhideOutcome {
            deleted: vec!["D".into()],
            already_clean: vec!["E".into()],
        };

        let m = summarize(&hide, &profile, Some(&unhide));
        assert!(m.contains_key("userlist_hidden"));
        assert!(m.contains_key("userlist_already_hidden"));
        assert!(m.contains_key("userlist_failures"));
        assert!(m.contains_key("profile"));
        assert!(m.contains_key("unhide_deleted"));
        assert!(m.contains_key("unhide_already_clean"));
    }

    #[test]
    fn summary_omits_empty_sections() {
        let m = summarize(
            &HideOutcome::default(),
            &ProfileHideOutcome::AlreadyHidden,
            None,
        );
        assert!(m.is_empty(), "空结果不该产生条目，实际: {m:?}");
    }

    /* ── note ── */

    #[test]
    fn refused_note_is_prominent() {
        let r = ProfileHideOutcome::Refused {
            reason: "x".into(),
        };
        let n = r.note().expect("应有 note");
        assert!(n.contains('★'), "★★ 拒绝必须醒目（含 ★ 标记）");
    }

    #[test]
    fn already_hidden_has_no_note() {
        assert!(ProfileHideOutcome::AlreadyHidden.note().is_none());
    }
}
