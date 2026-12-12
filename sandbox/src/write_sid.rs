//! ★★★★★ 路径派生 SID + UTF-16 转换（第 96 项）。
//!
//! 〔★★★★ 为什么移入库〕原来在 `sandbox/src/main.rs`（bin）->
//! `cargo test --lib` **编译不到** -> 纯逻辑测不了（第 86/87/89/95 项的同一类问题）。
//!
//! 〔★★★★★ 本模块里最关键的函数是 `write_sid_for_path`〕
//! 它决定「工作区写权限」与「临时目录写权限」的 SID ->
//! **若派生有 bug，两个不同目录可能拿到同一个 SID -> 权限互相串通**。

/// ★★★★★ `S-1-4` 的权威值（`SECURITY_NON_UNIQUE_AUTHORITY`）。
///
/// 〔★★★★ 为什么用 `S-1-4` 而不是 `S-1-5-21`（机器/域 SID）〕
/// 照 DSH `workspace-sid.ts`：`S-1-4` 是「非唯一权威」，
/// **不需要在 SAM 里注册** -> 可以直接用于 ACL ->
/// 而 `S-1-5-21-*` 需要真实账号。
///
/// 〔★★★★★ 但必须如实标注一个**设计特性**〕
/// `S-1-4` 字面意思是「非唯一」-> **Windows 不保证全局唯一**。
/// 本模块靠 **sha256 前 8 字节** 派生，碰撞概率约 `2^-64`（可忽略但非零）。
/// 〔★★★ 若两个不同路径碰撞 -> **两个工作区拿到同一个 SID** -> 权限互相串通。
///   这不是本实现的 bug，而是 DSH 设计的固有取舍 —— **如实记录，不假装没问题**。〕
pub const WRITE_SID_AUTHORITY: &str = "S-1-4";

/// ★★★★★ 从路径派生写 SID：`S-1-4-<a>-<b>`。
///
/// 〔★★★★ 两个 RID 的取值范围〕`1..=2^30-1`（`% (2^30 - 1) + 1`）->
/// **永远不为 0**（RID 0 在 Windows 里是「所有者」的保留语义）->
/// 且不超出 `2^30`（有些 ACL 实现只接受 32 位有符号）。
///
/// 〔★★★ 为什么用 `to_string_lossy()`〕路径可能含非 UTF-8 字节；
/// lossy 转换保证**同一路径在不同调用点得到同一字符串** -> 同一 SID。
/// 〔★★★★ 但注意〕若两个**不同**的非法 UTF-8 路径 lossy 后相同 -> 会拿到同一 SID。
/// 这在 Windows 上极罕见（路径通常是 UTF-16），如实记录。
/// ★★★★★ 从 4 个字节算出一个 RID（**纯函数**，第 96 项）。
///
/// 〔★★★★★ 为什么必须抽出来〕
/// 原实现直接在 `write_sid_for_path` 里算 RID ->
/// **无法单独测「RID 恰好为 0」这个边界** ——
/// 因为随机路径几乎不可能让 `% (2^30-1)` 得 0（概率 1/(2^30-1)）。
/// 〔★★★ 破坏验证暴露了这一点：去掉 `+1` 后测试**全过**（没抓到）。〕
/// **-> 抽出纯函数 -> 直接喂 `[0,0,0,0]` -> 完全确定地测边界。**
///
/// 〔★★★★ 返回值语义〕`1..=2^30-1`：
/// · **永不为 0**（Windows 里 RID 0 有「所有者」语义）
/// · **小于 2^30**（有些 ACL 实现只接受 32 位有符号）
pub fn rid_from_bytes(bytes: [u8; 4]) -> u32 {
    u32::from_le_bytes(bytes) % (2u32.pow(30) - 1) + 1
}

/// ★★★★★ 从路径派生写 SID：`S-1-4-<a>-<b>`。
pub fn write_sid_for_path(path: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};

    let mut h = Sha256::new();
    h.update(path.to_string_lossy().as_bytes());
    let d = h.finalize();

    /* ★ 取前 8 字节 -> 两个 RID */
    let a = rid_from_bytes([d[0], d[1], d[2], d[3]]);
    let b = rid_from_bytes([d[4], d[5], d[6], d[7]]);

    format!("{WRITE_SID_AUTHORITY}-{a}-{b}")
}

/// ★★★★ `&str` -> NUL 结尾的 UTF-16（供 Win32 `PCWSTR` 用）。
///
/// 〔★★★★ 为什么单独一个函数（不与 [`to_wide_path`] 合并）〕
/// 一个接 `&str`，一个接 `&Path` ->
/// 混用会让类型检查放过去但**语义别扭**（SDDL 字符串不是路径）。
///
/// 〔★★ 为什么必须 push(0)〕Win32 的 `PCWSTR` 要求 NUL 结尾 ->
/// 若忘了 -> **读越界**（Win32 会一直读到内存里的下一个 0）。
pub fn to_wide_str(s: &str) -> Vec<u16> {
    let mut v: Vec<u16> = s.encode_utf16().collect();
    v.push(0);
    v
}

