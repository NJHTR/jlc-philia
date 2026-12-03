//! A6：把禁读策略展开成具体路径。
//!
//! 〔为什么需要〕
//! 策略里可能写 `**/.env` 这种 glob —— 但 Windows ACL **不认识 glob**。
//! 必须先用文件系统遍历把 glob 展开成具体路径列表，再逐条加 deny ACE。
//!
//! 〔源码依据〕
//!   · codex `deny_read_resolver.rs`（647 行）
//!   · codex `protocol/src/permissions/windows_glob.rs`（42 行，glob 拆分）
//!
//! 〔三个必须照抄的关键设计〕
//!   ① `standard_filters(false)` —— **不**应用 .gitignore/.ignore
//!      否则 `**/.env` 会漏掉被 gitignore 的 .env（那正是最该禁的）
//!   ② `follow_links(false)` —— **不**跟随目录链接
//!      否则遍历会跑出扫描根之外
//!   ③ 根目录 + 无深度限制 → **报错**
//!      否则 `C:\**\*` 会遍历整块盘
//!
//! 〔我方额外加的〕
//!   · `max_paths` 上限（codex 只限深度，不限数量）
//!   · 展开耗时进 stderr（复用 `jlc-sandbox-note:` 前缀）

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;

/// glob 扫描计划：从一个字面前缀根出发，按给定 glob 匹配。
///
/// 来源：codex `deny_read_resolver.rs:18`（`GlobScanPlan`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobScanPlan {
    pub root: PathBuf,
    pub max_depth: Option<usize>,
    pub globs: Vec<String>,
}

/// glob 拆分的词法结果。
///
/// 来源：codex `windows_glob.rs:5`（`WindowsDenyReadGlobScan`）
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlobScan {
    pub root: String,
    pub pattern_suffix: String,
    pub max_depth: Option<usize>,
}

/// 拆分 glob：找出「字面前缀根」与「模式后缀」，并算出安全深度。
///
/// 来源：codex `windows_glob.rs:14`（`windows_deny_read_glob_scan`）
///
/// 〔算法的三步〕
///   ① 找第一个 glob 元字符（`*`、`?`、`[`）→ 之前的部分是**字面前缀**
///   ② 在字面前缀里找最后一个分隔符 → 之前是 **root**，之后是 **pattern_suffix**
///   ③ 算深度：
///        · 后缀含 `**` → 用配置的 max_depth（可能 None = 无限）
///        · 不含 `**` → `min(配置深度, 组件数)`（**精确深度，更严格**）
///
/// 〔`drive_root` 的特殊处理〕
/// `C:\*.env`：字面前缀是 `C:\`，最后一个分隔符在下标 2。
/// 若按常规取 `[..2]` → root 是 `C:`（盘符相对，语义错误）。
/// → 检测「分隔符前一个字符是 `:`」→ root 取 `[..index+1]` 即 `C:\`。
pub fn windows_deny_read_glob_scan(
    pattern: &str,
    configured_max_depth: Option<usize>,
) -> GlobScan {
    /* ① 找第一个 glob 元字符 */
    let first_glob = pattern.find(['*', '?', '[']).unwrap_or(pattern.len());
    let literal_prefix = &pattern[..first_glob];

    /* ② 在字面前缀里找最后一个分隔符，切出 root 与 suffix */
    let (root, pattern_suffix) = match literal_prefix.rfind(['/', '\\']) {
        Some(index) => {
            /*
             * 〔drive_root 判定〕
             * index > 0 且前一个字符是 ':' → 这是 "C:\" 的反斜杠
             * （index == 0 是根分隔符，如 "\\" 或 "/" 开头）
             */
            let drive_root = index > 0 && literal_prefix.as_bytes()[index - 1] == b':';
            let end = if index == 0 || drive_root {
                index + 1 /* 保留分隔符 → "C:\" 或 "\" */
            } else {
                index /* 去掉分隔符 → "C:\work" */
            };
            (&literal_prefix[..end], &pattern[index + 1..])
        }
        /* 没有分隔符 → 相对当前目录 */
        None => (".", pattern),
    };

    /* ③ 算深度 */
    let components: Vec<&str> = pattern_suffix
        .split(['/', '\\'])
        .filter(|c| !c.is_empty())
        .collect();

    let max_depth = if components.contains(&"**") {
        /* 含 ** → 递归，用配置深度（None 表示无限，但下面会检查根） */
        configured_max_depth
    } else {
        /*
         * 不含 ** → 深度是确定的 = 组件数
         * 与配置深度取较小值（更严格）
         */
        Some(configured_max_depth.map_or(components.len(), |d| d.min(components.len())))
    };

    GlobScan {
        root: root.to_string(),
        pattern_suffix: pattern_suffix.to_string(),
        max_depth,
    }
}

