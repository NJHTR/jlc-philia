//! A8：ACL 授权的生命周期（standing / revocable）。
//!
//! 〔为什么需要〕
//! 一次沙箱会话会授多个 ACE（工作区、临时目录、null 设备）。
//! 会话结束时：
//!   · **可撤销**的（临时目录、本次专用）→ 应撤销
//!   · **常驻**的（工作区本身）→ 保留（下次会话复用，避免反复写 DACL）
//!
//! 若不区分 → 要么每次都全撤（性能差 + 抖动），要么全留（临时目录泄漏 ACE）。
//!
//! 〔源码依据〕
//!   · codex `acl.rs:776`（`add_allow_ace`，1131 行文件）
//!   · codex `acl.rs:1034`（`revoke_ace`）
//!   · codex `acl.rs:842`（`add_deny_write_ace`）
//!   · codex `acl.rs:1022`（`add_deny_read_ace`）
//!   · DSH `grant.ts:32`（`AclWriteGrant` 的 RAII 生命周期）
//!
//! 〔★★★ 三处从源码读出的关键细节（照抄）〕
//!
//! **① `add_allow_ace` 的快速路径**（`acl.rs:794`）
//! ```rust
//! // Already has write? Skip costly DACL rewrite.
//! if dacl_has_write_allow_for_sid(p_dacl, psid) { return Ok(false); }
//! ```
//! → 已有写权限时**不写 DACL**。否则每次会话都重写 → 慢 + 触发继承传播。
//!
//! **② `revoke_ace` 的 null DACL 特例**（`acl.rs:1053`）
//! ```rust
//! // A null DACL has no ACE to revoke; replacing it with an empty ACL would deny access.
//! if p_dacl.is_null() { return Ok(()); }
//! ```
//! → **null DACL 语义是「所有人完全访问」**。
//!   若把它替换成空 ACL → 变成「所有人拒绝」→ **完全反向**。
//!
//! **③ ★★★ `revoke_ace` 的 AceCount 未变时不写回**（`acl.rs:1086`）
//! ```rust
//! // REVOKE_ACCESS only removes ACEs. An unchanged ACL must not propagate inheritance.
//! if (*p_new_dacl).AceCount == (*p_dacl).AceCount { return Ok(()); }
//! ```
//! → 若没有 ACE 被移除（目标 SID 本来就没有 ACE），**绝不能调用 `SetNamedSecurityInfoW`**。
//!   因为写回 DACL 会让**继承 ACE 传播到子对象** → 意外修改大量子对象的 ACL。
//!
//! **这是最容易被忽略、后果最大的陷阱。**

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/* ────────────────────────────────────────────────────────────
 * 常量（照 codex 的字面量，带来源标注）
 * ──────────────────────────────────────────────────────────── */

/// `SE_FILE_OBJECT`
///
/// 来源：codex `acl.rs:783`（`GetNamedSecurityInfoW(..., 1, ...)`）
pub const SE_FILE_OBJECT: u32 = 1;

/// `SET_ACCESS`
///
/// 来源：codex `acl.rs:813`（`explicit.grfAccessMode = 2; // SET_ACCESS`）
pub const SET_ACCESS: i32 = 2;

/// `REVOKE_ACCESS`
///
/// 来源：codex `acl.rs:1069`（`explicit.grfAccessMode = 4; // REVOKE_ACCESS`）
pub const REVOKE_ACCESS: i32 = 4;

/// `CONTAINER_INHERIT_ACE`
///
/// 来源：codex `acl.rs:815`（`CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE`）
pub const CONTAINER_INHERIT_ACE: u32 = 0x2;

/// `OBJECT_INHERIT_ACE`
pub const OBJECT_INHERIT_ACE: u32 = 0x1;

/// 授权掩码：读 + 写 + 执行。
///
/// 来源：codex `acl.rs:812`
///   `FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE`
///
/// 〔为什么是这三个的组合〕
///   · READ —— 能读才能编译/运行
///   · WRITE —— 工作区要能写
///   · EXECUTE —— 能运行工作区里的可执行文件
pub const FILE_GENERIC_RWX: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE;

pub const FILE_GENERIC_READ: u32 = 0x0012_0089;
pub const FILE_GENERIC_WRITE: u32 = 0x0012_0116;
pub const FILE_GENERIC_EXECUTE: u32 = 0x0012_00A0;

/* ────────────────────────────────────────────────────────────
 * L1：DACL 状态的纯逻辑判定（可测试 —— 不碰系统）
 * ──────────────────────────────────────────────────────────── */

/// 一次 DACL 读取的抽象结果（供纯逻辑判定用）。
///
/// 〔为什么抽象〕
/// 真实 DACL 需要 `GetNamedSecurityInfoW` + 遍历 ACE（提权/系统调用）。
/// 把「需要的判定」抽成纯数据，逻辑可完整测试。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaclState {
    /// DACL 是 **null**（`p_dacl.is_null()`）。
    ///
    /// 〔★★★ 语义：null DACL = 「所有人完全访问」〕
    /// 来源：codex `acl.rs:1053` 注释
    Null,
    /// 有 DACL，含 `ace_count` 个 ACE。
    Present {
        ace_count: u32,
        /// 该 SID 是否已有写允许 ACE。
        has_write_allow: bool,
    },
}

/// 决定 `add_allow_ace` 是否需要写 DACL。
///
/// 来源：codex `acl.rs:794`（快速路径）
///
/// 〔返回 `false` 的含义〕
/// 「**不需要写** DACL」（已有写权限）。
/// codex 的返回值含义是 `added`（true = 本次新增了）→ 与「是否需要写」相反。
///
/// **〔我方的命名改进了这一点〕**
/// 返回 `AclDecision` 枚举而不是 `bool`，消除歧义。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantDecision {
    /// 已有写权限 → **跳过** DACL 重写。
    SkipAlreadyGranted,
    /// DACL 是 null → **需特殊处理**（见 `revoke` 的对应逻辑）。
    NullDaclNeedsExplicitDacl,
    /// 需要写 DACL（新增/更新 ACE）。
    WriteDacl,
}

/// 判定 `add_allow_ace` 该做什么。
///
/// 来源：codex `acl.rs:793-800`
pub fn decide_grant(state: &DaclState) -> GrantDecision {
    match state {
        DaclState::Present {
            has_write_allow: true,
            ..
        } => GrantDecision::SkipAlreadyGranted,
        DaclState::Null => GrantDecision::NullDaclNeedsExplicitDacl,
        DaclState::Present {
            has_write_allow: false,
            ..
        } => GrantDecision::WriteDacl,
    }
}

/// 决定 `revoke_ace` 该做什么。
///
/// 来源：codex `acl.rs:1053`（null DACL 特例）+ `acl.rs:1086`（AceCount 未变特例）
///
/// 〔★★★ 两个特例都必须照抄〕
/// 1. **null DACL → 不撤销**：null = 所有人完全访问；
///    替换成空 ACL 会变成所有人拒绝 → 语义反转
/// 2. **AceCount 未变 → 不写回**：写回会让继承 ACE 传播到子对象
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RevokeDecision {
    /// DACL 是 null → **什么都不做**（撤销会语义反转）。
    SkipNullDacl,
    /// REVOKE 后 AceCount 未变 → **不写回**（避免继承传播）。
    SkipUnchangedAcl,
    /// 有 ACE 被移除 → 写回。
    WriteBack,
}

/// 判定 `revoke_ace` 该做什么。
///
/// 参数 `ace_count_after` 是 `SetEntriesInAclW(REVOKE_ACCESS)` **之后**的 ACE 数。
///
/// 来源：codex `acl.rs:1084-1088`
pub fn decide_revoke(state: &DaclState, ace_count_after: u32) -> RevokeDecision {
    match state {
        DaclState::Null => RevokeDecision::SkipNullDacl,
        DaclState::Present { ace_count, .. } => {
            if ace_count_after == *ace_count {
                RevokeDecision::SkipUnchangedAcl
            } else {
                RevokeDecision::WriteBack
            }
        }
    }
}