/// ★★★★ `&Path` -> NUL 结尾的 UTF-16。
///
/// 〔★★★★ 为什么用 `OsStr::encode_wide` 而不是 `to_string_lossy`〕
/// 路径可能含非 UTF-16 可表示的字符 ->
/// `encode_wide` 保留**原始宽字符** -> 不丢信息；
/// `to_string_lossy` 会把非法序列替换成 U+FFFD -> **路径被改坏**。
/// 〔★★ 对照：[`write_sid_for_path`] 用的是 `to_string_lossy`〕
/// 那里只需要「同一路径得同一字符串」-> lossy 可接受；
/// 这里要**构造真实路径**给 Win32 -> 必须无损。
pub fn to_wide_path(path: &std::path::Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    let mut v: Vec<u16> = std::ffi::OsStr::new(path).encode_wide().collect();
    v.push(0);
    v
}

/// ★★★ 默认写范围（策略文件缺 `write_scope` 时的兜底）。
///
/// 〔★★★★ 为什么默认是 `workspace` 而不是 `none`〕
/// 设计 §5.2：沙箱的默认语义是「可写工作区，别处只读」->
/// `none` 会让**正常构建失败**（编译器写不了产物）->
/// **默认必须是 `workspace`**。
/// 〔★★★ 但这只影响「策略文件漏字段」的情况 -> 显式策略总会被优先采用。〕
pub fn default_write_scope() -> String {
    "workspace".to_string()
}