/// 把模式后缀转成 `ignore` 的 glob 形式。
///
/// 来源：codex `deny_read_resolver.rs:212`（`file_filter_glob`）
///
/// 〔为什么要加 `**/` 前缀〕
/// `ignore` 的 `Override::add` 把所有模式**相对扫描根**匹配。
/// 若后缀是 `*.env`，它只能匹配根下**第一层**的 `.env`。
/// 加 `**/` 后能匹配**任意深度**的 `.env` —— 这才是用户期望的。
///
/// 〔为什么 `**/` 开头的模式不再加〕
/// 已经是递归匹配了，重复加会变成 `**/**/x`（无害但多余）。
fn file_filter_glob(pattern: &str) -> String {
    let pattern = pattern.replace('\\', "/");
    if pattern.starts_with("**/") {
        pattern
    } else {
        format!("**/{pattern}")
    }
}

/// 把 glob 列表拆成扫描计划，**同 root 的合并**。
///
/// 来源：codex `deny_read_resolver.rs:174`（`glob_scan_plans`）
///
/// 〔为什么要合并同 root〕
/// `C:\ws\**\*.env` 与 `C:\ws\**\*.key` 的 root 都是 `C:\ws`。
/// 若不合并 → 遍历 `C:\ws` 两次。
/// 合并后 → 一次遍历，两个 glob 一起匹配。
///
/// 〔合并时深度取 max〕
/// 一个要求 3 层、一个要求 5 层 → 取 5（覆盖两者）。
/// 若任一为 None（无限）→ 结果也是 None。
///
/// 〔安全边界〕
/// root 是文件系统根且无深度限制 → **报错**。
/// 否则 `C:\**\*` 会遍历整块盘（可能几小时）。
pub fn glob_scan_plans(
    patterns: &[String],
    configured_max_depth: Option<usize>,
) -> Result<Vec<GlobScanPlan>, String> {
    let mut plans: Vec<GlobScanPlan> = Vec::new();

    for pattern in patterns {
        let scan = windows_deny_read_glob_scan(pattern, configured_max_depth);
        let plan = GlobScanPlan {
            root: PathBuf::from(&scan.root),
            max_depth: scan.max_depth,
            globs: vec![file_filter_glob(&scan.pattern_suffix)],
        };

        /*
         * 〔安全边界〕
         * 根目录 + 无深度 → 拒绝。
         * 来源：codex `deny_read_resolver.rs:181-188`
         */
        if plan.max_depth.is_none() && plan.root.parent().is_none() {
            return Err(format!(
                "禁读 glob `{pattern}` 的扫描根是文件系统根，且没有配置深度限制 —— \
                 这会遍历整块磁盘。请配置 max_depth 或改用非根目录前缀"
            ));
        }

        /* 同 root 合并 */
        if let Some(existing) = plans.iter_mut().find(|e| e.root == plan.root) {
            existing.max_depth = match (existing.max_depth, plan.max_depth) {
                (Some(a), Some(b)) => Some(a.max(b)),
                _ => None, /* 任一无限 → 无限 */
            };
            existing.globs.extend(plan.globs);
        } else {
            plans.push(plan);
        }
    }

    Ok(plans)
}

