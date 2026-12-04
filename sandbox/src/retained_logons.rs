//! I6：保留清理进程自己的登录会话（防止 LUID 回收）。
//!
//! 〔为什么需要〕
//! 卸载流程必须先停掉一切沙箱工作：
//! ```text
//! ① 禁用沙箱账号（新登录被拒）
//! ② 停掉所有沙箱账号的进程
//! ③ 释放所有沙箱登录令牌
//! ④ 才能删资源（文件/ACL/WFP/账号）
//! ```
//!
//! **但「停掉所有」是错的** —— 清理工作**自己**也是以沙箱账号身份跑的：
//! 取消 ACL 授权时需要能访问被授权的目录；若清理进程没有那个身份
//! → 撤销 ACL 可能失败。
//!
//! **→ 必须「停掉所有，但保留清理进程自己的登录」。**
//!
//! 〔源码依据〕
//! codex `uninstall_windows/retained_logons.rs`（73 行）：
//!   · `:19`（三个平行 Vec）
//!   · `:21`（★★★★★ **注释**："Keeping each token open prevents its AuthenticationId
//!     from being recycled."）
//!   · `:28`（`capture`）
//!   · `:30`（`ensure!(tokens.len() <= 2)`）
//!   · `:34`（`try_clone_to_owned`）
//!   · `:36`（SID 校验）
//!   · `:48`（`GetTokenInformation(TokenStatistics)`）
//!   · `:64`（`contains`）
//!   · `:68`（`contains_sid`）
//!
//! 〔★★★ 实测依据（`probe_luid`，此前已跑）〕
//! | 实测 | 结果 |
//! |---|---|
//! | LUID 值 | `0x00000000:0x000482F4`（**稳定**，两次调用相同） |
//! | `TOKEN_STATISTICS` 大小 | **56 字节** |
//! | `TOKEN_STATISTICS` 是否含 `SessionId` | **不含** |
//!
//! **〔实测含义〕**
//! · LUID 在同一令牌上**稳定** → 可以拿它做身份比对
//! · 56 字节是**精确**的结构大小 → `returned` 校验必须用 56
//! · 没有 `SessionId` → **不能用会话 ID 做比对**，只能用 LUID
//!
//! 〔★★★★★ 本项最深的洞察〕
//! **「保留令牌」的目的不是「保持登录活跃」，而是「防止 LUID 复用」。**
//!
//! 〔为什么〕
//! Windows 的 `AuthenticationId`（LUID）在登录会话结束时**可能被回收**。
//! 若释放了令牌 → LUID 可能被**另一个登录**复用 →
//! 之后比对「这个 LUID 是不是我的」就会**误判**。
//!
//! **→ 持有句柄是「正确性前提」，不是资源管理技巧。**

use std::collections::BTreeSet;

/* ────────────────────────────────────────────────────────────
 * 一、★★★ LUID（本地唯一标识符）
 * ──────────────────────────────────────────────────────────── */

/// 一个登录会话的唯一标识（`AuthenticationId`）。
///
/// 〔★ 为什么自己定义而不是用 windows crate 的 `LUID`〕
/// 1. 需要 `Ord`（放进 `BTreeSet` 做去重）—— `windows::LUID` 没有
/// 2. 需要 `Debug` 显示成 `0x00000000:0x000482F4`（实测格式）
/// 3. 纯数据，可在无 Windows API 的测试里构造
///
/// 〔★ 字段照 `LUID` 定义：两个 u32〕
/// `LowPart` / `HighPart` —— **顺序重要**：`LUID` 里 `LowPart` 在前。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct AuthId {
    /// 低 32 位。
    ///
    /// 〔★ 为什么 `LowPart` 在前〕
    /// `windows::Win32::Foundation::LUID` 的字段顺序就是
    /// `{ LowPart: u32, HighPart: i32 }` —— 照抄以保证 ABI 兼容。
    pub low: u32,
    /// 高 32 位。
    ///
    /// 〔★ 注意：原始类型是 `i32`（有符号）〕
    /// 但 LUID 是**不透明标识符**，不参与算术 →
    /// 我方用 `u32` 存储（避免符号问题），转换时按位解释。
    pub high: u32,
}

