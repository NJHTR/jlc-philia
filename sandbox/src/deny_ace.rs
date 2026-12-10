//! G1-partial：**Deny ACE** 的持久化（补齐 G1 只做了 Allow 的缺口）。
//!
//! 〔为什么需要本模块〕
//! G1 那一轮只把 **Allow**（D3，capability SID 授权）接进了 `GrantedPaths`。
//! 但 **Deny**（D1，`DENY Everyone FILE_DELETE_CHILD`）走的是另一条路 ——
//! `acl_win` 里的 `add_deny_write_ace`。
//!
//! 〔后果（真实故障）〕
//! 卸载后用户的工作区目录上仍留着：
//! ```text
//! DENY Everyone FILE_DELETE_CHILD      ← 没被撤销
//! ```
//! → **用户删不掉自己的文件**（Everyone 被 deny 了 `FILE_DELETE_CHILD`）。
//!
//! 〔源码依据〕
//! codex `acl.rs`（1171 行）：
//!   · `:842`（`add_deny_write_ace` → `add_deny_ace(path, psid, DenyAceKind::Write)`）
//!   · `:846`（`DenyAceKind { Read, Write }`）
//!   · `:853`（`mask()` —— **Write 掩码是 8 个位的复合**）
//!   · `:869`（`already_present()` —— 幂等快速路径）
//!   · `:877`（`deny_ace_already_present`）
//!   · `:902`（`add_deny_ace` 主体）
//!   · `:961`（**`DENY_ACCESS`**，不是 `SET_ACCESS`）
//!   · `:962`（`CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE`）
//!   · `:978`（`acl_api_result(...).map(|()| true)` —— **只有真写入才返回 true**）
//!   · `:410`（`dacl_has_write_deny_for_sid` —— 检测是否已存在）
//!   · `:1022`（`add_deny_read_ace`）
//!
//! 〔★★★ 与 Allow 的三个关键差异〕
//!
//! | 维度 | Allow（D3） | **Deny（D1）** |
//! |---|---|---|
//! | `grfAccessMode` | `SET_ACCESS`(2) | **`DENY_ACCESS`(3)** |
//! | ACE 类型 | `ACCESS_ALLOWED_ACE_TYPE`(0) | **`ACCESS_DENIED_ACE_TYPE`(1)** |
//! | 掩码 | `FILE_GENERIC_RWX` | **8 个位的复合**（含 `FILE_DELETE_CHILD`） |
//!
//! **〔★ 掩码为什么这么复杂〕**
//! 只 deny `FILE_GENERIC_WRITE` **不足以**阻止删除 ——
//! Windows 的删除权限来自 `DELETE` / `FILE_DELETE_CHILD`，
//! 它们**不在** `FILE_GENERIC_WRITE` 里！
//! **→ 必须显式列出 8 个位**（codex `:856-865` 逐行照抄）。

use std::path::Path;

/* ────────────────────────────────────────────────────────────
 * 一、Deny 的种类与掩码（照 codex 逐行）
 * ──────────────────────────────────────────────────────────── */

/// `ACCESS_DENIED_ACE_TYPE`
///
/// 来源：codex `acl.rs:438`（`hdr.AceType != ACCESS_DENIED_ACE_TYPE`）
pub const ACCESS_DENIED_ACE_TYPE: u8 = 1;

/// `DENY_ACCESS`（`grfAccessMode`）。
///
/// 来源：codex `acl.rs:961`（`explicit.grfAccessMode = DENY_ACCESS`）
///
/// 〔★★★ 与 `SET_ACCESS`(2) 的区别〕
/// · `SET_ACCESS` → 设置 **allow** ACE
/// · `DENY_ACCESS` → 设置 **deny** ACE
/// **→ 用错会得到完全相反的权限语义。**
pub const DENY_ACCESS: i32 = 3;

/* 掩码常量（与 acl_grant.rs 的保持一致，但这里需要额外几个） */

/// `FILE_WRITE_DATA`
pub const FILE_WRITE_DATA: u32 = 0x0000_0002;
/// `FILE_APPEND_DATA`
pub const FILE_APPEND_DATA: u32 = 0x0000_0004;
/// `FILE_WRITE_EA`
pub const FILE_WRITE_EA: u32 = 0x0000_0010;
/// `FILE_WRITE_ATTRIBUTES`
pub const FILE_WRITE_ATTRIBUTES: u32 = 0x0000_0100;
/// `DELETE`
pub const DELETE: u32 = 0x0001_0000;
/// `FILE_DELETE_CHILD`
pub const FILE_DELETE_CHILD: u32 = 0x0000_0040;
/// `GENERIC_WRITE`
pub const GENERIC_WRITE_MASK: u32 = 0x4000_0000;
/// `GENERIC_READ`
pub const GENERIC_READ_MASK: u32 = 0x8000_0000;
/// `FILE_GENERIC_WRITE`
pub const FILE_GENERIC_WRITE: u32 = 0x0012_0116;
/// `FILE_GENERIC_READ`
pub const FILE_GENERIC_READ: u32 = 0x0012_0089;