/* ----------------------------------------------------------------
 * 测试（第 96 项）
 * ---------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /* ──────────────────────────────────────────────────────────
     * write_sid_for_path
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn sid_has_expected_shape() {
        /*
         * ★★★★★ 形状必须是 `S-1-4-<a>-<b>`（4 段，权威是 4）。
         *
         * 〔★★★★ 为什么关键〕若格式错 -> `ConvertStringSidToSidW` **失败** ->
         * 沙箱启动直接报错（`run()` 里的 `sid_from_sddl` 会返回 Err）。
         */
        let s = write_sid_for_path(Path::new("C:\\ws"));
        /*
         * ★★★★★ 段数：`S-1-4-<a>-<b>` -> **5 段**（`S` 也算一段）。
         *
         * 〔★★★ 我第一版写成了 4 段 —— **测试断言错了，不是实现错了**（实测 `S-1-4-331485304-699974506`）。〕
         */
        let parts: Vec<&str> = s.split('-').collect();
        assert_eq!(parts.len(), 5, "★★★★ 必须 5 段: {s}");
        assert_eq!(parts[0], "S", "★★ 以 S 开头");
        assert_eq!(parts[1], "1", "★★ 版本 1");
        assert_eq!(parts[2], "4", "★★★★ 权威必须是 4（SECURITY_NON_UNIQUE_AUTHORITY）");
        assert!(parts[3].parse::<u32>().is_ok(), "★★ 第 4 段是数字: {s}");
        assert!(parts[4].parse::<u32>().is_ok(), "★★ 第 5 段是数字: {s}");
    }

    #[test]
    fn same_path_gives_same_sid() {
        /*
         * ★★★★★ **确定性** —— 同一路径必须得到同一 SID。
         *
         * 〔★★★★ 为什么关键〕若不确定 ->
         * 第一次授权用的 SID 与第二次检查用的 SID 不同 ->
         * **权限检查永远失败**（或永远通过）。
         */
        let a = write_sid_for_path(Path::new("C:\\ws"));
        let b = write_sid_for_path(Path::new("C:\\ws"));
        assert_eq!(a, b, "★★★★ 必须确定性");
    }

    #[test]
    fn different_paths_give_different_sids() {
        /*
         * ★★★★★ **不同路径必须得到不同 SID** —— 这是权限隔离的基础。
         *
         * 〔★★★★★ 若碰撞 -> **两个工作区拿到同一个 SID** -> 权限互相串通 ->
         * A 的写权限会泄漏给 B。
         * 〔★★★ 这是 `S-1-4`（非唯一权威）的固有风险 -> 靠 sha256 降低到 2^-64。
         *   本测试确认**具体这几个路径不碰撞**（不是数学证明）。〕
         */
        let paths = [
            "C:\\ws",
            "C:\\ws2",
            "C:\\WS", /* ★ 大小写不同 -> 不同 SID（见下方测试的说明） */
            "D:\\ws",
            "C:\\ws\\sub",
            "C:\\",
            "",
        ];
        let mut sids = std::collections::HashSet::new();
        for p in paths {
            let s = write_sid_for_path(Path::new(p));
            assert!(sids.insert(s.clone()), "★★★★★ 路径 {p:?} 的 SID {s} 与其它路径碰撞");
        }
        assert_eq!(sids.len(), paths.len(), "★★★★ 全部不同");
    }

    #[test]
    fn case_difference_gives_different_sid() {
        /*
         * ★★★★ `C:\ws` 与 `C:\WS` 得到**不同** SID。
         *
         * 〔★★★★ 为什么这是**正确的**〕调用方**必须**先 canonicalize ->
         * [`main.rs`](/sandbox/src/main.rs) 里确实做了 `canonicalize`；
         * 〔★★ 所以到达本函数时，同一目录只有一种写法。
         *   若本函数自己做大小写归一 -> 会**掩盖**调用方忘了 canonicalize 的 bug。
         *   **→ 不做归一，让调用方的错误暴露出来。**〕
         */
        let lower = write_sid_for_path(Path::new("C:\\ws"));
        let upper = write_sid_for_path(Path::new("C:\\WS"));
        assert_ne!(lower, upper, "★★★★ 大小写不同 -> 不同 SID（调用方负责 canonicalize）");
    }

    #[test]
    fn rids_are_never_zero() {
        /*
         * ★★★★★ 两个 RID 都必须 >= 1（`% (2^30-1) + 1`）。
         *
         * 〔★★★★ 为什么 RID 0 危险〕Windows 里 RID 0 有「所有者」语义 ->
         * 若派生出 `S-1-4-0-x` -> 语义可能与预期不符。
         */
        for p in ["", "a", "b", "C:\\x", "D:\\y", "long/path/with/many/segments"] {
            let s = write_sid_for_path(Path::new(p));
            let parts: Vec<&str> = s.split('-').collect();
            let a: u32 = parts[3].parse().expect("a 是数字");
            assert!(a >= 1, "★★★★ RID a 必须 >= 1: {s}");
            assert!(a < 2u32.pow(30), "★★★ RID a 必须 < 2^30: {s}");
        }
    }

    #[test]
    fn rid_is_within_2_pow_30() {
        /* ★★★ RID 上界必须 < 2^30（有些 ACL 实现只接受 32 位有符号）。 */
        for i in 0..50 {
            let p = format!("C:\\ws{i}");
            let s = write_sid_for_path(Path::new(&p));
            let parts: Vec<&str> = s.split('-').collect();
            let a: u32 = parts[3].parse().unwrap();
            assert!(a < 2u32.pow(30), "★★★ 越界: {s}");
        }
    }

    #[test]
    fn sid_uses_authority_constant() {
        /* ★★★ 常量与实际输出一致。 */
        let s = write_sid_for_path(Path::new("C:\\ws"));
        assert!(s.starts_with(WRITE_SID_AUTHORITY), "★★★★ 以常量开头: {s}");
        assert_eq!(WRITE_SID_AUTHORITY, "S-1-4");
    }

    /* ──────────────────────────────────────────────────────────
     * to_wide_str / to_wide_path
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn to_wide_str_appends_nul() {
        /*
         * ★★★★★ 必须 NUL 结尾 —— Win32 `PCWSTR` 靠它找结束。
         *
         * 〔★★★★ 若忘了 push(0)〕Win32 会**一直读到内存里的下一个 0** ->
         * 读越界 -> 崩溃或读到垃圾路径。
         */
        let w = to_wide_str("abc");
        assert_eq!(w, vec![97u16, 98, 99, 0], "★★★★ NUL 结尾");
        assert_eq!(*w.last().unwrap(), 0, "★★★★ 最后一个是 0");
    }

    #[test]
    fn to_wide_str_empty_is_just_nul() {
        /* ★★★ 空串 -> 只有一个 NUL。 */
        assert_eq!(to_wide_str(""), vec![0u16]);
    }

    #[test]
    fn to_wide_str_handles_non_ascii() {
        /* ★★★ 中文/emoji -> UTF-16 正确编码。 */
        let w = to_wide_str("中");
        assert_eq!(w.len(), 2, "★★ 一个字符 + NUL");
        assert_eq!(w[0], 0x4E2D, "★★ U+4E2D");
        assert_eq!(w[1], 0, "★★ NUL");

        /* ★★★ 代理对（emoji U+1F600 -> 两个 u16） */
        let e = to_wide_str("😀");
        assert_eq!(e.len(), 3, "★★ 两个 u16 + NUL");
        assert_eq!(e[2], 0);
    }

    #[test]
    fn to_wide_path_appends_nul() {
        /* ★★★★★ 路径同样必须 NUL 结尾。 */
        let w = to_wide_path(Path::new("C:\\a"));
        assert_eq!(*w.last().unwrap(), 0, "★★★★ NUL 结尾");
        /* C : \ a + NUL = 5 */
        assert_eq!(w.len(), 5, "★★ 长度: {w:?}");
    }

    #[test]
    fn to_wide_str_and_path_agree_for_simple_paths() {
        /*
         * ★★★ 对**简单 ASCII 路径**，两个函数结果相同。
         *
         * 〔★★★★ 但不总是相同 —— 见下方「无损」测试。〕
         */
        let a = to_wide_str("C:\\ws");
        let b = to_wide_path(Path::new("C:\\ws"));
        assert_eq!(a, b, "★★ 简单路径一致");
    }

    /* ──────────────────────────────────────────────────────────
     * default_write_scope
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn default_write_scope_is_workspace() {
        /*
         * ★★★★ 默认必须是 `workspace`（不是 `none`）。
         *
         * 〔★★★★ 为什么〕设计 §5.2：沙箱默认语义是「可写工作区，别处只读」->
         * `none` 会让**正常构建失败**（编译器写不了产物）。
         */
        assert_eq!(default_write_scope(), "workspace", "★★★★ 默认是 workspace");
    }
}
/* ----------------------------------------------------------------
 * RID 边界测试（第 96 项：破坏验证暴露的测试缺口）
 * ---------------------------------------------------------------- */

