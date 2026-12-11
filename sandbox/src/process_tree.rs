//! ★★★★★ 进程树的纯逻辑部分（第 95 项）。
//!
//! 〔★★★★ 为什么单独一个模块〕
//! `sandbox/src/main.rs` 的 `descendants_of(root)` 做两件事：
//! 1. `snapshot_processes()` —— **真实枚举系统进程**（不可测，依赖环境）
//! 2. **从快照构建父子图 + 遍历**（纯逻辑，**完全可测**）
//! **-> 把第 2 部分抽出来 -> 杀进程树的正确性可被测试钉住。**
//!
//! 〔★★★ 这是本项目**第 13 次**用「把不可观测的逻辑抽成可测纯函数」。〕

use std::collections::{HashMap, HashSet};

/// ★★★★★ 从 `(pid, ppid)` 快照算出 `root` 的**全部后代**（不含 root 本身）。
///
/// # 返回顺序
/// **深 -> 浅**（后代的子孙在前，直接子进程在后）。
/// 〔★★★★ 为什么〕杀进程树必须**先杀子孙** ——
/// 若先杀父进程，子进程会被过继给别的父 -> **变成孤儿，杀不掉**。
///
/// 〔★★★★★ 实现要点（每条都有测试）〕
/// 1. **不含 root**：调用方通常要单独处理 root（或已经杀了）
/// 2. **环安全**：用 `HashSet` 记录已访问 -> PID 复用导致的环不会死循环
/// 3. **多子进程**：`by_parent` 是 `Vec` -> 同一父进程的多个子都收
/// 4. **不存在的 root**：返回空（不是报错 —— root 可能已退出）
/// 5. **自我引用**（ppid == pid）：不会把自己当后代（`visited` 挡住）
pub fn descendants_from_snapshot(snapshot: &[(u32, u32)], root: u32) -> Vec<u32> {
    /* ① 建父子索引 */
    let mut by_parent: HashMap<u32, Vec<u32>> = HashMap::new();
    for (pid, ppid) in snapshot {
        by_parent.entry(*ppid).or_default().push(*pid);
    }

    /* ② DFS 收集（浅 -> 深） */
    let mut ordered: Vec<u32> = Vec::new();
    let mut stack: Vec<u32> = vec![root];
    let mut visited: HashSet<u32> = HashSet::new();

    while let Some(cur) = stack.pop() {
        /*
         * 〔★★★★ 环安全：`insert` 返回 false 表示已访问〕
         * PID 复用可能造出 `A -> B -> A` 的环 ->
         * 若不记录已访问 -> **死循环**（进程树枚举会挂住）。
         */
        if !visited.insert(cur) {
            continue;
        }

        /* ★ 不含 root 本身 */
        if cur != root {
            ordered.push(cur);
        }

        if let Some(children) = by_parent.get(&cur) {
            for c in children {
                stack.push(*c);
            }
        }
    }

    /*
     * ③ 反转：DFS 收集是「浅 -> 深」-> 反转后是「深 -> 浅」
     * 这正是杀进程树需要的顺序。
     */
    ordered.reverse();
    ordered
}

/// ★★★★★ 脚本类型（由扩展名决定）。
///
/// 〔★★★★ 为什么移入库〕原来在 `main.rs`（bin）-> 纯字符串判断却**测不了**。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptKind {
    /// 可执行映像（PE）：直接 spawn。
    Native,
    /// 批处理：需要 `cmd.exe`。
    Batch,
    /// PowerShell：需要 `powershell.exe`。
    PowerShell,
}

/// ★★★★ 按扩展名判断脚本类型。
///
/// 〔★★★★ 为什么必须小写比较〕Windows 路径不区分大小写 ->
/// 实际文件可能是 `NPM.CMD` / `Setup.PS1` ->
/// 若只比较小写后缀 -> **大写扩展名会被判成 Native** -> 走 PE 加载器 -> **失败**。
/// 〔★★ 实测证据（main.rs 注释）〕`npm --version` 失败、`npm.cmd --version` 成功。
pub fn classify_script(program: &str) -> ScriptKind {
    let lower = program.to_ascii_lowercase();
    if lower.ends_with(".cmd") || lower.ends_with(".bat") {
        ScriptKind::Batch
    } else if lower.ends_with(".ps1") {
        ScriptKind::PowerShell
    } else {
        ScriptKind::Native
    }
}