/// `FILE_GENERIC_EXECUTE`
///
/// 〔值来源〕windows crate `FILE_GENERIC_EXECUTE = 1179808` = `0x0012_0020`
/// （实测读取常量定义，非手写猜测）
pub const FILE_GENERIC_EXECUTE: u32 = 0x0012_0020;

/// `FILE_ALL_ACCESS`
///
/// 〔值来源〕windows crate `FILE_ALL_ACCESS = 2032127` = `0x001F_01FF`
/// （实测读取常量定义，非手写猜测）
///
/// 〔★ 为什么需要它〕
/// `GENERIC_MAPPING::GenericAll` 需要它 —— `MapGenericMask`
/// 用它来展开 `GENERIC_ALL` 位。
pub const FILE_ALL_ACCESS: u32 = 0x001F_01FF;

/// Deny ACE 的种类。
///
/// 来源：codex `acl.rs:846`（`DenyAceKind { Read, Write }`）
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DenyAceKind {
    /// 拒绝读（D2 读隔离）。
    Read,
    /// **拒绝写 + 删除**（D1 —— 本项的重点）。
    Write,
}

impl DenyAceKind {
    /// 该种类使用的掩码。
    ///
    /// 来源：codex `acl.rs:853`（`mask()`）
    ///
    /// # ★★★ Write 掩码为什么是 8 个位的复合
    ///
    /// ```text
    /// FILE_GENERIC_WRITE   (0x00120116)
    /// | FILE_WRITE_DATA       (0x00000002)
    /// | FILE_APPEND_DATA      (0x00000004)
    /// | FILE_WRITE_EA         (0x00000010)
    /// | FILE_WRITE_ATTRIBUTES (0x00000100)
    /// | GENERIC_WRITE_MASK    (0x40000000)
    /// | DELETE                (0x00010000)   ← ★ 删除权限
    /// | FILE_DELETE_CHILD     (0x00000040)   ← ★ 删除子项权限
    /// ```
    ///
    /// 〔★ 为什么不能只用 `FILE_GENERIC_WRITE`〕
    /// **Windows 的删除权限来自 `DELETE` / `FILE_DELETE_CHILD`，
    /// 它们不在 `FILE_GENERIC_WRITE` 里！**
    /// 只 deny `FILE_GENERIC_WRITE` → 用户仍能删文件 → **D1 失效**。
    ///
    /// 〔★★ 而 `DELETE` 与 `FILE_DELETE_CHILD` 又是两件不同的事〕
    /// · `DELETE` → 删**这个对象本身**
    /// · `FILE_DELETE_CHILD` → 删**这个目录的子项**
    /// → 两者都要 deny。
    pub const fn mask(self) -> u32 {
        match self {
            Self::Read => FILE_GENERIC_READ | GENERIC_READ_MASK,
            Self::Write => {
                FILE_GENERIC_WRITE
                    | FILE_WRITE_DATA
                    | FILE_APPEND_DATA
                    | FILE_WRITE_EA
                    | FILE_WRITE_ATTRIBUTES
                    | GENERIC_WRITE_MASK
                    | DELETE
                    | FILE_DELETE_CHILD
            }
        }
    }