impl AuthId {
    /// 构造。
    pub const fn new(low: u32, high: u32) -> Self {
        Self { low, high }
    }

    /// 从 `LUID` 的原始字节转换（8 字节：low 在前，小端）。
    pub fn from_luid_bytes(bytes: &[u8; 8]) -> Self {
        Self {
            low: u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            high: u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
        }
    }

    /// 转成 `LUID` 的原始字节（8 字节）。
    pub fn to_luid_bytes(&self) -> [u8; 8] {
        let mut out = [0u8; 8];
        out[0..4].copy_from_slice(&self.low.to_le_bytes());
        out[4..8].copy_from_slice(&self.high.to_le_bytes());
        out
    }

    /// 格式化成 `0x00000000:0x000482F4`。
    ///
    /// 〔★ 为什么用这个格式〕
    /// 实测 `probe_luid` 打印的是 `0x00000000:0x000482F4` ——
    /// 照抄便于与实测输出对照。
    pub fn display(&self) -> String {
        format!("0x{:08X}:0x{:08X}", self.high, self.low)
    }
}

impl std::fmt::Display for AuthId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.display())
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★★★ 保留的登录（防 LUID 回收）
 * ──────────────────────────────────────────────────────────── */

/// 最多保留的登录数（对应 offline + online 两个账号）。
///
/// 来源：codex `retained_logons.rs:30`（`ensure!(tokens.len() <= 2)`）
pub const MAX_RETAINED_LOGONS: usize = 2;

/// 一条保留的登录记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RetainedLogin {
    /// 账号 SID（字符串形式，如 `S-1-5-21-...-1001`）。
    pub sid: String,
    /// 登录会话 ID。
    pub auth_id: AuthId,
    /// 令牌句柄是否有效。
    ///
    /// 〔★★★ 为什么把「句柄有效」作为一个字段〕
    /// 因为**持有句柄是正确性前提**（防 LUID 回收）。
    /// 若句柄失效 → LUID 可能已被复用 → 比对结果**不可信**。
    /// → 必须显式追踪。
    pub token_held: bool,
}

/// 一组「保留的登录」（只有清理进程自己的）。
///
/// 来源：codex `retained_logons.rs:19`（`RetainedLogons`）
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RetainedLogons {
    logins: Vec<RetainedLogin>,
}

impl RetainedLogons {
    /// 空集合。
    pub fn empty() -> Self {
        Self::default()
    }

    /// 当前保留的登录数。
    pub fn len(&self) -> usize {
        self.logins.len()
    }

    pub fn is_empty(&self) -> bool {
        self.logins.is_empty()
    }

    /// 所有保留的登录（只读）。
    pub fn logins(&self) -> &[RetainedLogin] {
        &self.logins
    }