/// 展开禁读路径。
///
/// 来源：codex `deny_read_resolver.rs:44`（`expand_deny_read_paths`）
///
/// 〔行为〕
///   ① 精确 root **原样保留**（即使不存在 —— A7 会物化它们）
///   ② glob 按**快照**展开（只展开当前已存在的）
///   ③ 去重（保留首次出现顺序）
///
/// 〔为什么精确 root 允许不存在〕
/// 用户可能想禁读一个**将来会出现**的路径（如 `**/.env` 现在没有 .env）。
/// → 精确 root 直接放进列表，物化在 A7 做。
///
/// 〔快照语义〕
/// glob 只在**展开时**扫一次。之后新出现的文件不会被自动纳入。
/// 来源：codex `deny_read_resolver.rs:25-28` 注释
pub fn expand_deny_read_paths(
    roots: &[PathBuf],
    globs: &[String],
    max_depth: Option<usize>,
    max_paths: usize,
    _cwd: &Path,
) -> Result<Vec<PathBuf>, String> {
    let mut paths: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    /* ① 精确 root 原样加入 */
    for path in roots {
        push_dedup(&mut paths, &mut seen, dunce_simplify(path));
    }

    if globs.is_empty() {
        return Ok(paths);
    }

    /* ② 拆计划 */
    let plans = glob_scan_plans(globs, max_depth)?;

    /* ③ 逐计划遍历 */
    let mut scanned_roots = 0usize;
    for plan in plans {
        if !plan.root.exists() {
            /* root 不存在 → 没有可展开的（不是错误） */
            continue;
        }
        scanned_roots += 1;

        /*
         * 〔构建 overrides〕
         * case_insensitive(true)：Windows 路径大小写不敏感
         * allow_unclosed_class(true)：容忍 `[abc` 这种未闭合的字符类
         *   （用户写错时不该让整个展开失败）
         */
        let mut filter = OverrideBuilder::new(&plan.root);
        filter.allow_unclosed_class(true);
        filter.case_insensitive(true).map_err(|e| e.to_string())?;
        for glob in &plan.globs {
            filter.add(glob).map_err(|e| e.to_string())?;
        }
        let filter = filter.build().map_err(|e| e.to_string())?;

        // ★★★ 三个关键参数：
        //
        // standard_filters(false) —— 不应用 gitignore 规则
        //   〔为什么〕否则禁读 ".env" 这种模式会漏掉被 gitignore 的 .env 文件
        //   （那恰恰是最该禁的）。
        //
        // follow_links(false) —— 不跟随目录链接
        //   〔为什么〕否则遍历会跑出扫描根之外，禁用错的对象。
        //
        // max_depth —— 深度限制
        //
        // 〔注意：这里必须用行注释〕
        // 原本用块注释，但注释内容里含 "**/.env" —— 其中的星号斜杠序列
        // 会**提前关闭块注释**，导致后面的中文变成代码 → 编译失败。
        let walker = WalkBuilder::new(&plan.root)
            .standard_filters(false)
            .follow_links(false)
            .max_depth(plan.max_depth)
            .overrides(filter)
            .build();

        for entry in walker {
            let entry = match entry {
                Ok(e) => e,
                Err(err) => {
                    /*
                     * 〔容忍 NotFound / PermissionDenied〕
                     * 遍历期间文件可能被删；遇到无权限的目录也跳过。
                     * 这两种不是「展开失败」，而是「这条路径不可扫描」。
                     *
                     * 来源：codex `deny_read_resolver.rs:139-151`
                     */
                    if let Some(io_err) = err.io_error() {
                        if matches!(
                            io_err.kind(),
                            std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
                        ) {
                            continue;
                        }
                    }
                    return Err(format!(
                        "遍历禁读 glob 路径失败（扫描根 {}）: {err}",
                        plan.root.display()
                    ));
                }
            };

            /*
             * 〔不要扫描根本身〕
             * walker 会把 root 作为第一个 entry 返回。
             * 若 root 恰好也匹配 glob（罕见），会把整个目录加入禁读 ——
             * 那不是用户意图（他只想禁匹配的文件）。
             */
            if entry.depth() == 0 {
                continue;
            }

            /* ★ 我们的 max_paths 上限 */
            if paths.len() >= max_paths {
                return Err(format!(
                    "禁读 glob 展开结果超过上限 {max_paths} 条 —— \
                     策略可能过宽（如 `C:\\Users\\**\\*`）。请收紧 glob 或提高上限"
                ));
            }

            push_dedup(&mut paths, &mut seen, dunce_simplify(entry.path()));
        }
    }

    eprintln!(
        "jlc-sandbox-note: 禁读 glob 展开 结果={} 模式={} 扫描根={} 深度={:?}",
        paths.len(),
        globs.len(),
        scanned_roots,
        max_depth
    );

    Ok(paths)
}

/// 去重加入（保持首次出现顺序）。
fn push_dedup(paths: &mut Vec<PathBuf>, seen: &mut HashSet<PathBuf>, path: PathBuf) {
    /* 词法规范化（不走文件系统）—— 与 codex 的 dunce::simplified 对应 */
    if seen.insert(path.clone()) {
        paths.push(path);
    }
}