/* ----------------------------------------------------------------
 * 测试（第 95 项）
 * ---------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    /* ──────────────────────────────────────────────────────────
     * descendants_from_snapshot
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn simple_chain_is_deep_to_shallow() {
        /*
         * ★★★★★ 核心语义：**深 -> 浅**。
         *
         * 〔★★★★ 为什么必须深->浅〕杀进程树时先杀子孙 ——
         * 若先杀父进程，子进程会被过继给别的父 -> **变成孤儿，杀不掉**。
         *
         * 〔★★ 数据〕1 <- 2 <- 3（1 是 root）
         */
        let snap = vec![(2u32, 1u32), (3u32, 2u32)];
        assert_eq!(descendants_from_snapshot(&snap, 1), vec![3, 2], "★★★★ 深->浅");
    }

    #[test]
    fn root_is_not_included() {
        /* ★★★★★ 返回值**不含 root** —— 调用方单独处理 root。 */
        let snap = vec![(2u32, 1u32)];
        let d = descendants_from_snapshot(&snap, 1);
        assert!(!d.contains(&1), "★★★★ 不含 root");
        assert_eq!(d, vec![2]);
    }

    #[test]
    fn no_children_returns_empty() {
        /* ★★★ root 无子进程 -> 空（不是报错）。 */
        let snap = vec![(7u32, 1u32)]; /* 7 的父是 1，但 7 没子 */
        assert_eq!(descendants_from_snapshot(&snap, 7), Vec::<u32>::new());
    }

    #[test]
    fn root_not_in_snapshot_returns_empty() {
        /*
         * ★★★★ root 不在快照里 -> 空。
         *
         * 〔★★★★ 为什么不是报错〕root 可能**已经退出** ->
         * 快照里没有它 -> 返回空是正确语义（没有可杀的）。
         */
        let snap = vec![(2u32, 1u32), (3u32, 2u32)];
        assert_eq!(descendants_from_snapshot(&snap, 99), Vec::<u32>::new());
    }

    #[test]
    fn multiple_children_all_collected() {
        /* ★★★★ 同一父的多个子都要收。 */
        let snap = vec![(2u32, 1u32), (3u32, 1u32), (4u32, 1u32)];
        let mut d = descendants_from_snapshot(&snap, 1);
        d.sort();
        assert_eq!(d, vec![2, 3, 4], "★★★★ 三个子都在");
    }

    #[test]
    fn deep_tree_collects_all_levels() {
        /* ★★★★ 多层：1 <- 2 <- {3,4} <- 5 */
        let snap = vec![
            (2u32, 1u32),
            (3u32, 2u32),
            (4u32, 2u32),
            (5u32, 3u32),
        ];
        let mut d = descendants_from_snapshot(&snap, 1);
        d.sort();
        assert_eq!(d, vec![2, 3, 4, 5], "★★★ 所有层级");

        /* ★★★★★ 且 5 必须在 3 之前（深->浅） */
        let d2 = descendants_from_snapshot(&snap, 1);
        let pos5 = d2.iter().position(|x| *x == 5).expect("5 在");
        let pos2 = d2.iter().position(|x| *x == 2).expect("2 在");
        assert!(pos5 < pos2, "★★★★ 最深的后代在前: {d2:?}");
    }

    #[test]
    fn cycle_does_not_hang() {
        /*
         * ★★★★★ **环安全** —— PID 复用可能造出环。
         *
         * 〔★★★★ 若不记录已访问 -> 死循环〕进程树枚举会**挂住整个沙箱**。
         * 〔★★ 但注意〕环在真实进程树里不可能出现（PID 唯一）；
         *   这里是**防御性测试** —— 保护「快照有脏数据」的情况。
         */
        let snap = vec![
            (2u32, 1u32),
            (3u32, 2u32),
            (2u32, 3u32), /* 3 的子是 2 -> 环 */
        ];
        let d = descendants_from_snapshot(&snap, 1);
        /* ★ 只要能返回（不死循环）就算通过；且不含重复 */
        assert!(d.len() <= 2, "★★★ 不应重复: {d:?}");
        let uniq: std::collections::HashSet<u32> = d.iter().copied().collect();
        assert_eq!(uniq.len(), d.len(), "★★★★ 无重复");
    }

    #[test]
    fn self_parent_does_not_include_self() {
        /*
         * ★★★ `ppid == pid`（自引用）-> 不把自己当后代。
         *
         * 〔★★ 何时出现〕快照读取竞态 -> 进程退出/复用 -> 可能读到脏数据。
         */
        let snap = vec![(5u32, 5u32)];
        assert_eq!(descendants_from_snapshot(&snap, 5), Vec::<u32>::new());
    }

    #[test]
    fn empty_snapshot_returns_empty() {
        /* ★★ 空快照 -> 空。 */
        assert_eq!(descendants_from_snapshot(&[], 1), Vec::<u32>::new());
    }

    #[test]
    fn unrelated_processes_are_not_included() {
        /* ★★★★ 无关的进程树不能混进来。 */
        let snap = vec![
            (2u32, 1u32), /* root=1 的子 */
            (10u32, 9u32), /* 另一棵树 */
            (11u32, 10u32),
        ];
        assert_eq!(descendants_from_snapshot(&snap, 1), vec![2], "★★★★ 不含另一棵树");
    }

    #[test]
    fn duplicate_pid_entries_are_deduped() {
        /*
         * ★★★★ 快照里同一个 pid 出现两次（枚举竞态）-> 结果不应重复。
         *
         * 〔★★ 为什么可能重复〕`snapshot_processes()` 分多次调用 -> 进程在两次之间
         * 换父 -> 同一 pid 可能被收两次。
         */
        let snap = vec![(2u32, 1u32), (2u32, 1u32)];
        assert_eq!(descendants_from_snapshot(&snap, 1), vec![2], "★★★★ 去重");
    }

    /* ──────────────────────────────────────────────────────────
     * classify_script
     * ────────────────────────────────────────────────────────── */

    #[test]
    fn batch_extensions() {
        /* ★★★ `.cmd` / `.bat` -> Batch。 */
        assert_eq!(classify_script("npm.cmd"), ScriptKind::Batch);
        assert_eq!(classify_script("setup.bat"), ScriptKind::Batch);
    }

    #[test]
    fn powershell_extension() {
        /* ★★★ `.ps1` -> PowerShell。 */
        assert_eq!(classify_script("script.ps1"), ScriptKind::PowerShell);
    }

    #[test]
    fn native_for_other_extensions() {
        /* ★★★ 其它 -> Native。 */
        assert_eq!(classify_script("node.exe"), ScriptKind::Native);
        assert_eq!(classify_script("npm"), ScriptKind::Native, "★★ 无扩展名 -> Native");
        assert_eq!(classify_script("a.sh"), ScriptKind::Native);
    }

    #[test]
    fn uppercase_extensions_are_batch() {
        /*
         * ★★★★★ **大小写不敏感** —— Windows 路径不区分大小写。
         *
         * 〔★★★★ 若只比较小写 -> `NPM.CMD` 被判成 Native -> 走 PE 加载器 -> **失败**。
         * 实测证据（main.rs 注释）：`npm --version` 失败、`npm.cmd --version` 成功。〕
         */
        assert_eq!(classify_script("NPM.CMD"), ScriptKind::Batch, "★★★★ 大写也算");
        assert_eq!(classify_script("Setup.BAT"), ScriptKind::Batch);
        assert_eq!(classify_script("Script.PS1"), ScriptKind::PowerShell);
        assert_eq!(classify_script("Npm.CmD"), ScriptKind::Batch, "★★ 混合大小写");
    }

    #[test]
    fn full_paths_are_classified_by_extension() {
        /* ★★★ 带完整路径也按扩展名判断。 */
        assert_eq!(
            classify_script("C:\\Program Files\\nodejs\\npm.cmd"),
            ScriptKind::Batch
        );
        assert_eq!(classify_script("C:\\Windows\\System32\\cmd.exe"), ScriptKind::Native);
    }

    #[test]
    fn empty_string_is_native() {
        /* ★★ 空串 -> Native（不是 panic）。 */
        assert_eq!(classify_script(""), ScriptKind::Native);
    }

    #[test]
    fn extension_must_be_at_end() {
        /*
         * ★★★★ 扩展名必须在**末尾** —— 中间出现不算。
         *
         * 〔★★ 为什么〕`a.cmd.exe` 是**可执行文件**（扩展名 .exe），不是批处理 ->
         * 若用 `contains(".cmd")` -> **误判成 Batch** -> 走 cmd.exe -> **失败**。
         */
        assert_eq!(classify_script("a.cmd.exe"), ScriptKind::Native, "★★★★ 末尾是 .exe");
        assert_eq!(classify_script("a.ps1.exe"), ScriptKind::Native);
    }
}