    /// ★ 捕获保留的登录。
    ///
    /// 来源：codex `retained_logons.rs:28`（`capture`）
    ///
    /// # ★★★ 四重校验（逐条对照 codex）
    ///
    /// 1. **数量上限** —— `ensure!(tokens.len() <= 2)`
    ///    〔为什么〕我方只有 offline + online 两个沙箱账号 →
    ///    超过 2 个说明传入错了。
    ///
    /// 2. **SID 必须是受管沙箱账号** —— `users.sids().any(|c| c == sid)`
    ///    〔为什么〕防止把**别人的登录**当成自己的保留下来 →
    ///    该停的没停 → 删账号失败。
    ///
    /// 3. **SID 不能重复** —— `!retained.sids.contains(&sid)`
    ///    〔为什么〕重复的 SID 意味着同一个账号有两个令牌 →
    ///    只保留一个就够（多保留会掩盖「令牌泄漏」）。
    ///
    /// 4. **必须有有效的 `AuthenticationId`**
    ///    〔为什么〕没有 LUID 就无法做后续比对。
    ///
    /// # 参数
    /// - `candidates`：候选（每个是 `(sid, auth_id, token_held)`）
    /// - `managed_sids`：受管沙箱账号的 SID 列表
    pub fn capture(
        candidates: &[RetainedLogin],
        managed_sids: &[String],
    ) -> Result<Self, String> {
        /* ① 数量上限 */
        if candidates.len() > MAX_RETAINED_LOGONS {
            return Err(format!(
                "★★ 保留的清理令牌太多：{} 个（上限 {MAX_RETAINED_LOGONS}，\
                 因为我方只有 offline + online 两个沙箱账号）",
                candidates.len()
            ));
        }

        let mut retained = Self::default();

        for cand in candidates {
            /* ② SID 必须是受管沙箱账号 */
            if !managed_sids.iter().any(|m| m == &cand.sid) {
                return Err(format!(
                    "★★★ 清理令牌的身份不是受管沙箱账号：{} —— \
                     拒绝保留（否则该停的没停，删账号会失败）",
                    cand.sid
                ));
            }

            /* ③ SID 不能重复 */
            if retained.logins.iter().any(|r| r.sid == cand.sid) {
                return Err(format!(
                    "★★ 重复的账号 SID：{} —— 同一账号只保留一个登录即可",
                    cand.sid
                ));
            }

            /* ④ 必须有有效句柄（防 LUID 回收的前提） */
            if !cand.token_held {
                return Err(format!(
                    "★★★ 账号 {} 的令牌句柄无效 —— \
                     无法保证 LUID 不被回收（比对结果不可信）",
                    cand.sid
                ));
            }

            retained.logins.push(cand.clone());
        }

        Ok(retained)
    }

    /// ★ 某个 LUID 是否是「保留的」（即属于清理进程自己）。
    ///
    /// 来源：codex `retained_logons.rs:64`（`contains`）
    ///
    /// 〔★★★ 用途〕
    /// 停进程时：**若该进程的 LUID 是保留的 → 跳过**（那是我们自己）。
    pub fn contains(&self, id: AuthId) -> bool {
        self.logins.iter().any(|r| r.auth_id == id)
    }

    /// ★ 某个 SID 是否是「保留的」。
    ///
    /// 来源：codex `retained_logons.rs:68`（`contains_sid`）
    pub fn contains_sid(&self, sid: &str) -> bool {
        self.logins.iter().any(|r| r.sid == sid)
    }

    /// 所有保留的 LUID（便于批量比对）。
    pub fn auth_ids(&self) -> BTreeSet<AuthId> {
        self.logins.iter().map(|r| r.auth_id).collect()
    }

    /// 所有保留的 SID。
    pub fn sids(&self) -> BTreeSet<&str> {
        self.logins.iter().map(|r| r.sid.as_str()).collect()
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、★★ 停进程时的判定（本项的实用入口）
 * ──────────────────────────────────────────────────────────── */

/// 一个待停止的进程的身份。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessIdentity {
    /// 进程 PID（仅用于报告）。
    pub pid: u32,
    /// 该进程令牌的 `AuthenticationId`。
    pub auth_id: AuthId,
    /// 该进程令牌的账号 SID。
    pub sid: String,
}

/// 是否应该停掉这个进程。
///
/// # ★★★ 判定逻辑（本项的核心）
///
/// ```text
/// 若 SID 不是沙箱账号        → 不停（不是我们管的）
/// 若 LUID 是保留的           → 不停（那是清理进程自己）
/// 否则（沙箱账号 + 非保留）   → **停**
/// ```
///
/// 〔★★★ 两个失败方向（都不能错）〕
/// | 错误方向 | 后果 |
/// |---|---|
/// | **漏识别**（把自己的登录也停了） | 清理进程被杀 → **卸载中断** |
/// | **多识别**（把别人的登录当成自己的） | 该停的没停 → **删账号失败** |
///
/// 〔★ 为什么用 SID + LUID 双重判定〕
/// · 只用 SID → 无法区分「同一账号的不同登录（含清理进程自己的）」
/// · 只用 LUID → 若 LUID 已被复用 → 误判
/// **→ 两者结合：SID 确定「是不是沙箱账号」，LUID 确定「是不是自己」。**
pub fn should_stop_process(
    proc: &ProcessIdentity,
    retained: &RetainedLogons,
    managed_sids: &[String],
) -> bool {
    /* ① 不是沙箱账号 → 不是我们管的 */
    if !managed_sids.iter().any(|m| m == &proc.sid) {
        return false;
    }

    /* ② LUID 是保留的 → 那是清理进程自己，不能停 */
    if retained.contains(proc.auth_id) {
        return false;
    }

    /* ③ 沙箱账号 + 非保留 → 停 */
    true
}

/// 停进程的判定结果（带原因，便于日志与排查）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StopDecision {
    /// 停（沙箱账号的普通进程）。
    Stop,
    /// 不停（不是沙箱账号）。
    SkipNotSandbox,
    /// 不停（是清理进程自己）。
    SkipRetained,
}