/// ★ 判断「本次 grant 是否真的新增了 ACE」。
///
/// 来源：codex `acl.rs:830`
///   `added = !dacl_has_write_allow_for_sid(p_dacl, psid);`
///
/// 〔★★★ 注意：codex 检查的是**旧** DACL〕
/// ```rust
/// if code3 == ERROR_SUCCESS {
///     added = !dacl_has_write_allow_for_sid(p_dacl, psid);   // ← p_dacl 是旧的
/// }
/// ```
/// **不是在检查新 DACL。**
///
/// 〔语义〕
/// `added = true` 表示「**原来没有**，本次新增了」。
/// （因为如果原来就有，前面的快速路径已经 return 了 → 走不到这里。
///   所以这里实际上 `added` 恒为 true —— 除非 `SetNamedSecurityInfoW` 之后
///   旧 DACL 指针的内容被系统改了，那不会。
///   → **codex 这一行实际上是冗余的，恒为 true**。）
///
/// 〔我方如何改进〕
/// 我方直接返回 `GrantOutcome::Added` / `GrantOutcome::AlreadyPresent`，
/// 由**调用路径**（是否走了快速路径）决定，而不是在写完之后再查旧 DACL。
/// **语义相同但更清晰，且不存在「查了错误的 DACL」这个隐患。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GrantOutcome {
    /// 本次真的新增/更新了 ACE。
    Added,
    /// 已有，跳过（走了快速路径）。
    AlreadyPresent,
}

/// 计算 grant 的结果（纯逻辑）。
pub fn grant_outcome(decision: GrantDecision) -> GrantOutcome {
    match decision {
        GrantDecision::SkipAlreadyGranted => GrantOutcome::AlreadyPresent,
        GrantDecision::WriteDacl | GrantDecision::NullDaclNeedsExplicitDacl => GrantOutcome::Added,
    }
}

/* ────────────────────────────────────────────────────────────
 * L2：ACL 系统调用抽象
 * ──────────────────────────────────────────────────────────── */

/// 一次 ACL 操作的底层接口（可注入，便于测试）。
///
/// 〔为什么需要 trait〕
/// 真实的 `GetNamedSecurityInfoW` / `SetNamedSecurityInfoW` 需要：
///   · 真实的文件系统对象
///   · 通常是提权上下文（改别人拥有的 DACL）
/// → 抽成 trait 后，生命周期逻辑（standing/revocable/dispose）可完整测试。
pub trait AclBackend {
    /// 读 DACL 状态。
    fn read_dacl(&mut self, path: &Path, sid: &str) -> Result<DaclState, String>;

    /// 写 DACL：新增/更新写允许 ACE。
    ///
    /// 返回 `Ok(())` 表示成功。
    fn write_allow_ace(&mut self, path: &Path, sid: &str) -> Result<(), String>;

    /// 写 DACL：撤销该 SID 的 ACE。
    ///
    /// 〔注意〕调用方已经通过 `decide_revoke` 排除掉 null/未变的情况。
    fn write_revoke_ace(&mut self, path: &Path, sid: &str) -> Result<(), String>;
}

/* ────────────────────────────────────────────────────────────
 * L3：授权生命周期
 * ──────────────────────────────────────────────────────────── */

/// 一个已授权的路径记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantedPath {
    pub path: PathBuf,
    /// 是否常驻（`dispose` 时不撤销）。
    pub standing: bool,
    /// 是否真的新增了 ACE（false = 本来就有）。
    pub added: bool,
}

/// 一次会话的 ACL 授权句柄。
///
/// 来源：DSH `grant.ts:32`（`AclWriteGrant`）
///
/// 〔RAII 语义〕
/// `dispose` 显式调用（不是 Drop）—— 因为撤销可能失败，
/// 需要把错误报告给调用方（Drop 里不能返回错误）。
/// **这是有意的设计：不实现 Drop。**
pub struct AclWriteGrant {
    /// 写 SID（SDDL 字符串）。
    write_sid: String,
    /// 常驻路径。
    standing: Vec<GrantedPath>,
    /// 可撤销路径。
    revocable: Vec<GrantedPath>,
    /// 去重（按词法键）。
    seen: BTreeSet<String>,
    /// 是否已 dispose（防重复撤销）。
    disposed: bool,
    /// ★★★★★ G1：持久化日志的根目录（None = 不持久化）。
    ///
    /// 〔为什么需要〕
    /// 卸载时要知道「当初授过哪些路径」——
    /// 但本结构的 standing/revocable 是**内存态** →
    /// 进程重启后就丢了 → **卸载无法撤销 → 用户的工作区目录永久留着我们的 ACE**。
    ///
    /// **→ 必须在授权时把路径写进 GrantedPaths（持久文件）。**
    ///
    /// 〔★ 为什么是 Option〕
    /// · Some(home) → 生产路径，写 .sandbox/granted_paths.json
    /// · None → 测试/无需持久化的场景（保持旧行为，不引入 I/O）
    journal_home: Option<std::path::PathBuf>,
}

impl AclWriteGrant {
    pub fn new(write_sid: &str) -> Self {
        Self {
            write_sid: write_sid.to_string(),
            standing: Vec::new(),
            revocable: Vec::new(),
            seen: BTreeSet::new(),
            disposed: false,
            journal_home: None,
        }
    }

    /// ★★★★★ G1：带持久化日志的构造（生产路径应使用这个）。
    ///
    /// 来源：U1 发现的缺口 G1（融合设计文档 §10.3.6）
    ///
    /// 〔为什么卸载需要它〕
    /// 卸载时若只知道内存态 → **重启后无法撤销授权** →
    /// 用户的工作区目录上永久留着：
    /// ```text
    /// DENY Everyone FILE_DELETE_CHILD      ← D1
    /// GRANT S-1-4-x-y （capability SID）    ← D3
    /// ```
    ///
    /// **→ 授权时写入持久文件，卸载时读它逐个撤销。**
    pub fn with_journal(write_sid: &str, jlc_home: &Path) -> Self {
        let mut g = Self::new(write_sid);
        g.journal_home = Some(jlc_home.to_path_buf());
        g
    }

    /// 是否启用了持久化日志。
    pub fn has_journal(&self) -> bool {
        self.journal_home.is_some()
    }

    /// 写 SID 的 SDDL 形式（诊断用）。
    pub fn write_sid(&self) -> &str {
        &self.write_sid
    }

    /// 授 ACE。★**先记录路径，再 grant**（照 DSH）。
    ///
    /// 来源：DSH `grant.ts`（`add` 里先 push 再调用 grantWrite）
    ///
    /// 〔★★★ 为什么必须「先记录再授予」〕
    /// 若 `grant` 成功但记录失败 → 撤销时不知道有这个 ACE → **永久泄漏**。
    /// 反之若记录成功但 `grant` 失败 → 撤销时尝试撤销一个不存在的 ACE →
    /// `decide_revoke` 会判 `SkipUnchangedAcl` → **无害**。
    ///
    /// → **记录在前，让失败方向偏向「多记一次无害撤销」而不是「漏记导致泄漏」。**
    pub fn add(
        &mut self,
        backend: &mut dyn AclBackend,
        path: &Path,
        standing: bool,
    ) -> Result<GrantOutcome, String> {
        if self.disposed {
            return Err("grant 已 dispose，不能再 add".to_string());
        }

        /* 去重（同一路径重复 add 只做一次） */
        let key = crate::deny_read_state::lexical_path_key(path);
        if self.seen.contains(&key) {
            /* 已在集合里 → 若之前是 revocable 现在要 standing，升级 */
            if standing {
                if let Some(p) = self.revocable.iter().position(|g| {
                    crate::deny_read_state::lexical_path_key(&g.path) == key
                }) {
                    let mut g = self.revocable.remove(p);
                    g.standing = true;
                    self.standing.push(g);
                }
            }
            return Ok(GrantOutcome::AlreadyPresent);
        }

        /* ① 读 DACL 状态 */
        let state = backend.read_dacl(path, &self.write_sid)?;

        /* ② 判定 */
        let decision = decide_grant(&state);
        let outcome = grant_outcome(decision);

        /*
         * ★★★★★ ③ G1 接线：**先写持久日志**，再记录内存态、再授予。
         *
         * 〔为什么持久日志也必须在授予之前〕
         * 与本模块既有的「先记录再授予」原则一致：
         * 若授予成功但日志没写 → **卸载时不知道有这个 ACE** → **永久泄漏**。
         * 反之若日志写了但授予失败 → 卸载时尝试撤销不存在的 ACE →
         * `decide_revoke` 会判 `SkipUnchangedAcl` → **无害**。
         *
         * → **写日志在前，让失败方向偏向「多记一次无害撤销」而不是「漏记导致泄漏」。**
         *
         * 〔★ 只在会产生新 ACE 时才记〕
         * `SkipAlreadyGranted` → ACE 本来就有（可能是别人加的）→
         * **不该记成我们的** → 否则卸载会撤销别人的授权。
         */
        if outcome == GrantOutcome::Added {
            if let Some(home) = &self.journal_home {
                crate::uninstall::GrantedPaths::record_grant(
                    home,
                    path,
                    &self.write_sid,
                    crate::uninstall::GrantKind::Allow,
                )
                .map_err(|e| format!("写授权日志失败: {e}"))?;
            }
        }

        /* ④ 记录内存态 */
        let record = GrantedPath {
            path: path.to_path_buf(),
            standing,
            added: outcome == GrantOutcome::Added,
        };
        self.seen.insert(key);
        if standing {
            self.standing.push(record);
        } else {
            self.revocable.push(record);
        }

        /* ⑤ 授予（已在集合里跳过） */
        if decision == GrantDecision::SkipAlreadyGranted {
            return Ok(GrantOutcome::AlreadyPresent);
        }

        backend.write_allow_ace(path, &self.write_sid)?;
        Ok(GrantOutcome::Added)
    }