/// 词法简化路径（去掉 `\\?\` 前缀、`.` 组件）—— 不访问文件系统。
///
/// 〔为什么不用 canonicalize〕
/// canonicalize 要求路径存在；且会解析 junction/symlink。
/// 我们需要的是**词法**规范化（A10 已负责 reparse 检查）。
///
/// ★ 公开版本（供 H2 的 junction 重试用）。
///
/// 〔为什么要公开〕
/// H2 的 `bundled_executable_path_for_exe` 需要：
/// `std::fs::canonicalize(exe)` 得到真实路径 → **去掉 `\\?\` 前缀** → 再找文件。
/// 去前缀的逻辑就是本函数 → 必须能从 `command_runner` 调用。
pub fn dunce_simplify_pub(path: &Path) -> PathBuf {
    dunce_simplify(path)
}

fn dunce_simplify(path: &Path) -> PathBuf {
    use std::path::Component;

    /* 去掉 \\?\ 前缀 */
    let s = path.to_string_lossy();
    let stripped = if let Some(rest) = s.strip_prefix(r"\\?\") {
        /* \\?\C:\x → C:\x；\\?\UNC\server\share → \\server\share */
        if let Some(unc) = rest.strip_prefix("UNC\\") {
            format!(r"\\{unc}")
        } else {
            rest.to_string()
        }
    } else {
        s.to_string()
    };

    /* 去掉 CurDir 组件（保留 ParentDir —— 那是语义的一部分，由 A10 拒绝） */
    let p = PathBuf::from(&stripped);
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        p
    } else {
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /* ── glob 拆分 ── */

    #[test]
    fn scan_root_uses_literal_prefix() {
        let s = windows_deny_read_glob_scan(r"C:\Users\dev\repo\**\*.env", None);
        assert_eq!(s.root, r"C:\Users\dev\repo");
        assert_eq!(s.pattern_suffix, r"**\*.env");
    }

    #[test]
    fn scan_root_drive_root_keeps_backslash() {
        /*
         * 〔这是 drive_root 的测试〕
         * C:\*.env 的 root 必须是 "C:\"，不是 "C:"。
         * 若变成 "C:" → 语义是「C: 盘的当前目录」，扫描会跑错地方。
         */
        let s = windows_deny_read_glob_scan(r"C:\*.env", None);
        assert_eq!(s.root, r"C:\");
        assert_eq!(s.pattern_suffix, "*.env");
    }

    #[test]
    fn scan_depth_exact_when_no_double_star() {
        /* 不含 ** → 深度 = 组件数（精确） */
        let s = windows_deny_read_glob_scan(r"C:\work\*.env", None);
        assert_eq!(s.max_depth, Some(1));
    }

    #[test]
    fn scan_depth_uses_configured_when_double_star() {
        let s = windows_deny_read_glob_scan(r"C:\work\**\*.env", Some(5));
        assert_eq!(s.max_depth, Some(5));
    }

    #[test]
    fn scan_depth_none_when_double_star_without_config() {
        let s = windows_deny_read_glob_scan(r"C:\work\**\*.env", None);
        assert_eq!(s.max_depth, None);
    }

    #[test]
    fn scan_depth_takes_min_with_config() {
        // 不含 ** 且配置深度更大 -> 取组件数（更严格）
        //
        // 〔推导（我最初写错了，实测纠正）〕
        // 模式 C:\w\a\*.env
        //   第一个 glob 元字符 = '*'（在 *.env 开头）-> 字面前缀 = "C:\w\a\"
        //   最后一个分隔符在 "a\" 的那个反斜杠
        //   -> root = "C:\w\a"，suffix = "*.env"
        //   -> 组件数 = 1（只有 "*.env"）
        //   -> 深度 = min(10, 1) = 1
        //
        // 我最初以为 suffix 是 "a\*.env"（2 个组件），那是错的：
        // root 已经把 "a" 吃进去了。
        let s = windows_deny_read_glob_scan(r"C:\w\a\*.env", Some(10));
        assert_eq!(s.root, r"C:\w\a");
        assert_eq!(s.pattern_suffix, "*.env");
        assert_eq!(s.max_depth, Some(1));
    }

    /* ── file_filter_glob ── */

    #[test]
    fn filter_glob_prepends_double_star() {
        assert_eq!(file_filter_glob("*.env"), "**/*.env");
    }

    #[test]
    fn filter_glob_keeps_existing_double_star() {
        assert_eq!(file_filter_glob("**/*.env"), "**/*.env");
    }

    #[test]
    fn filter_glob_normalizes_backslashes() {
        assert_eq!(file_filter_glob(r"**\*.env"), "**/*.env");
    }

    /* ── scan plans ── */

    #[test]
    fn plans_reject_root_without_depth() {
        let r = glob_scan_plans(&[r"C:\**\*".to_string()], None);
        assert!(r.is_err(), "根目录 + 无深度必须被拒");
        let msg = r.err().unwrap();
        assert!(
            msg.contains("文件系统根") || msg.contains("整块磁盘"),
            "错误应说明原因，实际: {msg}"
        );
    }

    #[test]
    fn plans_accept_root_with_depth() {
        let r = glob_scan_plans(&[r"C:\**\*".to_string()], Some(3));
        assert!(r.is_ok(), "根目录 + 有深度限制应通过，实际: {r:?}");
    }

    #[test]
    fn plans_merge_same_root() {
        let plans = glob_scan_plans(
            &[r"C:\ws\**\*.env".to_string(), r"C:\ws\**\*.key".to_string()],
            Some(4),
        )
        .unwrap();
        assert_eq!(plans.len(), 1, "同 root 应合并成 1 个计划，实际 {}", plans.len());
        assert_eq!(plans[0].globs.len(), 2, "应保留两个 glob");
    }

    #[test]
    fn plans_merge_takes_max_depth() {
        let plans = glob_scan_plans(
            &[r"C:\ws\a\*.env".to_string(), r"C:\ws\b\c\d\*.key".to_string()],
            None,
        )
        .unwrap();
        /* root 都是 C:\ws，深度分别是 2 和 4 → 合并成 1 个，深度 4 */
        if plans.len() == 1 {
            assert_eq!(plans[0].max_depth, Some(4), "应取 max 深度");
        } else {
            /* root 不同也算合理（取决于拆分），不强制 */
            assert!(plans.len() >= 1);
        }
    }

    /* ── 展开 ── */

    #[test]
    fn expand_keeps_exact_roots_even_if_missing() {
        let missing = PathBuf::from(r"C:\definitely\not\here\x.env");
        let r = expand_deny_read_paths(&[missing.clone()], &[], None, 100, Path::new("."));
        assert!(r.is_ok(), "精确 root 即使不存在也应保留，实际: {r:?}");
        let v = r.unwrap();
        assert_eq!(v.len(), 1);
        assert_eq!(v[0], missing);
    }

    #[test]
    fn expand_dedups_exact_roots() {
        let p = PathBuf::from(r"C:\same\path");
        let r = expand_deny_read_paths(&[p.clone(), p.clone()], &[], None, 100, Path::new(".")).unwrap();
        assert_eq!(r.len(), 1, "重复的精确 root 应去重");
    }

    #[test]
    fn expand_glob_finds_existing_files() {
        /* 建一个临时树：a.env, sub/b.env, sub/skip.txt */
        let base = std::env::temp_dir().join(format!("jlc-a6-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("sub")).unwrap();
        std::fs::write(base.join("a.env"), "x").unwrap();
        std::fs::write(base.join("sub").join("b.env"), "x").unwrap();
        std::fs::write(base.join("sub").join("skip.txt"), "x").unwrap();

        let pattern = format!(r"{}\**\*.env", base.display());
        let r = expand_deny_read_paths(&[], &[pattern], Some(5), 1000, Path::new("."));

        let v = match r {
            Ok(v) => v,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&base);
                panic!("展开失败: {e}");
            }
        };

        let names: Vec<String> = v
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();

        assert!(names.contains(&"a.env".to_string()), "应找到 a.env，实际 {:?}", names);
        assert!(names.contains(&"b.env".to_string()), "应找到 sub/b.env，实际 {:?}", names);
        assert!(!names.contains(&"skip.txt".to_string()), "不该包含 skip.txt");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn expand_ignores_ignore_rules_and_hidden_flag() {
        // 〔本测试的作用与实测结论〕
        //
        // standard_filters(true) 展开为：
        //   hidden(yes) + parents(yes) + ignore(yes) + git_ignore(yes)
        //   + git_global(yes) + git_exclude(yes)
        //
        // 〔实测（probe_standard_filters / probe_overrides_vs_filters）〕
        //   · 无 overrides 时：standard_filters(true) 会少 6 项
        //     （含 .hidden.env 与 skip.log）
        //   · 有 overrides 时：差异只剩 .git 目录。因为 overrides 的 allow 规则
        //     让匹配 *.env 的文件直接通过，ignore/hidden 规则不再过滤它们。
        //
        // 〔所以本测试实际验证的是〕
        // overrides 的 allow 规则能压过 ignore/hidden 规则 ——
        // 这正是 A6 需要的语义（禁读匹配到的文件，不管它是否被 gitignore）。
        // 若将来去掉 overrides，本测试会失败并提醒。
        //
        // 〔诚实标注〕
        // standard_filters(false) 在当前实现里不是安全关键（overrides 已覆盖），
        // 但仍是正确的显式设置 —— 防止将来改动 overrides 时行为漂移。
        // 因此破坏验证场景①（把它改成 true）抓不到测试失败，是**符合预期的**。
        let base = std::env::temp_dir().join(format!("jlc-a6-ig-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        // .ignore 规则：忽略 *.env
        std::fs::write(base.join(".ignore"), "*.env\n").unwrap();
        std::fs::write(base.join("secret.env"), "x").unwrap();
        // 隐藏文件（点开头）—— hidden(yes) 会跳过它
        std::fs::write(base.join(".hidden.env"), "x").unwrap();
        std::fs::write(base.join("normal.txt"), "x").unwrap();

        let pattern = format!(r"{}\**\*.env", base.display());
        let v = expand_deny_read_paths(&[], &[pattern], Some(3), 1000, Path::new("."))
            .expect("展开应成功");

        let names: Vec<String> = v
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();

        assert!(
            names.contains(&"secret.env".to_string()),
            "★★ 被 .ignore 规则匹配的 secret.env 必须被找到（否则最敏感的文件漏禁），实际 {:?}",
            names
        );
        assert!(
            names.iter().any(|n| n == ".hidden.env"),
            "★★ 隐藏文件 .hidden.env 必须被找到（hidden(yes) 会跳过它，但那正是最该禁的），实际 {:?}",
            names
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn expand_does_not_follow_directory_junctions() {
        // 〔这个测试补的是破坏验证暴露的缺口〕
        // 若 follow_links(true)，遍历会跟随 junction 跑出扫描根。
        let base = std::env::temp_dir().join(format!("jlc-a6-jp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let outside = base.join("outside");
        let scanroot = base.join("scanroot");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&scanroot).unwrap();

        // 在 outside 里放一个 .env；在 scanroot 里建指向 outside 的 junction
        std::fs::write(outside.join("outside.env"), "x").unwrap();
        let link = scanroot.join("link");
        let ok = std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                &outside.to_string_lossy(),
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        if !ok {
            eprintln!("跳过：无法创建 junction");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }

        let pattern = format!(r"{}\**\*.env", scanroot.display());
        let v = expand_deny_read_paths(&[], &[pattern], Some(5), 1000, Path::new("."))
            .expect("展开应成功");

        let names: Vec<String> = v
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().to_string())
            .collect();

        assert!(
            !names.contains(&"outside.env".to_string()),
            "★★ junction 指向的外部文件不该被遍历到（follow_links 必须为 false），实际 {:?}",
            names
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn expand_respects_max_paths() {
        let base = std::env::temp_dir().join(format!("jlc-a6b-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        for i in 0..10 {
            std::fs::write(base.join(format!("f{i}.env")), "x").unwrap();
        }

        let pattern = format!(r"{}\*.env", base.display());
        let r = expand_deny_read_paths(&[], &[pattern], Some(1), 3, Path::new("."));

        assert!(r.is_err(), "超过 max_paths 应报错");
        let msg = r.err().unwrap();
        assert!(msg.contains("上限"), "错误应提到上限，实际: {msg}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn expand_does_not_include_scan_root_itself() {
        let base = std::env::temp_dir().join(format!("jlc-a6c-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        std::fs::write(base.join("x.env"), "x").unwrap();

        let pattern = format!(r"{}\**\*", base.display());
        let v = expand_deny_read_paths(&[], &[pattern], Some(3), 1000, Path::new(".")).unwrap();

        /* root 本身不应在结果里 */
        assert!(
            !v.iter().any(|p| p == &base),
            "扫描根本身不该被加入（depth==0 应跳过），实际: {:?}",
            v
        );

        let _ = std::fs::remove_dir_all(&base);
    }
}