impl StopDecision {
    pub fn should_stop(&self) -> bool {
        matches!(self, Self::Stop)
    }

    pub fn explain(&self) -> &'static str {
        match self {
            Self::Stop => "停掉（沙箱账号的普通进程）",
            Self::SkipNotSandbox => "跳过（不是沙箱账号的进程）",
            Self::SkipRetained => "跳过（是清理进程自己的登录）",
        }
    }
}

/// 带原因的判定（推荐入口）。
pub fn classify_process(
    proc: &ProcessIdentity,
    retained: &RetainedLogons,
    managed_sids: &[String],
) -> StopDecision {
    if !managed_sids.iter().any(|m| m == &proc.sid) {
        return StopDecision::SkipNotSandbox;
    }
    if retained.contains(proc.auth_id) {
        return StopDecision::SkipRetained;
    }
    StopDecision::Stop
}

#[cfg(test)]
mod tests {
    use super::*;

    const SID_OFFLINE: &str = "S-1-5-21-2887661618-265406727-1701517342-1001";
    const SID_ONLINE: &str = "S-1-5-21-2887661618-265406727-1701517342-1002";
    const SID_REAL_USER: &str = "S-1-5-21-999999-888888-777777-1001";

    fn managed() -> Vec<String> {
        vec![SID_OFFLINE.to_string(), SID_ONLINE.to_string()]
    }

    fn login(sid: &str, id: AuthId) -> RetainedLogin {
        RetainedLogin {
            sid: sid.to_string(),
            auth_id: id,
            token_held: true,
        }
    }

    /* ── AuthId ── */

    #[test]
    fn auth_id_display_matches_probe_format() {
        /*
         * 实测 probe_luid 打印 `0x00000000:0x000482F4` →
         * display() 必须一致（便于与实测输出对照）。
         */
        let id = AuthId::new(0x0004_82F4, 0x0000_0000);
        assert_eq!(id.display(), "0x00000000:0x000482F4");
        assert_eq!(format!("{id}"), "0x00000000:0x000482F4");
    }

    #[test]
    fn auth_id_byte_roundtrip() {
        let id = AuthId::new(0x1234_5678, 0x9ABC_DEF0);
        let bytes = id.to_luid_bytes();
        assert_eq!(AuthId::from_luid_bytes(&bytes), id, "字节往返必须无损");
    }

    #[test]
    fn auth_id_bytes_are_low_first() {
        /*
         * ★ LUID 的字节布局是 LowPart 在前（小端）。
         * 若顺序错了 → 与 Windows 交换数据时会算错 LUID。
         */
        let id = AuthId::new(0x0004_82F4, 0x0000_0000);
        let bytes = id.to_luid_bytes();
        assert_eq!(&bytes[0..4], &0x0004_82F4u32.to_le_bytes(), "★ LowPart 在前");
        assert_eq!(&bytes[4..8], &0x0000_0000u32.to_le_bytes(), "HighPart 在后");
    }

    #[test]
    fn auth_id_is_ordered() {
        /* 需要 Ord 才能放进 BTreeSet 去重 */
        let a = AuthId::new(1, 0);
        let b = AuthId::new(2, 0);
        let mut set = BTreeSet::new();
        set.insert(b);
        set.insert(a);
        assert_eq!(set.len(), 2);
        assert_eq!(set.iter().next(), Some(&a));
    }