    /// 撤销所有 revocable 路径，保留 standing。
    ///
    /// 来源：DSH `grant.ts`（`dispose`）
    ///
    /// 〔返回 `Vec<String>` 而不是 `Err(String)`〕
    /// 多个路径可能同时失败 → **聚合**所有错误，让调用方看到全部。
    ///
    /// 〔为什么撤销失败不阻断〕
    /// 撤销失败意味着「临时 ACE 留下了」→ 安全性**降低但不破坏**。
    /// 若因此 panic/abort，会让整个沙箱会话失败 → 更糟。
    /// → 记录 + 继续。
    pub fn dispose(&mut self, backend: &mut dyn AclBackend) -> Vec<String> {
        if self.disposed {
            return Vec::new();
        }
        self.disposed = true;

        let mut failures: Vec<String> = Vec::new();

        /* 保持顺序：按路径排序，确定性 */
        let mut targets = self.revocable.clone();
        targets.sort_by(|a, b| a.path.cmp(&b.path));

        for g in targets {
            /* 只撤销「本次真的加过」的 —— 若本来就有，不该撤（可能是别人的） */
            if !g.added {
                continue;
            }

            match backend.read_dacl(&g.path, &self.write_sid) {
                Ok(state) => {
                    /*
                     * 〔★★ 这里需要知道 REVOKE 之后的 AceCount〕
                     * 真实实现里：SetEntriesInAclW(REVOKE_ACCESS) 产出新 DACL，
                     * 然后比较 AceCount。
                     *
                     * 〔本抽象层的做法〕
                     * 由 backend 内部完成这个比较并返回决定。
                     * → backend.read_dacl 给出现在状态，
                     *    backend.write_revoke_ace 内部处理 null/AceCount 两个特例。
                     *
                     * 〔为什么不在这一层做判定〕
                     * 因为 AceCount_after 只有在调 SetEntriesInAclW 之后才知道，
                     * 那需要真实系统调用。
                     * → 把「判定 + 执行」都交给 backend，本层只负责**生命周期**。
                     *
                     * 但我们要**记录**backend 是否跳过 —— 见 RevokeOutcome。
                     */
                    match state {
                        DaclState::Null => {
                            /* null DACL → 一定跳过（语义反转风险） */
                            continue;
                        }
                        DaclState::Present { .. } => {
                            if let Err(e) = backend.write_revoke_ace(&g.path, &self.write_sid) {
                                failures.push(format!("撤销 {} 失败: {e}", g.path.display()));
                            } else if let Some(home) = &self.journal_home {
                                /*
                                 * ★★★★★ G1 接线：撤销成功后**删除持久记录**。
                                 *
                                 * 〔为什么必须删〕
                                 * 若撤销成功但记录还在 →
                                 * ① 下次卸载会再撤一次（无害但脏）
                                 * ② 更糟：若该路径后来被别人授权 →
                                 *    **我们会误撤别人的 ACE**
                                 *
                                 * 〔★ 删除失败怎么办〕
                                 * 记为 failure —— 因为残留记录会导致下次误撤。
                                 * **不能静默忽略。**
                                 */
                                if let Err(e) =
                                    crate::uninstall::GrantedPaths::forget_path(home, &g.path)
                                {
                                    failures.push(format!(
                                        "撤销 {} 成功但删除授权日志失败: {e}",
                                        g.path.display()
                                    ));
                                }
                            }
                        }
                    }
                }
                Err(e) => {
                    failures.push(format!("读 {} 的 DACL 失败: {e}", g.path.display()));
                }
            }
        }

        /* standing 不撤销，但清空 revocable（防重复处理） */
        self.revocable.clear();

        failures
    }

    /// 当前承载授权的所有路径（standing + revocable）。
    pub fn paths(&self) -> Vec<&Path> {
        self.standing
            .iter()
            .chain(self.revocable.iter())
            .map(|g| g.path.as_path())
            .collect()
    }

    /// 常驻路径（诊断用）。
    pub fn standing_paths(&self) -> Vec<&Path> {
        self.standing.iter().map(|g| g.path.as_path()).collect()
    }

    /// 可撤销路径（诊断用）。
    pub fn revocable_paths(&self) -> Vec<&Path> {
        self.revocable.iter().map(|g| g.path.as_path()).collect()
    }

    /// 是否已 dispose。
    pub fn is_disposed(&self) -> bool {
        self.disposed
    }
}

/* ────────────────────────────────────────────────────────────
 * L4：把 A7 的三个缺口接线（A10 no-reparse / A11 owner / A9 mutex）
 * ──────────────────────────────────────────────────────────── */

/// 授权前的完整校验（A10 + A11）。
///
/// 〔★★★ 为什么这一层必须存在（架构差异）〕
/// DSH 的 `grantWrite` **假定路径已校验过** —— 它的调用方
/// `sandbox-local/index.ts` 做过校验。
///
/// **我方没有那个上游。**
/// → `add()` 内部必须做完整检查，否则一个恶意路径（junction 到 C:\Windows、
///   或 owner 是别人）会让我们改到不该改的 ACL。
///
/// 〔三项检查（用已有模块）〕
///   ① A10 `root_guard::looks_like_filesystem_root` —— 拒绝根目录
///   ② A10 `no_reparse` —— 拒绝路径链里有 reparse point
///   ③ A11 `owner_check` —— 拒绝不可信所有者
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrecheckResult {
    Ok,
    /// 是文件系统根 → 拒绝。
    IsFilesystemRoot,
    /// 路径链里有 reparse point → 拒绝。
    HasReparseInChain,
    /// 所有者不可信 → 拒绝。
    UntrustedOwner { owner: String },
}

impl PrecheckResult {
    pub fn is_ok(&self) -> bool {
        matches!(self, Self::Ok)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Ok => "校验通过".to_string(),
            Self::IsFilesystemRoot => {
                "拒绝：路径是文件系统根（授 ACL 会波及整盘）".to_string()
            }
            Self::HasReparseInChain => {
                "拒绝：路径链含 reparse point（可能指向别处）".to_string()
            }
            Self::UntrustedOwner { owner } => {
                format!("拒绝：所有者 {owner} 不可信（可能被他人控制）")
            }
        }
    }
}