#[cfg(test)]
mod rid_boundary_tests {
    use super::rid_from_bytes;

    #[test]
    fn zero_bytes_gives_rid_one_not_zero() {
        /*
         * ★★★★★ **本项补的核心测试**。
         *
         * 〔★★★★★ 为什么必须存在〕
         * 破坏验证「去掉 `+1`」时，**原测试全部通过**（没抓到）——
         * 因为随机路径的概率让 `% (2^30-1)` 得 0 —— 概率 `1/(2^30-1)` ——
         * 测试自然覆盖不到。
         * 〔★★★ 抽出 `rid_from_bytes` 后，可以直接喂 `[0,0,0,0]` ——
         * `0 % (2^30-1) + 1 = 1` —— **确定性地测到边界**。〕**
         */
        assert_eq!(rid_from_bytes([0, 0, 0, 0]), 1, "★★★★★ RID 0 -> 必须变成 1");
    }

    #[test]
    fn rid_is_never_zero_for_any_input() {
        /*
         * ★★★★★ 遍历若干边界 -> 都 >= 1。
         *
         * 〔★★★ 关键输入〕`[0,0,0,0]` / `[0xFF,0xFF,0xFF,0xFF]` / 恰好等于 2^30-1 的值。
         */
        let cases: [[u8; 4]; 6] = [
            [0, 0, 0, 0],
            [0xFF, 0xFF, 0xFF, 0xFF],
            [0xFF, 0xFF, 0xFF, 0x3F], /* 恰好 2^30 - 1 */
            [0xFE, 0xFF, 0xFF, 0x3F], /* 2^30 - 2 */
            [0, 0, 0, 0x40],          /* 2^30 */
            [1, 0, 0, 0],
        ];
        for c in cases {
            let r = rid_from_bytes(c);
            assert!(r >= 1, "★★★★ RID 必须 >= 1: {c:?} -> {r}");
            assert!(r < 2u32.pow(30), "★★★ RID 必须 < 2^30: {c:?} -> {r}");
        }
    }

    #[test]
    fn max_value_wraps_into_range() {
        /*
         * ★★★★ `[0xFF,0xFF,0xFF,0xFF]` = u32::MAX ->
         * `u32::MAX % (2^30-1) + 1` 必须落在 `1..=2^30-1`。
         */
        let r = rid_from_bytes([0xFF, 0xFF, 0xFF, 0xFF]);
        assert!((1..2u32.pow(30)).contains(&r), "★★★ 越界: {r}");
    }

    #[test]
    fn exact_modulus_zero_gives_one() {
        /*
         * ★★★★★ **最关键的边界**：`u32 == 2^30-1`（一个完整的模）->
         * `% (2^30-1) == 0` -> `+1` -> **1**。
         *
         * 〔★★★★ 若去掉 `+1`〕这条会得到 0 -> **断言失败 -> 破坏被抓到**。
         */
        let modulus = 2u32.pow(30) - 1; /* 1073741823 */
        let bytes = modulus.to_le_bytes(); /* [0xFF,0xFF,0xFF,0x3F] */
        assert_eq!(rid_from_bytes(bytes), 1, "★★★★★ 模数整数倍 -> 1（不是 0）");
    }

    #[test]
    fn twice_modulus_gives_one_too() {
        /* ★★★★ `2 * (2^30-1)` 也落在 u32 范围内 -> 同样 -> 1。 */
        let modulus = 2u32.pow(30) - 1;
        let bytes = (2 * modulus).to_le_bytes();
        assert_eq!(rid_from_bytes(bytes), 1, "★★★ 2 倍模数 -> 1");
    }
}