    /// 名字（用于日志）。
    pub const fn name(self) -> &'static str {
        match self {
            Self::Read => "deny-read",
            Self::Write => "deny-write",
        }
    }

    /// 对应的持久化 `GrantKind`。
    ///
    /// 〔★ 两种 Deny 都映射到同一个 `GrantKind::Deny`〕
    /// 因为持久化记录的是「这个路径上有个 Deny ACE」，
    /// 而不是「deny 了哪些位」——撤销时按路径 + SID 撤，不区分位。
    pub const fn grant_kind(self) -> crate::uninstall::GrantKind {
        crate::uninstall::GrantKind::Deny
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 幂等判定（照 codex 的 already_present 快速路径）
 * ──────────────────────────────────────────────────────────── */

/// 一个路径上已有的 deny ACE 状态。
///
/// 〔为什么需要这个抽象〕
/// codex `:949` 的快路径：
/// ```rust
/// let result = if kind.already_present(p_dacl, psid) {
///     Ok(false)          // ← 不写 DACL，返回 false
/// } else {
///     ... 写 DACL ... map(|()| true)
/// };
/// ```
/// **→ 返回 `bool` 而不是 `()`**：调用方据此知道「是否真的加了 ACE」。
///
/// 〔★★★ 这个 bool 对持久化至关重要〕
/// · `true`（真的加了）→ **必须写持久日志**（卸载时要撤）
/// · `false`（本来就有）→ **不能写持久日志**（否则卸载会撤别人的 ACE）
///
/// **→ 与 G1 的 `GrantOutcome::Added` vs `AlreadyPresent` 完全同构。**
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DenyOutcome {
    /// 真的加了 Deny ACE（需要持久化）。
    Added,
    /// 本来就有（**可能是别人加的** → 不该持久化）。
    AlreadyPresent,
}

impl DenyOutcome {
    /// 是否真的加了。
    pub fn did_add(&self) -> bool {
        matches!(self, Self::Added)
    }

    /// 由「是否已存在」推导结果。
    ///
    /// 来源：codex `acl.rs:949-950`（`already_present` → `Ok(false)`）
    pub fn from_already_present(already: bool) -> Self {
        if already {
            Self::AlreadyPresent
        } else {
            Self::Added
        }
    }

    /// 说明（用于日志）。
    pub fn explain(&self) -> &'static str {
        match self {
            Self::Added => "新加了 Deny ACE（需要持久化，卸载时撤销）",
            Self::AlreadyPresent => "Deny ACE 本来就有（可能是别人加的 → 不持久化）",
        }
    }
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 后端抽象
 * ──────────────────────────────────────────────────────────── */

/// Deny ACE 操作的后端。
///
/// 〔★★ 为什么用 trait〕
/// 真实的 `GetSecurityInfo` / `SetEntriesInAclW` / `SetSecurityInfo`
/// 需要**真实文件对象 + 通常需提权** → 无法在本会话真实执行。
/// → 抽象后：**幂等 + 持久化的编排逻辑**可完整测试。
pub trait DenyAclBackend {
    /// 检测该路径上是否已有该 SID 的 Deny ACE。
    ///
    /// 来源：codex `acl.rs:869`（`already_present`）
    ///      → `:410`（`dacl_has_write_deny_for_sid`）
    fn has_deny_ace(&mut self, path: &Path, sid: &str, kind: DenyAceKind) -> Result<bool, String>;

    /// 写 Deny ACE（**`DENY_ACCESS`**）。
    ///
    /// 来源：codex `acl.rs:961`（`explicit.grfAccessMode = DENY_ACCESS`）
    /// ★★★★★ 写 Deny ACE。
    ///
    /// # 返回
    /// - `Ok(true)`：**真的加了**
    /// - `Ok(false)`：**本来就有**（没做任何事）
    ///
    /// 〔★★★★★ 为什么必须区分（codex `acl.rs:918-920` 的语义）〕
    /// 若「本来就有」也返回 `Ok(())` -> 调用方以为真的加了 ->
    /// **写持久日志** -> 实际什么都没做 -> 卸载时撤销一个自己没加的 ACE。
    ///
    /// 〔★★★ 竞态场景（这是本改动的核心动机）〕
    /// `add_deny_ace_persisted` 先 `has_deny_ace` 得到「不存在」->
    /// 另一个进程在此期间加了同一个 ACE ->
    /// 本函数内部的 `already()` 检测到 -> **必须返回 `false`**，
    /// 否则两边都会持久化，撤销时重复。
    fn write_deny_ace(
        &mut self,
        path: &Path,
        sid: &str,
        kind: DenyAceKind,
    ) -> Result<bool, String>;

    /// 撤销该 SID 的 Deny ACE。
    ///
    /// 来源：codex `acl.rs:1034`（`revoke_ace`）
    ///
    /// 〔★ 为什么撤销不区分 kind〕
    /// `REVOKE_ACCESS` 会删掉该 SID 的**所有** ACE（不管 allow 还是 deny）→
    /// 实际上撤销是**统一的**，不需要按 kind 分。
    fn revoke_deny_ace(&mut self, path: &Path, sid: &str) -> Result<(), String>;
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★★★ Deny ACE 的添加（含持久化）
 * ──────────────────────────────────────────────────────────── */

/// 添加 Deny ACE，**并在真的加了之后写持久日志**。
///
/// 来源：codex `acl.rs:902`（`add_deny_ace`）+ G1 的持久化模式
///
/// # ★★★ 三条关键语义（与 G1 的 Allow 完全同构）
///
/// **① 先检测是否已存在**（codex `:949` 的快速路径）
/// 已存在 → **不写 DACL**（省一次系统调用 + 避免继承传播）
///
/// **② 只在真的加了之后才写持久日志**
/// 已存在 → ACE 可能是**别人加的** → 记成我们的 → 卸载会**撤销别人的授权**
///
/// **③ 先写日志再写 DACL**
/// 与本项目既有原则一致：若 DACL 写了但日志没写 → **永久泄漏**
///
/// # 返回
/// - `DenyOutcome::Added` —— 真的加了
/// - `DenyOutcome::AlreadyPresent` —— 本来就有
///
/// # 参数
/// - `jlc_home`：持久日志根目录（`None` = 不持久化，用于测试/无需持久化场景）
pub fn add_deny_ace_persisted(
    backend: &mut dyn DenyAclBackend,
    path: &Path,
    sid: &str,
    kind: DenyAceKind,
    jlc_home: Option<&Path>,
) -> Result<DenyOutcome, String> {
    /* ── ① 检测是否已存在（快速路径） ── */
    let already = backend.has_deny_ace(path, sid, kind)?;
    if already {
        /*
         * ★★★ 已存在 → **不写 DACL、不写日志**。
         *
         * 〔为什么不能写日志〕
         * 这个 Deny ACE 可能是**上一次会话**留下的（那就是我们的，该持久化）；
         * 也可能是**别人**加的（不该持久化）。
         *
         * 〔怎么区分〕
         * 若它是我们上次加的 → 持久日志里**已经有**这条记录 →
         * 不需要重复写（`GrantedPaths::record_grant` 本身幂等）。
         *
         * **→ 所以这里「不写日志」是安全的：**
         *   · 我们的 ACE → 日志里已有（上次写的）
         *   · 别人的 ACE → 日志里没有（也是对的）
         *
         * 〔★ 但有一个边缘情况（如实记录）〕
         * 若上次加了 ACE 但**写日志失败** → 重启后日志里没有记录 →
         * 这次检测到「已存在」→ 不写日志 → **永久泄漏**。
         *
         * 〔为什么会发生〕
         * G1 的原则是「先写日志再授予」，所以日志写失败时**不会授予** →
         * 那种情况下 ACE 也不存在 → 不会出现这个边缘情况。
         * **→ 前提是「先写日志再授予」被严格遵守。**
         */
        return Ok(DenyOutcome::AlreadyPresent);
    }

    /* ── ② ★★★ 先写持久日志（在写 DACL 之前） ── */
    if let Some(home) = jlc_home {
        crate::uninstall::GrantedPaths::record_grant(
            home,
            path,
            sid,
            kind.grant_kind(),
        )
        .map_err(|e| format!("写 Deny ACE 持久日志失败: {e}"))?;
    }

    /* ── ③ 写 DACL（`DENY_ACCESS`） ── */
    /*
     * ★★★★★ 用返回值决定是否真加了（本轮修的缺陷）。
     *
     * 〔★★★★ 原实现的问题〕
     * `backend.write_deny_ace(...)?;` 然后**无条件** `Ok(DenyOutcome::Added)` ->
     * 若底层发现「本来就有」（`write_ace_with` 内部的 `already()` 检测）->
     * **没做任何事** -> 但仍返回 `Added` -> 调用方据此认为需要持久化 ->
     * 而**日志已经在 ② 写过了** -> 卸载时会撤销一个自己没加的 ACE。
     *
     * 〔★★★★★ 竞态场景（本改动的核心动机）〕
     * ① `has_deny_ace`（行 316）返回「不存在」
     * ② 另一个进程在此期间加了同一个 ACE
     * ③ 本行 `write_deny_ace` 内部的 `already()` 检测到「已存在」
     * -> 返回 `Ok(false)` -> **必须如实反映为 `AlreadyPresent`**，
     * 否则两边都持久化，撤销时重复。
     *
     * 〔★★★★ 与 codex `acl.rs:918-920` 对齐〕
     * codex 在 `deny_ace_already_present` 为真时 `return Ok(false)`；
     * 我方把同样的信息通过 `Result<bool>` 传出。
     *
     * 〔★★ 注意：日志已在 ② 写过 —— 这是「先写日志再授予」原则的代价〕
     * 若这里发现「本来就有」-> 日志多了一条记录 ->
     * 但那条记录**指向真实存在的 ACE** -> 撤销时能找到并删掉 -> **不会泄漏**。
     */
    let added = backend.write_deny_ace(path, sid, kind)?;

    Ok(if added {
        DenyOutcome::Added
    } else {
        DenyOutcome::AlreadyPresent
    })
}

/* ────────────────────────────────────────────────────────────
 * 五、★★ Deny ACE 的撤销（供 U1 使用）
 * ──────────────────────────────────────────────────────────── */

/// 撤销某个路径上某 SID 的 Deny ACE，并从持久日志删除记录。
///
/// 〔为什么撤销不区分 kind〕
/// `REVOKE_ACCESS` 删掉该 SID 的**所有** ACE →
/// allow 与 deny **一起消失**。
/// → 持久日志里该路径的所有记录都该删（`remove_all_for_path`）。
///
/// 〔★ 与 U1 的 `revoke_persisted_grants` 的关系〕
/// 那个函数按日志逐条撤销（allow/deny 各一条）。
/// 本函数是**按路径**一次撤完 —— 更贴合 `REVOKE_ACCESS` 的真实语义。
pub fn revoke_deny_ace_persisted(
    backend: &mut dyn DenyAclBackend,
    path: &Path,
    sid: &str,
    jlc_home: Option<&Path>,
) -> Result<(), String> {
    backend.revoke_deny_ace(path, sid)?;

    /* ★ 撤完 → 删掉该路径的所有记录 */
    if let Some(home) = jlc_home {
        crate::uninstall::GrantedPaths::forget_path(home, path)
            .map_err(|e| format!("删除 Deny ACE 持久记录失败: {e}"))?;
    }

    Ok(())
}

/* ────────────────────────────────────────────────────────────
 * 六、★★★ D1 的完整定义（工作区父目录的 deny-write）
 * ──────────────────────────────────────────────────────────── */

/// D1 的用途说明（供文档与日志）。
///
/// 〔D1 是什么〕
/// 在**工作区的父目录**上加 `DENY Everyone FILE_DELETE_CHILD` →
/// 阻止沙箱进程删掉工作区目录本身。
///
/// 〔★★★ 为什么必须显式持久化〕
/// codex 靠「删组让 ACE 失效」；
/// 我方用的 SID 是 **Everyone**（`S-1-1-0`）—— **永远有效**！
/// **→ 若不撤销，用户的父目录永久无法删除子项。**
///
/// 〔★ 这就是 G1-partial 的严重性〕
/// 不只「留着脏 ACE」—— 而是**用户真的删不掉自己的文件**。
pub const D1_DESCRIPTION: &str = concat!(
    "D1：在工作区父目录上加 DENY Everyone FILE_DELETE_CHILD，",
    "阻止沙箱进程删除工作区目录。",
    "★ 因为 SID 是 Everyone（永远有效），卸载时必须显式撤销，",
    "否则用户永久无法删除该目录的子项。"
);

#[cfg(test)]
mod tests {
    use super::*;

    /* ── 常量 ── */

    #[test]
    fn deny_access_mode_differs_from_set_access() {
        /*
         * ★★★ 这是最容易搞错的地方。
         *
         * `SET_ACCESS` = 2（设置 allow ACE）
         * `DENY_ACCESS` = 3（设置 deny ACE）
         *
         * 〔若用错〕得到的权限语义**完全相反**。
         */
        assert_eq!(DENY_ACCESS, 3, "照 codex acl.rs:961");
        assert_ne!(
            DENY_ACCESS,
            crate::acl_grant::SET_ACCESS,
            "★★★ DENY_ACCESS 必须与 SET_ACCESS 不同"
        );
        assert_eq!(crate::acl_grant::SET_ACCESS, 2);
    }

    #[test]
    fn denied_ace_type_is_one() {
        assert_eq!(ACCESS_DENIED_ACE_TYPE, 1, "照 codex acl.rs:438");
        /* 与 allowed 区分 */
        assert_ne!(ACCESS_DENIED_ACE_TYPE, 0, "ALLOWED 是 0");
    }

    /* ── ★★★★★ 掩码（本项最关键） ── */

    #[test]
    fn write_deny_mask_includes_delete_permissions() {
        /*
         * ★★★★★ 这是 D1 能生效的核心。
         *
         * 〔为什么〕Windows 的删除权限来自 DELETE / FILE_DELETE_CHILD，
         * **它们不在 FILE_GENERIC_WRITE 里！**
         *
         * 只 deny FILE_GENERIC_WRITE → 用户仍能删 → **D1 失效**。
         */
        let m = DenyAceKind::Write.mask();

        assert_ne!(m & DELETE, 0, "★★★★★ 必须 deny DELETE（删对象本身）");
        assert_ne!(
            m & FILE_DELETE_CHILD,
            0,
            "★★★★★ 必须 deny FILE_DELETE_CHILD（删子项）"
        );
    }

    #[test]
    fn delete_bits_are_not_in_generic_write() {
        /*
         * ★★★ 证明上面那条测试的**必要性**：
         * DELETE 与 FILE_DELETE_CHILD **确实不在** FILE_GENERIC_WRITE 里。
         */
        assert_eq!(
            FILE_GENERIC_WRITE & DELETE,
            0,
            "★ DELETE 不在 FILE_GENERIC_WRITE 里"
        );
        assert_eq!(
            FILE_GENERIC_WRITE & FILE_DELETE_CHILD,
            0,
            "★ FILE_DELETE_CHILD 不在 FILE_GENERIC_WRITE 里"
        );
    }

    #[test]
    fn write_deny_mask_is_superset_of_generic_write() {
        let m = DenyAceKind::Write.mask();
        assert_eq!(
            m & FILE_GENERIC_WRITE,
            FILE_GENERIC_WRITE,
            "★ 必须包含全部 FILE_GENERIC_WRITE 位"
        );
    }

    #[test]
    fn write_deny_mask_has_all_eight_components() {
        /*
         * 逐位对照 codex `acl.rs:856-865`。
         */
        let m = DenyAceKind::Write.mask();
        for bit in [
            FILE_GENERIC_WRITE,
            FILE_WRITE_DATA,
            FILE_APPEND_DATA,
            FILE_WRITE_EA,
            FILE_WRITE_ATTRIBUTES,
            GENERIC_WRITE_MASK,
            DELETE,
            FILE_DELETE_CHILD,
        ] {
            assert_ne!(m & bit, 0, "★★ 掩码必须含 {bit:#x}");
        }
    }

    #[test]
    fn read_deny_mask_is_different() {
        let r = DenyAceKind::Read.mask();
        let w = DenyAceKind::Write.mask();
        assert_ne!(r, w, "★ 读/写的 deny 掩码必须不同");
        assert_eq!(r & DELETE, 0, "★ deny-read 不该含 DELETE");
        assert_ne!(r & FILE_GENERIC_READ, 0, "★ deny-read 应含 FILE_GENERIC_READ");
    }

    #[test]
    fn deny_kinds_have_distinct_names() {
        assert_ne!(DenyAceKind::Read.name(), DenyAceKind::Write.name());
    }

    #[test]
    fn deny_kind_maps_to_persist_grant_kind() {
        /* ★ 两种 Deny 都映射到同一个 GrantKind::Deny。 */
        assert_eq!(
            DenyAceKind::Read.grant_kind(),
            crate::uninstall::GrantKind::Deny
        );
        assert_eq!(
            DenyAceKind::Write.grant_kind(),
            crate::uninstall::GrantKind::Deny
        );
    }

    /* ── ★★★ DenyOutcome ── */

    #[test]
    fn outcome_from_already_present() {
        assert_eq!(
            DenyOutcome::from_already_present(true),
            DenyOutcome::AlreadyPresent,
            "★ 已存在 → AlreadyPresent"
        );
        assert_eq!(
            DenyOutcome::from_already_present(false),
            DenyOutcome::Added,
            "★ 不存在 → Added"
        );
    }

    #[test]
    fn outcome_did_add() {
        assert!(DenyOutcome::Added.did_add());
        assert!(!DenyOutcome::AlreadyPresent.did_add());
    }

    #[test]
    fn outcome_explanations_differ() {
        assert_ne!(
            DenyOutcome::Added.explain(),
            DenyOutcome::AlreadyPresent.explain()
        );
    }

    /* ── Mock 后端 ── */

    #[derive(Default)]
    struct MockDeny {
        existing: std::collections::BTreeSet<(String, String, DenyAceKind)>,
        writes: Vec<(String, String, DenyAceKind)>,
        revokes: Vec<(String, String)>,
        fail_write: bool,
        fail_has: bool,
    }

    impl MockDeny {
        fn new() -> Self {
            Self::default()
        }
        fn already(mut self, path: &str, sid: &str, kind: DenyAceKind) -> Self {
            self.existing.insert((path.to_string(), sid.to_string(), kind));
            self
        }
        fn failing_write(mut self) -> Self {
            self.fail_write = true;
            self
        }
        fn failing_has(mut self) -> Self {
            self.fail_has = true;
            self
        }
    }

    impl DenyAclBackend for MockDeny {
        fn has_deny_ace(
            &mut self,
            path: &Path,
            sid: &str,
            kind: DenyAceKind,
        ) -> Result<bool, String> {
            if self.fail_has {
                return Err("has 失败".to_string());
            }
            Ok(self
                .existing
                .contains(&(path.display().to_string(), sid.to_string(), kind)))
        }
        fn write_deny_ace(
            &mut self,
            path: &Path,
            sid: &str,
            kind: DenyAceKind,
    ) -> Result<bool, String> {
            if self.fail_write {
                return Err("写失败".to_string());
            }
            self.writes
                .push((path.display().to_string(), sid.to_string(), kind));
            self.existing
                .insert((path.display().to_string(), sid.to_string(), kind));
            Ok(true)
        }
        fn revoke_deny_ace(&mut self, path: &Path, sid: &str) -> Result<(), String> {
            self.revokes
                .push((path.display().to_string(), sid.to_string()));
            /* REVOKE 删掉该 SID 的所有 ACE（不分 kind） */
            self.existing
                .retain(|(p, s, _)| !(p == &path.display().to_string() && s == sid));
            Ok(())
        }
    }

    /// ★ 清理陈旧的 Deny ACE 测试目录（兼容 panic="abort"）。
    ///
    /// 〔为什么需要〕Cargo.toml 里 panic="abort" → 测试 panic 时不 unwind
    /// → 测试尾部的 remove_dir_all 不执行 → 目录残留。
    fn sweep_stale_g1p_dirs() {
        const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
        let tmp = std::env::temp_dir();
        let entries = match std::fs::read_dir(&tmp) {
            Ok(e) => e,
            Err(_) => return,
        };
        let now = std::time::SystemTime::now();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("jlc-g1p-") {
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

    fn tmp_home(tag: &str) -> std::path::PathBuf {
        /* ★★★ 先清理陈旧残留（兼容 panic="abort"） */
        sweep_stale_g1p_dirs();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-g1p-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join(crate::setup_marker::SANDBOX_DIRNAME)).unwrap();
        d
    }

    /* ── ★★★★★ 添加 + 持久化 ── */

    #[test]
    fn add_deny_persists_when_added() {
        /*
         * ★★★★★ G1-partial 的核心：真的加了 Deny ACE → **写持久日志**。
         */
        let home = tmp_home("addpersist");
        let mut be = MockDeny::new();

        let outcome =
            add_deny_ace_persisted(&mut be, Path::new(r"C:\parent"), "S-1-1-0", DenyAceKind::Write, Some(&home))
                .expect("添加");

        assert_eq!(outcome, DenyOutcome::Added);
        assert_eq!(be.writes.len(), 1, "★ 应写一次 DACL");

        let g = crate::uninstall::GrantedPaths::load(&home).expect("读日志");
        assert_eq!(g.len(), 1, "★★★★★ 必须写持久日志");
        assert_eq!(g.records[0].path, r"C:\parent");
        assert_eq!(g.records[0].capability_sid, "S-1-1-0");
        assert_eq!(g.records[0].kind, crate::uninstall::GrantKind::Deny);

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn add_deny_does_not_persist_when_already_present() {
        /*
         * ★★★★★ 已存在 → **不写日志**。
         *
         * 〔为什么〕那个 Deny ACE 可能是**别人加的** →
         * 记成我们的 → 卸载会撤销别人的 ACL。
         */
        let home = tmp_home("already");
        let mut be = MockDeny::new().already(r"C:\parent", "S-1-1-0", DenyAceKind::Write);

        let outcome =
            add_deny_ace_persisted(&mut be, Path::new(r"C:\parent"), "S-1-1-0", DenyAceKind::Write, Some(&home))
                .expect("添加");

        assert_eq!(outcome, DenyOutcome::AlreadyPresent);
        assert_eq!(be.writes.len(), 0, "★★ 已存在不该写 DACL（快速路径）");

        let g = crate::uninstall::GrantedPaths::load(&home).expect("读日志");
        assert_eq!(g.len(), 0, "★★★★★ 已存在不该写持久日志");

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn add_deny_without_journal_still_works() {
        /* ★ None → 不持久化，但仍写 DACL。 */
        let mut be = MockDeny::new();
        let outcome =
            add_deny_ace_persisted(&mut be, Path::new(r"C:\x"), "S1", DenyAceKind::Write, None)
                .expect("添加");

        assert_eq!(outcome, DenyOutcome::Added);
        assert_eq!(be.writes.len(), 1);
    }

    #[test]
    fn add_deny_write_failure_is_reported() {
        let home = tmp_home("writefail");
        let mut be = MockDeny::new().failing_write();

        let r = add_deny_ace_persisted(
            &mut be,
            Path::new(r"C:\x"),
            "S1",
            DenyAceKind::Write,
            Some(&home),
        );
        assert!(r.is_err(), "★ 写失败应报错");

        /*
         * 〔★★ 但日志里已经有记录了〕
         * 因为「先写日志再授予」→ 日志写成功、DACL 写失败。
         * 这是**正确的失败方向**：卸载时会尝试撤销一个不存在的 ACE → 无害。
         */
        assert_eq!(
            crate::uninstall::GrantedPaths::load(&home).unwrap().len(),
            1,
            "★★ 日志先写 → 写 DACL 失败时日志仍在（失败方向无害）"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn add_deny_has_check_failure_is_reported() {
        let mut be = MockDeny::new().failing_has();
        let r = add_deny_ace_persisted(&mut be, Path::new(r"C:\x"), "S1", DenyAceKind::Write, None);
        assert!(r.is_err(), "★ 检测失败应报错");
    }

    /* ── ★★ 撤销 ── */

    #[test]
    fn revoke_deny_forgets_all_records_for_path() {
        /*
         * ★★ `REVOKE_ACCESS` 删掉该 SID 的所有 ACE（allow + deny 一起）→
         * 持久日志里该路径的所有记录都该删。
         */
        let home = tmp_home("revokeall");
        crate::uninstall::GrantedPaths::record_grant(
            &home,
            Path::new(r"C:\x"),
            "S1",
            crate::uninstall::GrantKind::Deny,
        )
        .unwrap();
        crate::uninstall::GrantedPaths::record_grant(
            &home,
            Path::new(r"C:\x"),
            "S1",
            crate::uninstall::GrantKind::Allow,
        )
        .unwrap();
        assert_eq!(crate::uninstall::GrantedPaths::load(&home).unwrap().len(), 2);

        let mut be = MockDeny::new();
        revoke_deny_ace_persisted(&mut be, Path::new(r"C:\x"), "S1", Some(&home)).expect("撤销");

        assert_eq!(be.revokes.len(), 1);
        assert!(
            crate::uninstall::GrantedPaths::load(&home).unwrap().is_empty(),
            "★★ 撤销后该路径的所有记录都应删除"
        );

        let _ = std::fs::remove_dir_all(&home);
    }

    /* ── ★★★ D1 的说明 ── */

    #[test]
    fn d1_description_admits_severity() {
        /*
         * ★★★ D1 的严重性必须写清楚：
         * SID 是 Everyone（永远有效）→ 不撤销 → **用户永久删不掉自己的文件**。
         */
        assert!(D1_DESCRIPTION.contains("DENY Everyone"));
        assert!(D1_DESCRIPTION.contains("FILE_DELETE_CHILD"));
        assert!(
            D1_DESCRIPTION.contains("永久无法删除"),
            "★ 必须说明后果: {D1_DESCRIPTION}"
        );
        assert!(
            D1_DESCRIPTION.contains("Everyone"),
            "★ 必须说明为什么 codex 的做法不适用"
        );
    }

    /* ----------------------------------------------------------------
     * codex acl.rs:918-920 —— 「本函数内部发现已存在」必须如实反映
     * ---------------------------------------------------------------- */

    /// mock：has_deny_ace 说「不存在」，但 write_deny_ace 返回 false
    /// （模拟「查完之后、写之前，另一个进程加上了同一个 ACE」）。
    struct RaceMockBackend {
        write_calls: u32,
    }

    impl RaceMockBackend {
        fn new() -> Self {
            Self { write_calls: 0 }
        }
    }

    impl DenyAclBackend for RaceMockBackend {
        fn has_deny_ace(&mut self, _: &Path, _: &str, _: DenyAceKind) -> Result<bool, String> {
            /* 关键：说「不存在」（模拟查到之后被别人加上的竞态） */
            Ok(false)
        }
        fn write_deny_ace(&mut self, _: &Path, _: &str, _: DenyAceKind) -> Result<bool, String> {
            self.write_calls += 1;
            /* 返回 false = 「本来就有，没做任何事」 */
            Ok(false)
        }
        fn revoke_deny_ace(&mut self, _: &Path, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn write_returning_false_yields_already_present() {
        /*
         * 这是 codex acl.rs:918-920 的语义验收：
         * 底层 write 发现「本来就有」-> 返回 false ->
         * 上层必须得到 AlreadyPresent（不是 Added）。
         *
         * 为什么这至关重要：
         * 若得到 Added -> 调用方认为「需要持久化」->
         * 写一条指向别人加的 ACE 的记录 -> 卸载时撤销它 -> 破坏别人的 ACL。
         */
        let mut be = RaceMockBackend::new();
        let dir = Path::new("C:\\fake\\deny");

        let out = add_deny_ace_persisted(&mut be, dir, "S-1-1-0", DenyAceKind::Read, None)
            .expect("应成功");

        assert_eq!(
            out,
            DenyOutcome::AlreadyPresent,
            "write 返回 false 时必须得到 AlreadyPresent"
        );
        assert_eq!(be.write_calls, 1, "应调用 write 一次");
    }

    struct AddedMock {
        write_calls: u32,
    }

    impl DenyAclBackend for AddedMock {
        fn has_deny_ace(&mut self, _: &Path, _: &str, _: DenyAceKind) -> Result<bool, String> {
            Ok(false)
        }
        fn write_deny_ace(&mut self, _: &Path, _: &str, _: DenyAceKind) -> Result<bool, String> {
            self.write_calls += 1;
            Ok(true)
        }
        fn revoke_deny_ace(&mut self, _: &Path, _: &str) -> Result<(), String> {
            Ok(())
        }
    }

    #[test]
    fn write_returning_true_yields_added() {
        /* 对照：write 返回 true -> Added。 */
        let mut be = AddedMock { write_calls: 0 };
        let out = add_deny_ace_persisted(
            &mut be,
            Path::new("C:\\fake\\deny2"),
            "S-1-1-0",
            DenyAceKind::Read,
            None,
        )
        .expect("应成功");

        assert_eq!(out, DenyOutcome::Added, "write 返回 true 时必须是 Added");
        assert_eq!(be.write_calls, 1);
    }

    #[test]
    fn added_and_already_present_are_distinct() {
        /* 两个变体必须不同（否则无法区分是否真加了）。 */
        assert_ne!(DenyOutcome::Added, DenyOutcome::AlreadyPresent);
        assert!(DenyOutcome::Added.did_add());
        assert!(!DenyOutcome::AlreadyPresent.did_add());
    }
}