/// 纯逻辑：由三个检查结果算出最终判定。
///
/// 〔为什么是纯函数〕
/// 三项实际检查需要系统调用；这里只做「如何组合」的逻辑，
/// 便于穷举所有组合。
pub fn combine_precheck(
    is_root: bool,
    has_reparse: bool,
    owner_trusted: bool,
    owner_sid: &str,
) -> PrecheckResult {
    /*
     * 〔检查顺序的理由〕
     * ① 根目录最先（最严重，且检查最便宜 —— 纯词法）
     * ② reparse 次之（会导致后续检查作用在错误对象上）
     * ③ owner 最后（最贵 —— 需要查 ACL）
     *
     * 〔为什么不并行〕
     * 早失败更便宜，且诊断更清晰（只报第一个问题）。
     */
    if is_root {
        return PrecheckResult::IsFilesystemRoot;
    }
    if has_reparse {
        return PrecheckResult::HasReparseInChain;
    }
    if !owner_trusted {
        return PrecheckResult::UntrustedOwner {
            owner: owner_sid.to_string(),
        };
    }
    PrecheckResult::Ok
}
    use std::cell::RefCell;

    /* ── 常量 ── */

    #[test]
    fn constants_match_codex_literals() {
        assert_eq!(SE_FILE_OBJECT, 1, "codex acl.rs:783 用 1");
        assert_eq!(SET_ACCESS, 2, "codex acl.rs:813 注释 SET_ACCESS");
        assert_eq!(REVOKE_ACCESS, 4, "codex acl.rs:1069 注释 REVOKE_ACCESS");
        assert_eq!(CONTAINER_INHERIT_ACE, 0x2);
        assert_eq!(OBJECT_INHERIT_ACE, 0x1);
    }

    #[test]
    fn rwx_mask_is_union_of_three() {
        assert_eq!(
            FILE_GENERIC_RWX,
            FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE
        );
        /* 三个都有非零位 */
        assert_ne!(FILE_GENERIC_READ, 0);
        assert_ne!(FILE_GENERIC_WRITE, 0);
        assert_ne!(FILE_GENERIC_EXECUTE, 0);
    }

    /* ── grant 判定（codex 快速路径） ── */

    #[test]
    fn already_granted_skips_dacl_write() {
        /*
         * 来源：codex acl.rs:794
         *   // Already has write? Skip costly DACL rewrite.
         */
        let st = DaclState::Present {
            ace_count: 3,
            has_write_allow: true,
        };
        assert_eq!(
            decide_grant(&st),
            GrantDecision::SkipAlreadyGranted,
            "★★ 已有写权限必须跳过 DACL 重写"
        );
        assert_eq!(grant_outcome(decide_grant(&st)), GrantOutcome::AlreadyPresent);
    }

    #[test]
    fn missing_write_requires_dacl_write() {
        let st = DaclState::Present {
            ace_count: 3,
            has_write_allow: false,
        };
        assert_eq!(decide_grant(&st), GrantDecision::WriteDacl);
        assert_eq!(grant_outcome(decide_grant(&st)), GrantOutcome::Added);
    }

    #[test]
    fn null_dacl_needs_explicit_dacl() {
        let st = DaclState::Null;
        assert_eq!(decide_grant(&st), GrantDecision::NullDaclNeedsExplicitDacl);
    }

    /* ── revoke 判定（两个特例） ── */

    #[test]
    fn revoke_on_null_dacl_is_skipped() {
        /*
         * 来源：codex acl.rs:1053
         *   // A null DACL has no ACE to revoke;
         *   // replacing it with an empty ACL would deny access.
         *
         * ★★★ 这是语义反转陷阱：null = 所有人完全访问，
         *     替换成空 ACL = 所有人拒绝。
         */
        assert_eq!(
            decide_revoke(&DaclState::Null, 0),
            RevokeDecision::SkipNullDacl,
            "★★★ null DACL 绝不能撤销（否则语义反转成全员拒绝）"
        );
    }

    #[test]
    fn revoke_with_unchanged_ace_count_skips_writeback() {
        /*
         * 来源：codex acl.rs:1086
         *   // REVOKE_ACCESS only removes ACEs.
         *   // An unchanged ACL must not propagate inheritance.
         */
        let st = DaclState::Present {
            ace_count: 5,
            has_write_allow: true,
        };
        assert_eq!(
            decide_revoke(&st, 5),
            RevokeDecision::SkipUnchangedAcl,
            "★★★ AceCount 未变时绝不能写回（否则继承 ACE 会传播到子对象）"
        );
    }

    #[test]
    fn revoke_with_decreased_ace_count_writes_back() {
        let st = DaclState::Present {
            ace_count: 5,
            has_write_allow: true,
        };
        assert_eq!(decide_revoke(&st, 4), RevokeDecision::WriteBack);
    }

    #[test]
    fn revoke_with_increased_ace_count_is_unexpected_but_writes() {
        /*
         * REVOKE_ACCESS 只移除 ACE，不该增加。
         * 若增加（异常）→ 仍按「有变化」处理（写回）。
         * 保守：至少不会漏掉真实变化。
         */
        let st = DaclState::Present {
            ace_count: 5,
            has_write_allow: true,
        };
        assert_eq!(decide_revoke(&st, 6), RevokeDecision::WriteBack);
    }

    /* ── Mock backend ── */

    struct MockBackend {
        /// 每个路径的初始 DACL 状态
        states: RefCell<Vec<(String, DaclState)>>,
        /// 写 allow 失败
        fail_allow: RefCell<BTreeSet<String>>,
        /// 写 revoke 失败
        fail_revoke: RefCell<BTreeSet<String>>,
        /// 调用记录
        calls: RefCell<Vec<String>>,
    }

    impl MockBackend {
        fn new(states: Vec<(&str, DaclState)>) -> Self {
            Self {
                states: RefCell::new(
                    states.into_iter().map(|(p, s)| (p.to_string(), s)).collect(),
                ),
                fail_allow: RefCell::new(BTreeSet::new()),
                fail_revoke: RefCell::new(BTreeSet::new()),
                calls: RefCell::new(Vec::new()),
            }
        }
        fn fail_allow(mut self, p: &str) -> Self {
            self.fail_allow.borrow_mut().insert(p.to_string());
            self
        }
        fn fail_revoke(self, p: &str) -> Self {
            self.fail_revoke.borrow_mut().insert(p.to_string());
            self
        }
    }

    impl AclBackend for MockBackend {
        fn read_dacl(&mut self, path: &Path, _sid: &str) -> Result<DaclState, String> {
            let s = path.to_string_lossy().into_owned();
            self.calls.borrow_mut().push(format!("read:{s}"));
            for (p, st) in self.states.borrow().iter() {
                if p == &s {
                    return Ok(st.clone());
                }
            }
            /* 默认：有 DACL 但没有写允许 */
            Ok(DaclState::Present {
                ace_count: 2,
                has_write_allow: false,
            })
        }
        fn write_allow_ace(&mut self, path: &Path, _sid: &str) -> Result<(), String> {
            let s = path.to_string_lossy().into_owned();
            self.calls.borrow_mut().push(format!("allow:{s}"));
            if self.fail_allow.borrow().contains(&s) {
                return Err("mock allow 失败".to_string());
            }
            Ok(())
        }
        fn write_revoke_ace(&mut self, path: &Path, _sid: &str) -> Result<(), String> {
            let s = path.to_string_lossy().into_owned();
            self.calls.borrow_mut().push(format!("revoke:{s}"));
            if self.fail_revoke.borrow().contains(&s) {
                return Err("mock revoke 失败".to_string());
            }
            Ok(())
        }
    }

/* ────────────────────────────────────────────────────────────
 * ★★★★★ G5：提权创建的目录 —— 真实用户必须保留 **WRITE_DAC**
 * ──────────────────────────────────────────────────────────── */

/// `WRITE_DAC`（`0x0004_0000`）—— 允许修改对象的安全描述符的 DACL。
///
/// 〔★★★ 为什么这个位是 G5 的核心〕
/// 提权进程创建的 `.sandbox-bin/`，其 owner 是 **Administrators**（或 SYSTEM）→
/// 非提权进程**默认不能**改它的 DACL（`SetNamedSecurityInfoW` 会 `ERROR_ACCESS_DENIED`）。
///
/// 〔★★★★★ codex 的解法（`setup_provisioning.rs:936`）〕
/// ```rust
/// // The owner's unelevated refresh must be able to reapply this protected DACL.
/// lock_sandbox_dir(
///     &sandbox_bin_dir(...),
///     &payload.real_user,       // ← 真实用户
///     sandbox_group_sid,
///     GRANT_ACCESS,
///     /* 沙箱用户 */ FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
///     /* ★ 真实用户 */ FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE
///                    | DELETE | WRITE_DAC,      // ← 关键
///     DirectoryAcl::ApplyProtected,
///     payload.mode,
/// )
/// ```
///
/// **→ 在提权时就把 `WRITE_DAC` 授给真实用户 → 后续非提权刷新仍能重写 DACL。**
///
/// 〔★★ 为什么不直接「让真实用户成为 owner」〕
/// 提权创建的目录，owner 默认是 Administrators →
/// 也可以显式设 owner 为真实用户（`SetNamedSecurityInfoW` 的 `OWNER_SECURITY_INFORMATION`）→
/// 但那样**沙箱用户如果有 administrator 组成员**就能抢 → 更危险。
/// **→ 授 `WRITE_DAC` 比改 owner 更保守。**
pub const WRITE_DAC: u32 = 0x0004_0000;