    /* ── ★★★ capture 的四重校验 ── */

    #[test]
    fn capture_accepts_valid_two_logins() {
        let cands = vec![
            login(SID_OFFLINE, AuthId::new(0x1111, 0)),
            login(SID_ONLINE, AuthId::new(0x2222, 0)),
        ];
        let r = RetainedLogons::capture(&cands, &managed()).expect("应成功");
        assert_eq!(r.len(), 2);
        assert!(!r.is_empty());
    }

    #[test]
    fn capture_accepts_empty() {
        let r = RetainedLogons::capture(&[], &managed()).expect("空集合应成功");
        assert!(r.is_empty());
        assert_eq!(r.len(), 0);
    }

    #[test]
    fn capture_rejects_more_than_two() {
        /*
         * ★ codex :30 `ensure!(tokens.len() <= 2)`
         */
        let cands = vec![
            login(SID_OFFLINE, AuthId::new(1, 0)),
            login(SID_ONLINE, AuthId::new(2, 0)),
            login("S-1-5-21-1-2-3-4", AuthId::new(3, 0)),
        ];
        let r = RetainedLogons::capture(&cands, &managed());
        assert!(r.is_err(), "★★ 超过 2 个必须被拒");
        assert!(r.unwrap_err().contains("太多"));
    }

    #[test]
    fn capture_rejects_non_managed_sid() {
        /*
         * ★★★ 这是一条关键的安全校验。
         * 若把**别人的登录**当成自己的保留下来 →
         * 该停的没停 → 删账号失败。
         */
        let cands = vec![login(SID_REAL_USER, AuthId::new(1, 0))];
        let r = RetainedLogons::capture(&cands, &managed());
        assert!(r.is_err(), "★★★ 非沙箱账号的 SID 必须被拒");
        let msg = r.unwrap_err();
        assert!(msg.contains("不是受管沙箱账号"), "错误应说明原因: {msg}");
        assert!(msg.contains("删账号会失败"), "★ 应说明后果: {msg}");
    }

    #[test]
    fn capture_rejects_duplicate_sid() {
        let cands = vec![
            login(SID_OFFLINE, AuthId::new(1, 0)),
            login(SID_OFFLINE, AuthId::new(2, 0)), /* 同 SID 不同 LUID */
        ];
        let r = RetainedLogons::capture(&cands, &managed());
        assert!(r.is_err(), "★★ 重复 SID 必须被拒");
        assert!(r.unwrap_err().contains("重复"));
    }

    #[test]
    fn capture_rejects_invalid_token_handle() {
        /*
         * ★★★ 句柄无效 → LUID 可能已被回收 → 比对不可信。
         */
        let mut cand = login(SID_OFFLINE, AuthId::new(1, 0));
        cand.token_held = false;

        let r = RetainedLogons::capture(&[cand], &managed());
        assert!(r.is_err(), "★★★ 句柄无效必须被拒");
        let msg = r.unwrap_err();
        assert!(msg.contains("句柄无效"), "错误应说明原因: {msg}");
        assert!(msg.contains("LUID"), "★ 应说明 LUID 风险: {msg}");
    }

    #[test]
    fn capture_rejects_any_invalid_in_batch() {
        /*
         * ★★ 一批里只要有一个无效 → 整批拒绝（不能「部分保留」）。
         */
        let mut bad = login(SID_ONLINE, AuthId::new(2, 0));
        bad.token_held = false;
        let cands = vec![login(SID_OFFLINE, AuthId::new(1, 0)), bad];

        assert!(RetainedLogons::capture(&cands, &managed()).is_err());
    }

    /* ── ★★ contains ── */

    #[test]
    fn contains_matches_retained_luid() {
        let cands = vec![login(SID_OFFLINE, AuthId::new(0x1111, 0))];
        let r = RetainedLogons::capture(&cands, &managed()).unwrap();

        assert!(r.contains(AuthId::new(0x1111, 0)), "★ 应匹配");
        assert!(!r.contains(AuthId::new(0x2222, 0)), "★ 不匹配");
    }