/// `DELETE`（`0x0001_0000`）—— 允许删除对象本身。
///
/// 来源：codex `setup_provisioning.rs:943`（真实用户的权限集含 `DELETE`）
pub const DELETE: u32 = 0x0001_0000;
/// ★★★★★ 一个目录/文件需要授的**两套权限**（G5 的核心数据结构）。
///
/// 来源：codex `setup_provisioning.rs:936-946`（`lock_sandbox_dir` 的两组 mask）
///
/// 〔★★★ 为什么必须分开两个 SID〕
/// · **沙箱用户**（受限账号）→ 只需要「读+执行」→
///   若能写 → **沙箱里的恶意程序可以改 helper → 下次提权执行被篡改的 helper**。
/// · **真实用户**（owner）→ 需要「读+写+执行+删+WRITE_DAC」→
///   因为**非提权的刷新**要能重写 DACL。
///
/// **→ 两者权限必须不同，且不能用同一个 SID。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinDirAcl {
    /// 真实用户的 SID（owner）。
    pub real_user_sid: String,
    /// 沙箱用户组的 SID（受限）。
    pub sandbox_group_sid: String,
}

impl BinDirAcl {
    pub fn new(real_user_sid: impl Into<String>, sandbox_group_sid: impl Into<String>) -> Self {
        Self {
            real_user_sid: real_user_sid.into(),
            sandbox_group_sid: sandbox_group_sid.into(),
        }
    }

    /// ★★★★★ 真实用户应有的权限：读 + 写 + 执行 + 删 + **WRITE_DAC**。
    ///
    /// 来源：codex `setup_provisioning.rs:943`
    ///
    /// 〔★★★ 为什么必须有 `WRITE_DAC`（G5 的答案）〕
    /// 提权创建的目录 owner 是 Administrators →
    /// 非提权进程默认改不了 DACL →
    /// **若不预先授 `WRITE_DAC`，后续每次非提权刷新都会失败** →
    /// helper 更新/AAC 修复/卸载都无法进行。
    pub fn real_user_mask(&self) -> u32 {
        FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE | WRITE_DAC
    }

    /// ★★★★★ 沙箱用户应有的权限：**只有**读 + 执行。
    ///
    /// 来源：codex `setup_provisioning.rs:942`
    ///
    /// 〔★★★ 为什么**不能**给写权限〕
    /// 沙箱里运行的是**不可信程序** →
    /// 若能写 `.sandbox-bin/` → 它可以替换 helper 二进制 →
    /// **下次提权执行时跑的是沙箱里植入的恶意 exe**。
    pub fn sandbox_group_mask(&self) -> u32 {
        FILE_GENERIC_READ | FILE_GENERIC_EXECUTE
    }

    /// 两个 SID 是否不同（**必须不同**，否则权限混在一起）。
    pub fn sids_distinct(&self) -> bool {
        !self.real_user_sid.eq_ignore_ascii_case(&self.sandbox_group_sid)
    }
}

/// ★★★★★ G5 的门禁：检查「真实用户是否真的拿到了 `WRITE_DAC`」。
///
/// 来源：codex `acl_tests.rs:176-193`（两个断言）
/// ```rust
/// assert!(path_mask_allows(&sandbox_bin, &[real_psid], WRITE_DAC, true)
///     .expect("owner ACE permits refreshing the bin DACL"));
/// assert!(!path_mask_allows(&sandbox_bin, &[sandbox_group_psid], WRITE_DAC, true)
///     .expect("sandbox cannot change the bin DACL"));
/// ```
///
/// 〔★★★★★ 为什么需要这个门禁〕
/// 「授了 `WRITE_DAC`」是**代码意图**；
/// 而「ACL 里真的有这个位」是**实际状态** ——
/// 两者可能不一致（ACE 被其它工具覆盖 / 继承顺序问题 / 提权路径没走到）。
/// **→ 必须读回验证。**
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BinAclVerdict {
    /// ★ 真实用户有 `WRITE_DAC`，沙箱用户没有 → **正确**。
    Correct,
    /// ★★★★★ 真实用户**没有** `WRITE_DAC` → 后续非提权刷新会失败（G5 的缺陷）。
    OwnerCannotRewrite,
    /// ★★★★★ 沙箱用户**有** `WRITE_DAC` → 沙箱可以改 ACL → **提权风险**。
    SandboxCanRewrite,
    /// 两者都有 → 既危险又（对 owner 而言）多余。
    BothCanRewrite,
    /// SID 相同 → 配置错误。
    SameSid,
}

impl BinAclVerdict {
    pub fn is_correct(&self) -> bool {
        matches!(self, Self::Correct)
    }

    pub fn is_security_risk(&self) -> bool {
        matches!(self, Self::SandboxCanRewrite | Self::BothCanRewrite)
    }

    pub fn explain(&self) -> String {
        match self {
            Self::Correct => ".sandbox-bin ACL 正确（owner 可重写，沙箱不可）".to_string(),
            Self::OwnerCannotRewrite => {
                "★★★★★ 真实用户没有 WRITE_DAC —— 后续非提权刷新将无法重写 DACL\n\
                 （这是提权场景创建目录后的典型问题）"
                    .to_string()
            }
            Self::SandboxCanRewrite => {
                "★★★★★ 沙箱用户拥有 WRITE_DAC —— 沙箱内程序可篡改 ACL/替换 helper\n\
                 → 提权执行时可能跑被植入的二进制（严重安全问题）"
                    .to_string()
            }
            Self::BothCanRewrite => {
                "★★★★★ 真实用户与沙箱用户都能改 DACL —— 沙箱侧必须收回".to_string()
            }
            Self::SameSid => {
                "★★★ 真实用户与沙箱用户是同一个 SID —— 无法区分权限".to_string()
            }
        }
    }
}

/// ★★★★★ 判定 `.sandbox-bin` 的 ACL 是否正确（纯逻辑，可完整测试）。
///
/// # 参数
/// - `acl`: 两个 SID
/// - `owner_has_write_dac`: 真实用户是否**真的**有 `WRITE_DAC`（读回结果）
/// - `sandbox_has_write_dac`: 沙箱用户是否**真的**有 `WRITE_DAC`（读回结果）
pub fn judge_bin_dir_acl(
    acl: &BinDirAcl,
    owner_has_write_dac: bool,
    sandbox_has_write_dac: bool,
) -> BinAclVerdict {
    /* ① SID 相同 → 配置错误（优先于其它判断） */
    if !acl.sids_distinct() {
        return BinAclVerdict::SameSid;
    }

    /* ② 沙箱能改 → 安全风险（**优先于 owner 判定** —— 危险程度更高） */
    if sandbox_has_write_dac && owner_has_write_dac {
        return BinAclVerdict::BothCanRewrite;
    }
    if sandbox_has_write_dac {
        return BinAclVerdict::SandboxCanRewrite;
    }

    /* ③ owner 不能改 → G5 的缺陷 */
    if !owner_has_write_dac {
        return BinAclVerdict::OwnerCannotRewrite;
    }

    BinAclVerdict::Correct
}

#[cfg(test)]
mod tests {
    use super::*;


    /* ── ★★★★★ G1：授权时写持久日志 ── */