    #[test]
    fn contains_is_exact_not_prefix() {
        /*
         * ★★★ 精确匹配（不是前缀/近似）。
         * 若 high/low 任一不同 → 不是同一个登录。
         */
        let cands = vec![login(SID_OFFLINE, AuthId::new(0x1111, 0x0))];
        let r = RetainedLogons::capture(&cands, &managed()).unwrap();

        assert!(!r.contains(AuthId::new(0x1111, 0x1)), "★★ HighPart 不同不算匹配");
        assert!(!r.contains(AuthId::new(0x1112, 0x0)), "★★ LowPart 不同不算匹配");
    }

    #[test]
    fn contains_sid_matches() {
        let cands = vec![login(SID_OFFLINE, AuthId::new(1, 0))];
        let r = RetainedLogons::capture(&cands, &managed()).unwrap();

        assert!(r.contains_sid(SID_OFFLINE));
        assert!(!r.contains_sid(SID_ONLINE));
        assert!(!r.contains_sid(SID_REAL_USER));
    }

    #[test]
    fn empty_retained_contains_nothing() {
        let r = RetainedLogons::empty();
        assert!(!r.contains(AuthId::new(0, 0)));
        assert!(!r.contains_sid(SID_OFFLINE));
        assert!(r.auth_ids().is_empty());
        assert!(r.sids().is_empty());
    }

    #[test]
    fn auth_ids_and_sids_collect_all() {
        let cands = vec![
            login(SID_OFFLINE, AuthId::new(1, 0)),
            login(SID_ONLINE, AuthId::new(2, 0)),
        ];
        let r = RetainedLogons::capture(&cands, &managed()).unwrap();

        assert_eq!(r.auth_ids().len(), 2);
        assert_eq!(r.sids().len(), 2);
        assert!(r.auth_ids().contains(&AuthId::new(1, 0)));
        assert!(r.sids().contains(SID_ONLINE));
    }

    /* ── ★★★ 停进程判定（本项核心）── */

    #[test]
    fn stops_sandbox_process_with_non_retained_auth() {
        /*
         * 沙箱账号 + 非保留的 LUID → **停**（这是普通沙箱进程）。
         */
        let retained = RetainedLogons::capture(
            &[login(SID_OFFLINE, AuthId::new(0x1111, 0))],
            &managed(),
        ).unwrap();

        let proc = ProcessIdentity {
            pid: 1234,
            auth_id: AuthId::new(0x9999, 0), /* 不同的 LUID */
            sid: SID_OFFLINE.to_string(),
        };

        assert!(should_stop_process(&proc, &retained, &managed()), "★★ 应停");
        assert_eq!(
            classify_process(&proc, &retained, &managed()),
            StopDecision::Stop
        );
    }

    #[test]
    fn skips_retained_process() {
        /*
         * ★★★★★ 这是本项最重要的测试。
         *
         * 若把清理进程自己停了 → **卸载中断**。
         */
        let retained_id = AuthId::new(0x1111, 0);
        let retained = RetainedLogons::capture(
            &[login(SID_OFFLINE, retained_id)],
            &managed(),
        ).unwrap();

        let proc = ProcessIdentity {
            pid: 1,
            auth_id: retained_id, /* ← 是保留的 */
            sid: SID_OFFLINE.to_string(),
        };

        assert!(
            !should_stop_process(&proc, &retained, &managed()),
            "★★★★★ 清理进程自己不能被停（否则卸载中断）"
        );
        assert_eq!(
            classify_process(&proc, &retained, &managed()),
            StopDecision::SkipRetained
        );
    }

    #[test]
    fn skips_non_sandbox_process() {
        /*
         * 不是沙箱账号 → 不是我们管的（可能是用户自己的程序）。
         */
        let retained = RetainedLogons::empty();
        let proc = ProcessIdentity {
            pid: 42,
            auth_id: AuthId::new(0x5555, 0),
            sid: SID_REAL_USER.to_string(),
        };

        assert!(
            !should_stop_process(&proc, &retained, &managed()),
            "★★ 不能停非沙箱账号的进程"
        );
        assert_eq!(
            classify_process(&proc, &retained, &managed()),
            StopDecision::SkipNotSandbox
        );
    }

    #[test]
    fn both_retained_logins_are_skipped() {
        /*
         * 两个账号各有一个保留登录 → 两个都不能停。
         */
        let id_off = AuthId::new(0x1111, 0);
        let id_on = AuthId::new(0x2222, 0);
        let retained = RetainedLogons::capture(
            &[login(SID_OFFLINE, id_off), login(SID_ONLINE, id_on)],
            &managed(),
        ).unwrap();

        for (sid, id) in [(SID_OFFLINE, id_off), (SID_ONLINE, id_on)] {
            let proc = ProcessIdentity {
                pid: 1,
                auth_id: id,
                sid: sid.to_string(),
            };
            assert!(
                !should_stop_process(&proc, &retained, &managed()),
                "★★ {sid} 的保留登录不能停"
            );
        }
    }

    #[test]
    fn stopping_other_login_of_same_account() {
        /*
         * ★★★ 关键场景：**同一账号**的另一个登录（不是保留的）必须停。
         *
         * 这验证了「SID + LUID 双重判定」的必要性：
         * 只用 SID → 会把同一账号的所有登录都跳过（错）
         * → 必须用 LUID 区分。
         */
        let retained_id = AuthId::new(0x1111, 0);
        let retained = RetainedLogons::capture(
            &[login(SID_OFFLINE, retained_id)],
            &managed(),
        ).unwrap();

        let other_login = ProcessIdentity {
            pid: 999,
            auth_id: AuthId::new(0x7777, 0), /* 同账号，不同登录 */
            sid: SID_OFFLINE.to_string(),
        };

        assert!(
            should_stop_process(&other_login, &retained, &managed()),
            "★★★ 同账号的其它登录必须停（否则删账号失败）"
        );
    }

    /* ── StopDecision ── */

    #[test]
    fn stop_decision_explanations_differ() {
        let a = StopDecision::Stop.explain();
        let b = StopDecision::SkipNotSandbox.explain();
        let c = StopDecision::SkipRetained.explain();
        assert_ne!(a, b);
        assert_ne!(b, c);
        assert_ne!(a, c);
        assert!(!a.is_empty());
    }

    #[test]
    fn stop_decision_should_stop_only_for_stop() {
        assert!(StopDecision::Stop.should_stop());
        assert!(!StopDecision::SkipNotSandbox.should_stop());
        assert!(!StopDecision::SkipRetained.should_stop());
    }

    /* ── ★★★ 两个失败方向的对照 ── */

    #[test]
    fn both_failure_directions_are_covered() {
        /*
         * ★★★ 本项的核心：两个失败方向都不能错。
         *
         * ① 漏识别（把自己的登录也停了）→ 卸载中断
         *    → 由 skips_retained_process 覆盖
         * ② 多识别（把别人的登录当成自己的）→ 删账号失败
         *    → 由 stopping_other_login_of_same_account 覆盖
         */
        let retained_id = AuthId::new(0x1111, 0);
        let retained = RetainedLogons::capture(
            &[login(SID_OFFLINE, retained_id)],
            &managed(),
        ).unwrap();

        /* ① 漏识别检查 */
        let self_proc = ProcessIdentity {
            pid: 1,
            auth_id: retained_id,
            sid: SID_OFFLINE.to_string(),
        };
        assert!(
            !should_stop_process(&self_proc, &retained, &managed()),
            "① 不能漏识别（停了自己）"
        );

        /* ② 多识别检查 */
        let other_proc = ProcessIdentity {
            pid: 2,
            auth_id: AuthId::new(0x7777, 0),
            sid: SID_OFFLINE.to_string(),
        };
        assert!(
            should_stop_process(&other_proc, &retained, &managed()),
            "② 不能多识别（把别人的当成自己的）"
        );
    }

    #[test]
    fn max_retained_is_two() {
        assert_eq!(MAX_RETAINED_LOGONS, 2, "照 codex :30（offline + online）");
    }
}