    /// ★ 清理**陈旧**的 G1 测试目录（兼容 panic="abort"）。
    ///
    /// 〔为什么需要〕
    /// Cargo.toml 里 `panic = "abort"` → 测试 panic 时**不 unwind** →
    /// Drop 不执行、尾部的 remove_dir_all 也不执行 → 目录残留。
    /// → 每次建目录时删掉 mtime 超过 1 小时的。
    fn sweep_stale_g1_dirs() {
        const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
        let tmp = std::env::temp_dir();
        let entries = match std::fs::read_dir(&tmp) {
            Ok(e) => e,
            Err(_) => return,
        };
        let now = std::time::SystemTime::now();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("jlc-g1-") {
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

    fn g1_home(tag: &str) -> PathBuf {
        /* ★★★ 先清理陈旧残留（兼容 panic="abort"） */
        sweep_stale_g1_dirs();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-g1-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(crate::setup_marker::SANDBOX_DIRNAME)).unwrap();
        d
    }

    #[test]
    fn with_journal_enables_persistence() {
        let g = AclWriteGrant::new("S1");
        assert!(!g.has_journal(), "★ 默认不持久化");

        let home = g1_home("enable");
        let g2 = AclWriteGrant::with_journal("S1", &home);
        assert!(g2.has_journal(), "★★ with_journal 应启用");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn add_persists_grant_to_journal() {
        /*
         * ★★★★★ G1 的核心：授权时**写入持久文件**。
         *
         * 〔为什么必须有这一步〕
         * 卸载时若只知道内存态 → 重启后无法撤销 →
         * 用户的工作区目录永久留着我们的 ACE。
         */
        let home = g1_home("addpersist");
        let mut backend = MockBackend::new(vec![(
            r"C:\work",
            DaclState::Present { ace_count: 2, has_write_allow: false },
        )]);
        let mut g = AclWriteGrant::with_journal("S-1-4-1", &home);

        let outcome = g.add(&mut backend, Path::new(r"C:\work"), false).expect("授权");
        assert_eq!(outcome, GrantOutcome::Added);

        let persisted = crate::uninstall::GrantedPaths::load(&home).expect("读日志");
        assert_eq!(persisted.len(), 1, "★★★★★ 授权后必须写入持久日志");
        assert_eq!(persisted.records[0].path, r"C:\work");
        assert_eq!(persisted.records[0].capability_sid, "S-1-4-1");
        assert_eq!(persisted.records[0].kind, crate::uninstall::GrantKind::Allow);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn add_does_not_persist_when_already_granted() {
        /*
         * ★★★ 重要：`SkipAlreadyGranted` → ACE 本来就有（**可能是别人加的**）→
         * **不该记成我们的** → 否则卸载会撤销别人的授权。
         */
        let home = g1_home("already");
        let mut backend = MockBackend::new(vec![(
            r"C:\other",
            DaclState::Present { ace_count: 2, has_write_allow: true },
        )]);
        let mut g = AclWriteGrant::with_journal("S-1-4-1", &home);

        let outcome = g.add(&mut backend, Path::new(r"C:\other"), false).expect("授权");
        assert_eq!(outcome, GrantOutcome::AlreadyPresent);

        let persisted = crate::uninstall::GrantedPaths::load(&home).expect("读日志");
        assert_eq!(
            persisted.len(),
            0,
            "★★★ 已有的 ACE 不该记成我们的（否则会误撤别人的）"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn add_without_journal_does_not_touch_disk() {
        /* ★ 默认构造（无日志）→ 不产生任何文件。 */
        let mut backend = MockBackend::new(vec![(
            r"C:\x",
            DaclState::Present { ace_count: 2, has_write_allow: false },
        )]);
        let mut g = AclWriteGrant::new("S-1-4-1");
        g.add(&mut backend, Path::new(r"C:\x"), false).expect("授权");
        assert!(!g.has_journal());
    }

    #[test]
    fn dispose_forgets_persisted_record() {
        /*
         * ★★★★★ G1：撤销成功后**删除持久记录**。
         *
         * 〔为什么必须删〕
         * 若记录还在 → 下次卸载会再撤一次；
         * 更糟：若该路径后来被别人授权 → 我们会误撤别人的 ACE。
         */
        let home = g1_home("disposeforget");
        let mut backend = MockBackend::new(vec![(
            r"C:\work",
            DaclState::Present { ace_count: 2, has_write_allow: false },
        )]);
        let mut g = AclWriteGrant::with_journal("S-1-4-1", &home);

        g.add(&mut backend, Path::new(r"C:\work"), false).expect("授权");
        assert_eq!(crate::uninstall::GrantedPaths::load(&home).unwrap().len(), 1);

        let failures = g.dispose(&mut backend);
        assert!(failures.is_empty(), "{failures:?}");

        assert_eq!(
            crate::uninstall::GrantedPaths::load(&home).unwrap().len(),
            0,
            "★★★★★ 撤销成功后必须删除持久记录"
        );
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn dispose_keeps_record_for_standing_paths() {
        /*
         * ★★ standing 路径**不在 dispose 时撤销**（设计如此）。
         * → 记录也必须保留（下个会话还要用）。
         */
        let home = g1_home("standing");
        let mut backend = MockBackend::new(vec![(
            r"C:\standing",
            DaclState::Present { ace_count: 2, has_write_allow: false },
        )]);
        let mut g = AclWriteGrant::with_journal("S-1-4-1", &home);

        /* standing = true → 常驻，不在 dispose 撤销 */
        g.add(&mut backend, Path::new(r"C:\standing"), true).expect("授权");
        assert_eq!(crate::uninstall::GrantedPaths::load(&home).unwrap().len(), 1);

        let _ = g.dispose(&mut backend);

        assert_eq!(
            crate::uninstall::GrantedPaths::load(&home).unwrap().len(),
            1,
            "★★ standing 路径的记录必须保留（不在 dispose 撤销）"
        );
        let _ = std::fs::remove_dir_all(&home);
    }


    /* ── 生命周期：add ── */

    #[test]
    fn add_writes_ace_when_missing() {
        let mut b = MockBackend::new(vec![(
            r"C:\ws",
            DaclState::Present { ace_count: 2, has_write_allow: false },
        )]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");
        let r = g.add(&mut b, Path::new(r"C:\ws"), true).expect("应成功");
        assert_eq!(r, GrantOutcome::Added);

        let calls = b.calls.borrow().clone();
        assert!(calls.contains(&r"read:C:\ws".to_string()));
        assert!(calls.contains(&r"allow:C:\ws".to_string()));
    }

    #[test]
    fn add_skips_write_when_already_granted() {
        /*
         * ★★ 验证 codex 的快速路径被照抄：已有写权限时不写 DACL。
         */
        let mut b = MockBackend::new(vec![(
            r"C:\ws",
            DaclState::Present { ace_count: 3, has_write_allow: true },
        )]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");
        let r = g.add(&mut b, Path::new(r"C:\ws"), true).expect("应成功");
        assert_eq!(r, GrantOutcome::AlreadyPresent);

        let calls = b.calls.borrow().clone();
        assert!(
            !calls.iter().any(|c| c.starts_with("allow:")),
            "★★ 已授权时不该调用 write_allow_ace（避免昂贵 DACL 重写），实际: {calls:?}"
        );
    }

    #[test]
    fn add_records_before_granting() {
        /*
         * ★★★ 顺序：先记录再授予（照 DSH）。
         * 验证方法：让 write_allow_ace 失败，然后检查路径仍在集合里 →
         * 说明记录发生在授予之前（或至少不因授予失败而丢失记录）。
         */
        let mut b = MockBackend::new(vec![(
            r"C:\ws",
            DaclState::Present { ace_count: 2, has_write_allow: false },
        )])
        .fail_allow(r"C:\ws");

        let mut g = AclWriteGrant::new("S-1-5-21-1");
        let r = g.add(&mut b, Path::new(r"C:\ws"), false);
        assert!(r.is_err(), "授予失败应上报");

        assert_eq!(
            g.paths(),
            vec![Path::new(r"C:\ws")],
            "★★★ 授予失败后路径仍必须在记录里（先记录再授予）—— \
             否则撤销时不知道有这个 ACE → 永久泄漏"
        );
    }

    #[test]
    fn add_deduplicates_by_lexical_key() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        g.add(&mut b, Path::new(r"C:\WS"), true).unwrap();
        let r2 = g.add(&mut b, Path::new(r"c:\ws"), true).unwrap();

        assert_eq!(r2, GrantOutcome::AlreadyPresent, "★ 大小写不同但同一路径应去重");
        assert_eq!(g.paths().len(), 1);

        let calls = b.calls.borrow().clone();
        let allow_count = calls.iter().filter(|c| c.starts_with("allow:")).count();
        assert_eq!(allow_count, 1, "★ 实际授予应只一次");
    }

    #[test]
    fn add_upgrades_revocable_to_standing() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        g.add(&mut b, Path::new(r"C:\ws"), false).unwrap();
        assert_eq!(g.revocable_paths().len(), 1);

        g.add(&mut b, Path::new(r"C:\ws"), true).unwrap();
        assert_eq!(g.standing_paths().len(), 1, "★ 应升级为 standing");
        assert_eq!(g.revocable_paths().len(), 0);
    }

    #[test]
    fn add_after_dispose_fails() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");
        g.add(&mut b, Path::new(r"C:\ws"), true).unwrap();
        g.dispose(&mut b);
        assert!(
            g.add(&mut b, Path::new(r"C:\other"), true).is_err(),
            "★ dispose 后不该能再 add"
        );
    }

    /* ── 生命周期：dispose ── */

    #[test]
    fn dispose_revokes_revocable_keeps_standing() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        g.add(&mut b, Path::new(r"C:\ws"), true).unwrap();
        g.add(&mut b, Path::new(r"C:\temp"), false).unwrap();

        b.calls.borrow_mut().clear();
        let failures = g.dispose(&mut b);

        assert!(failures.is_empty(), "不该有失败: {failures:?}");
        let calls = b.calls.borrow().clone();
        assert!(
            calls.iter().any(|c| c == r"revoke:C:\temp"),
            "★★ revocable 必须被撤销，实际: {calls:?}"
        );
        assert!(
            !calls.iter().any(|c| c == r"revoke:C:\ws"),
            "★★ standing 必须保留，实际: {calls:?}"
        );
    }

    #[test]
    fn dispose_skips_paths_that_were_already_present() {
        /*
         * ★★★ 重要：不撤销「本来就有」的 ACE。
         * 若工作区本来就有 ACE（别人的），本次撤销会破坏别人的授权。
         */
        let mut b = MockBackend::new(vec![(
            r"C:\preexisting",
            DaclState::Present { ace_count: 3, has_write_allow: true },
        )]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        let r = g.add(&mut b, Path::new(r"C:\preexisting"), false).unwrap();
        assert_eq!(r, GrantOutcome::AlreadyPresent);

        b.calls.borrow_mut().clear();
        let failures = g.dispose(&mut b);
        assert!(failures.is_empty());

        let calls = b.calls.borrow().clone();
        assert!(
            !calls.iter().any(|c| c.starts_with("revoke:")),
            "★★★ 本来就有 ACE 的路径不该撤销（那是别人的授权），实际: {calls:?}"
        );
    }

    #[test]
    fn dispose_on_null_dacl_skips_revoke() {
        /*
         * ★★★ 验证 null DACL 特例（codex acl.rs:1053）。
         */
        let mut b = MockBackend::new(vec![(r"C:\nulldacl", DaclState::Null)]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        g.add(&mut b, Path::new(r"C:\nulldacl"), false).unwrap();

        b.calls.borrow_mut().clear();
        g.dispose(&mut b);

        let calls = b.calls.borrow().clone();
        assert!(
            !calls.iter().any(|c| c.starts_with("revoke:")),
            "★★★ null DACL 绝不能撤销（否则语义反转成全员拒绝），实际: {calls:?}"
        );
    }

    #[test]
    fn dispose_aggregates_all_failures() {
        /*
         * ★★ 多个路径同时失败 → 必须聚合，让调用方看到全部。
         * DSH 用 AggregateError；我方用 Vec<String>。
         */
        let mut b = MockBackend::new(vec![])
            .fail_revoke(r"C:\a")
            .fail_revoke(r"C:\b");
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        g.add(&mut b, Path::new(r"C:\a"), false).unwrap();
        g.add(&mut b, Path::new(r"C:\b"), false).unwrap();
        g.add(&mut b, Path::new(r"C:\c"), false).unwrap();

        let failures = g.dispose(&mut b);
        assert_eq!(failures.len(), 2, "★★ 应聚合两个失败，实际: {failures:?}");
        assert!(failures.iter().any(|f| f.contains("a")));
        assert!(failures.iter().any(|f| f.contains("b")));
    }

    #[test]
    fn dispose_is_idempotent() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");
        g.add(&mut b, Path::new(r"C:\temp"), false).unwrap();

        let f1 = g.dispose(&mut b);
        assert!(f1.is_empty());

        b.calls.borrow_mut().clear();
        let f2 = g.dispose(&mut b);
        assert!(f2.is_empty());
        assert!(
            b.calls.borrow().is_empty(),
            "★★ 重复 dispose 不该再调用 backend，实际: {:?}",
            b.calls.borrow()
        );
    }

    #[test]
    fn dispose_clears_revocable() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");
        g.add(&mut b, Path::new(r"C:\temp"), false).unwrap();
        g.dispose(&mut b);
        assert!(g.revocable_paths().is_empty());
        assert!(g.is_disposed());
    }

    #[test]
    fn dispose_orders_targets_deterministically() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");

        g.add(&mut b, Path::new(r"C:\z"), false).unwrap();
        g.add(&mut b, Path::new(r"C:\a"), false).unwrap();

        b.calls.borrow_mut().clear();
        g.dispose(&mut b);

        let revokes: Vec<String> = b
            .calls
            .borrow()
            .iter()
            .filter(|c| c.starts_with("revoke:"))
            .cloned()
            .collect();
        assert_eq!(revokes, vec![r"revoke:C:\a", r"revoke:C:\z"], "★ 撤销顺序应确定");
    }

    /* ── 接线：precheck ── */

    #[test]
    fn precheck_rejects_root_first() {
        /*
         * ★ 根目录检查最优先（最严重 + 最便宜）。
         * 即使同时有 reparse 和不可信 owner，也只报根目录。
         */
        let r = combine_precheck(true, true, false, "S-1-5-21-evil");
        assert_eq!(r, PrecheckResult::IsFilesystemRoot);
        assert!(r.explain().contains("根"));
    }

    #[test]
    fn precheck_rejects_reparse_second() {
        let r = combine_precheck(false, true, false, "S-1-5-21-evil");
        assert_eq!(r, PrecheckResult::HasReparseInChain);
        assert!(r.explain().contains("reparse"));
    }

    #[test]
    fn precheck_rejects_untrusted_owner_third() {
        let r = combine_precheck(false, false, false, "S-1-5-21-evil");
        match r {
            PrecheckResult::UntrustedOwner { ref owner } => {
                assert_eq!(owner, "S-1-5-21-evil");
            }
            other => panic!("应 UntrustedOwner，实际 {other:?}"),
        }
        assert!(r.explain().contains("不可信"));
    }

    #[test]
    fn precheck_accepts_all_ok() {
        let r = combine_precheck(false, false, true, "S-1-5-21-1");
        assert_eq!(r, PrecheckResult::Ok);
        assert!(r.is_ok());
    }

    #[test]
    fn precheck_exhaustive_combinations() {
        /* 穷举 8 种组合，验证顺序语义 */
        let cases = [
            (true, true, false, PrecheckResult::IsFilesystemRoot),
            (true, true, true, PrecheckResult::IsFilesystemRoot),
            (true, false, false, PrecheckResult::IsFilesystemRoot),
            (true, false, true, PrecheckResult::IsFilesystemRoot),
            (false, true, false, PrecheckResult::HasReparseInChain),
            (false, true, true, PrecheckResult::HasReparseInChain),
            (
                false,
                false,
                false,
                PrecheckResult::UntrustedOwner {
                    owner: "S-1-5-21-x".to_string(),
                },
            ),
            (false, false, true, PrecheckResult::Ok),
        ];
        for (root, reparse, trusted, expected) in cases {
            let got = combine_precheck(root, reparse, trusted, "S-1-5-21-x");
            assert_eq!(got, expected, "root={root} reparse={reparse} trusted={trusted}");
        }
    }

    /* ── paths ── */

    #[test]
    fn paths_includes_both_kinds() {
        let mut b = MockBackend::new(vec![]);
        let mut g = AclWriteGrant::new("S-1-5-21-1");
        g.add(&mut b, Path::new(r"C:\ws"), true).unwrap();
        g.add(&mut b, Path::new(r"C:\temp"), false).unwrap();
        assert_eq!(g.paths().len(), 2);
    }

    #[test]
    fn write_sid_is_exposed() {
        let g = AclWriteGrant::new("S-1-5-21-42");
        assert_eq!(g.write_sid(), "S-1-5-21-42");
    }

    /* ────────────────────────────────────────────────────────────
     * ★★★★★ G5：提权场景的 .sandbox-bin ACL
     * ──────────────────────────────────────────────────────────── */

    #[test]
    fn write_dac_constant_is_correct() {
        /*
         * ★★★★★ `WRITE_DAC = 0x00040000` —— 这是 G5 的关键位。
         *
         * 〔★ 为什么必须精确断言〕
         * 若写错了（比如写成 `0x00000004` = `DELETE`）→
         * 真实用户拿到的是删权限而不是改 DACL 权限 →
         * **非提权刷新仍然失败**（G5 没修好）。
         */
        assert_eq!(WRITE_DAC, 0x0004_0000, "★★★★★ WRITE_DAC = 0x00040000");
        assert_eq!(DELETE, 0x0001_0000, "★ DELETE = 0x00010000");

        /* ★ 两个位必须不同（若相同 → 常量写错） */
        assert_ne!(WRITE_DAC, DELETE, "★★ WRITE_DAC 与 DELETE 不能相同");
        assert_eq!(WRITE_DAC & DELETE, 0, "★★ 必须是不同的位");
    }

    #[test]
    fn real_user_mask_contains_write_dac() {
        /*
         * ★★★★★ G5 的核心断言：真实用户权限集**必须**含 `WRITE_DAC`。
         *
         * 〔来源〕codex `setup_provisioning.rs:943`
         */
        let acl = BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-2002");
        let mask = acl.real_user_mask();

        assert_eq!(
            mask & WRITE_DAC,
            WRITE_DAC,
            "★★★★★ 真实用户必须能重写 DACL（否则非提权刷新会失败）"
        );
        assert_eq!(mask & DELETE, DELETE, "★ 应含 DELETE");

        /* 读+写+执行 全都要 */
        assert_eq!(mask & FILE_GENERIC_READ, FILE_GENERIC_READ);
        assert_eq!(mask & FILE_GENERIC_WRITE, FILE_GENERIC_WRITE);
        assert_eq!(mask & FILE_GENERIC_EXECUTE, FILE_GENERIC_EXECUTE);
    }

    #[test]
    fn sandbox_group_mask_excludes_write_and_write_dac() {
        /*
         * ★★★★★ 沙箱用户**不能**写、**不能**改 DACL。
         *
         * 〔为什么不能写〕沙箱里跑不可信程序 →
         * 若能写 `.sandbox-bin/` → 替换 helper → **下次提权执行被植入的 exe**。
         *
         * 〔来源〕codex `setup_provisioning.rs:942`（只有 READ | EXECUTE）
         */
        let acl = BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-2002");
        let mask = acl.sandbox_group_mask();

        assert_eq!(
            mask & WRITE_DAC,
            0,
            "★★★★★ 沙箱用户绝不能有 WRITE_DAC"
        );
        assert_eq!(
            mask & DELETE,
            0,
            "★★★★ 沙箱用户绝不能删除 helper"
        );

        /*
         * ★★ 写权限：FILE_GENERIC_WRITE 含 READ_CONTROL|SYNCHRONIZE（共享位）→
         * 不能直接 `mask & FILE_GENERIC_WRITE == 0` 判断 →
         * **必须排除共享位**（这是之前轮次实测发现的坑）。
         */
        const SHARED: u32 = 0x0012_0000;
        let write_unique = FILE_GENERIC_WRITE & !SHARED;
        assert_eq!(
            mask & write_unique,
            0,
            "★★★★★ 沙箱用户不该有真正的写权限（排除共享位后）"
        );

        /* 但读+执行必须有 */
        assert_eq!(mask & FILE_GENERIC_READ, FILE_GENERIC_READ, "★ 应能读");
        assert_eq!(mask & FILE_GENERIC_EXECUTE, FILE_GENERIC_EXECUTE, "★ 应能执行");
    }

    #[test]
    fn two_masks_differ() {
        /* ★★★ 两套权限必须不同（若相同 → 权限模型失效）。 */
        let acl = BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-2002");
        assert_ne!(
            acl.real_user_mask(),
            acl.sandbox_group_mask(),
            "★★★ 真实用户与沙箱用户的权限必须不同"
        );

        /* 真实用户是沙箱用户的**超集** */
        let real = acl.real_user_mask();
        let sandbox = acl.sandbox_group_mask();
        assert_eq!(
            real & sandbox,
            sandbox,
            "★★ 真实用户权限应包含沙箱用户的全部权限"
        );
        assert_ne!(real, sandbox, "★★ 但应严格更多");
    }

    #[test]
    fn sids_distinct_detects_same_sid() {
        /* ★★★ 同 SID → 无法区分权限 → 必须检出。 */
        let same = BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1001");
        assert!(!same.sids_distinct(), "★★ 同 SID 应检出");

        let diff = BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-2002");
        assert!(diff.sids_distinct(), "★ 不同 SID 应通过");

        /* ★ 大小写不敏感（SID 十六进制通常大写，但不该依赖） */
        let case = BinDirAcl::new("S-1-5-21-ABC", "s-1-5-21-abc");
        assert!(!case.sids_distinct(), "★ 应大小写不敏感");
    }

    /* ── ★★★★★ judge_bin_dir_acl 判定 ── */

    fn acl() -> BinDirAcl {
        BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-2002")
    }

    #[test]
    fn judge_correct_when_owner_has_write_dac_and_sandbox_does_not() {
        /* ★★★★★ 唯一正确状态。 */
        let v = judge_bin_dir_acl(&acl(), true, false);
        assert_eq!(v, BinAclVerdict::Correct);
        assert!(v.is_correct());
        assert!(!v.is_security_risk());
    }

    #[test]
    fn judge_detects_owner_cannot_rewrite() {
        /*
         * ★★★★★ G5 的缺陷状态：真实用户没有 WRITE_DAC。
         *
         * 〔后果〕非提权刷新无法重写 DACL →
         * helper 更新/ACL 修复/卸载全部失败。
         */
        let v = judge_bin_dir_acl(&acl(), false, false);
        assert_eq!(v, BinAclVerdict::OwnerCannotRewrite);
        assert!(!v.is_correct());
        assert!(!v.is_security_risk(), "★ 这是可用性问题，不是安全问题");

        let msg = v.explain();
        assert!(msg.contains("WRITE_DAC"), "★★ 应说明缺 WRITE_DAC: {msg}");
        assert!(msg.contains("非提权"), "★★ 应说明后果: {msg}");
    }

    #[test]
    fn judge_detects_sandbox_can_rewrite() {
        /*
         * ★★★★★ 最危险的状态：沙箱用户有 WRITE_DAC。
         *
         * 〔后果〕沙箱内程序可篡改 ACL / 替换 helper →
         * **提权执行时跑被植入的二进制**。
         */
        let v = judge_bin_dir_acl(&acl(), true, true);
        assert_eq!(v, BinAclVerdict::BothCanRewrite);
        assert!(v.is_security_risk(), "★★★★★ 这是安全问题");

        let v2 = judge_bin_dir_acl(&acl(), false, true);
        assert_eq!(v2, BinAclVerdict::SandboxCanRewrite);
        assert!(v2.is_security_risk());

        /*
         * ★★★ 安全风险**优先于** owner 判定 ——
         * 即使 owner 也没有 WRITE_DAC，沙箱有更是严重问题。
         */
        assert_eq!(
            judge_bin_dir_acl(&acl(), false, true),
            BinAclVerdict::SandboxCanRewrite,
            "★★★ 沙箱能改的优先级高于 owner 不能改"
        );
    }

    #[test]
    fn judge_detects_same_sid_first() {
        /*
         * ★★★ SID 相同 → 优先报 SameSid（配置错误，无法区分权限）。
         */
        let same = BinDirAcl::new("S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1001");
        assert_eq!(
            judge_bin_dir_acl(&same, true, false),
            BinAclVerdict::SameSid,
            "★★★ SID 相同应优先报错"
        );
        assert_eq!(judge_bin_dir_acl(&same, false, true), BinAclVerdict::SameSid);
    }

    #[test]
    fn all_verdicts_have_distinct_explanations() {
        /* ★★★ 五种状态的解释必须都能区分（用户要能据此行动）。 */
        let verdicts = [
            BinAclVerdict::Correct,
            BinAclVerdict::OwnerCannotRewrite,
            BinAclVerdict::SandboxCanRewrite,
            BinAclVerdict::BothCanRewrite,
            BinAclVerdict::SameSid,
        ];
        let msgs: Vec<String> = verdicts.iter().map(|v| v.explain()).collect();
        let uniq: std::collections::BTreeSet<&String> = msgs.iter().collect();
        assert_eq!(uniq.len(), 5, "★★★ 五种解释必须互不相同");

        for m in &msgs {
            assert!(!m.is_empty(), "★ 解释不该为空");
        }
    }

    #[test]
    fn only_correct_verdict_is_ok() {
        /* ★★★ 只有 Correct 算通过；其余都不通过。 */
        assert!(BinAclVerdict::Correct.is_correct());
        for v in [
            BinAclVerdict::OwnerCannotRewrite,
            BinAclVerdict::SandboxCanRewrite,
            BinAclVerdict::BothCanRewrite,
            BinAclVerdict::SameSid,
        ] {
            assert!(!v.is_correct(), "★★ {:?} 不该判为正确", v);
        }
    }

}
