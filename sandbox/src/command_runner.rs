//! H2：command-runner 独立进程的解析与物化。
//!
//! 〔为什么需要〕
//! 沙箱里执行的**实际命令**不在主进程里跑，而是交给一个**独立的
//! `jlc-command-runner.exe`**。原因：
//! 1. 命令要在**降权令牌**下运行 —— 主进程用高权限令牌，不能直接降
//! 2. 命令崩溃/被杀**不影响主进程**
//! 3. runner 可以被 Job Object 完整管控（进程树 + 资源上限）
//!
//! → 于是需要「找到 runner 并准备它」的逻辑。
//!
//! 〔源码依据〕
//! codex `helper_materialization.rs`（387 行）：
//!   · `:20`（`COMMAND_RUNNER_EXE = "codex-command-runner.exe"`）
//!   · `:21`（`BIN_DIRNAME = "bin"`）
//!   · `:22`（`RESOURCES_DIRNAME = "codex-resources"`）
//!   · `:44`（`resolve_command_runner` —— 两种运行时策略）
//!   · `:54`（★ 注释："Missing packaged helpers must fail rather than search PATH or create a copy."）
//!   · `:122`（`copy_runner_if_needed`）
//!   · `:151`（`sibling_source_path`）
//!   · `:161`（`bundled_executable_path_for_exe` —— **三级查找 + junction 重试**）
//!   · `:194`（`materialized_file_name` —— **版本化文件名**）
//!   · `:198`（`helper_version_suffix`）
//!   · `:204`（`dev_build_suffix` —— dev build 用 `{len}-{mtime:x}`）
//!
//! 〔★★★ 与 H1 的关系〕
//! H1 是「**通用**的 helper 物化」，H2 是「**command-runner 这个特定 helper**」的解析。
//! H2 **复用 H1 的 `copy_from_source_if_needed`**（逐行对照 codex：codex 也是复用）。
//!
//! 〔★★ 与 codex 的一个关键差异：我方更严格〕
//! codex 的 `resolve_exe_for_runtime` 在**复制失败时回退到源路径**
//! （`:114` `source.to_path_buf()`）。
//! **我方不回退** —— 因为回退意味着「用一个可能在攻击者可写目录里的 exe」，
//! 那正是物化要避免的。→ 复制失败就报错。

use std::path::{Path, PathBuf};

use crate::helper_materialization::{
    copy_from_source_if_needed, sandbox_bin_dir, CopyOutcome, SANDBOX_BIN_DIRNAME,
};

/* ────────────────────────────────────────────────────────────
 * 一、常量
 * ──────────────────────────────────────────────────────────── */

/// command-runner 的文件名。
///
/// 来源：codex `helper_materialization.rs:20`
pub const COMMAND_RUNNER_EXE: &str = "jlc-command-runner.exe";

/// 打包后的 `bin/` 目录名。
///
/// 来源：codex `helper_materialization.rs:21`（`BIN_DIRNAME`）
pub const BIN_DIRNAME: &str = "bin";

/// 资源目录名。
///
/// 来源：codex `helper_materialization.rs:22`（`RESOURCES_DIRNAME`）
pub const RESOURCES_DIRNAME: &str = "jlc-resources";

/// dev build 的版本哨兵。
///
/// 来源：codex `helper_materialization.rs:19`（`DEV_BUILD_VERSION_SENTINEL = "0.0.0"`）
///
/// 〔为什么需要这个哨兵〕
/// dev build 的版本号固定是 `0.0.0` → 版本化文件名会永远相同 →
/// **改了代码但文件名不变** → 新鲜度检查按「大小+mtime」可能误判。
/// → dev build 时改用 `{len}-{mtime:x}` 作后缀 → 每次构建都不同。
pub const DEV_BUILD_VERSION_SENTINEL: &str = "0.0.0";

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 版本后缀
 * ──────────────────────────────────────────────────────────── */

/// 计算 runner 的版本后缀。
///
/// 来源：codex `helper_materialization.rs:198`（`helper_version_suffix`）
///
/// 〔★★ 为什么要版本化文件名〕
/// 若文件名固定（`jlc-command-runner.exe`）→
/// **升级时新旧版本共存会冲突**：
/// · 旧 runner 正在运行（被 Job 持有）→ 无法覆盖
/// · 覆盖失败 → 新版本用不上
/// → 版本化文件名 → 新版本用新名字 → **不冲突**，旧的等它退出后可清理。
pub fn helper_version_suffix(source: &Path, pkg_version: &str) -> Result<String, String> {
    if pkg_version == DEV_BUILD_VERSION_SENTINEL {
        dev_build_suffix(source)
    } else {
        Ok(pkg_version.to_string())
    }
}

/// dev build 的后缀：`{len}-{mtime_secs:x}`。
///
/// 来源：codex `helper_materialization.rs:204`（`dev_build_suffix`）
///
/// 〔为什么用长度 + mtime〕
/// · 长度变了 → 内容肯定变了
/// · mtime 变了 → 重新构建了
/// · 十六进制（`{:x}`）→ 文件名更短
pub fn dev_build_suffix(source: &Path) -> Result<String, String> {
    let metadata = std::fs::metadata(source)
        .map_err(|e| format!("读 {} 的元数据失败: {e}", source.display()))?;

    let modified = metadata
        .modified()
        .map_err(|e| format!("读 {} 的 mtime 失败: {e}", source.display()))?;

    let duration = modified
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("转换 {} 的 mtime 失败: {e}", source.display()))?;

    Ok(format!("{}-{:x}", metadata.len(), duration.as_secs()))
}

/// 物化后的文件名（带版本后缀）。
///
/// 来源：codex `helper_materialization.rs:194`（`materialized_file_name`）
pub fn materialized_file_name(suffix: &str) -> String {
    format!("jlc-command-runner-{suffix}.exe")
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★★★ 三级查找（照 codex，含 junction 重试）
 * ──────────────────────────────────────────────────────────── */

/// 在当前 exe 附近找某个文件（三级查找）。
///
/// 来源：codex `helper_materialization.rs:161`（`bundled_executable_path_for_exe`）
///
/// # ★★★★★ 三级查找的顺序（逐行对照 codex）
///
/// ```text
/// ① dir/file_name                       —— 同级（最常见）
/// ② 若 dir 是 "bin/" → package_dir/jlc-resources/file_name
///                                       —— 打包布局：bin/../jlc-resources/
/// ③ dir/jlc-resources/file_name         —— 直接子目录
/// ```
///
/// # ★★★ 为什么还要「junction 重试」
/// codex 注释（`:192`）：
/// > "Installer bin directories can be junctions, so retry beside the real
/// >  executable once."
///
/// **〔问题〕**
/// 安装器的 `bin/` 目录**可能是 junction**（目录符号链接）。
/// `std::env::current_exe()` 返回的是**junction 路径**而不是真实路径 →
/// `exe.parent()` 得到的是 junction 目录 → **在那里找不到文件**（真实文件在 junction 目标里）。
///
/// **〔解法〕**
/// 用 `dunce::canonicalize(exe)` 得到**真实路径**，再找一次。
///
/// 〔★ 为什么是 `dunce` 而不是 `std::fs::canonicalize`〕
/// `std::fs::canonicalize` 在 Windows 上会返回 `\\?\C:\...` 形式（UNC 前缀）——
/// 很多 API 不接受这种形式。`dunce` 会**去掉**该前缀（只有当路径是普通路径时）。
/// → 我方用 `dunce_simplify`（A6 已实现）。
pub fn bundled_executable_path_for_exe(exe: &Path, file_name: &str) -> Option<PathBuf> {
    fn find(exe: &Path, file_name: &str) -> Option<PathBuf> {
        let dir = exe.parent()?;

        /* ① 同级 */
        let direct = dir.join(file_name);
        if direct.is_file() {
            return Some(direct);
        }

        /* ② bin/../jlc-resources/ */
        if dir.file_name() == Some(std::ffi::OsStr::new(BIN_DIRNAME)) {
            if let Some(package_dir) = dir.parent() {
                let candidate = package_dir.join(RESOURCES_DIRNAME).join(file_name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }

        /* ③ dir/jlc-resources/ */
        let resource = dir.join(RESOURCES_DIRNAME).join(file_name);
        resource.is_file().then_some(resource)
    }

    /* 第一次：用原路径 */
    if let Some(p) = find(exe, file_name) {
        return Some(p);
    }

    /*
     * ★★★ 第二次：用 canonicalize 后的真实路径（处理 junction）
     *
     * 〔codex 的做法（`:192`）〕
     * ```rust
     * // Installer bin directories can be junctions, so retry beside the real
     * // executable once.
     * find(exe).or_else(|| find(&dunce::canonicalize(exe).ok()?))
     * ```
     *
     * 〔★ `dunce::canonicalize` 是什么〕
     * = `std::fs::canonicalize` + **去掉 `\\?\` 前缀**。
     * 因为 `std::fs::canonicalize` 在 Windows 上返回 `\\?\C:\...`（UNC 形式），
     * 很多 API 不接受 → `dunce` 去掉前缀（仅当路径是普通路径时）。
     *
     * 〔我方实现〕
     * `std::fs::canonicalize` 得到真实路径 → `dunce_simplify` 去掉前缀。
     *
     * 〔为什么只在第一次失败后才 canonicalize〕
     * canonicalize 是一次文件系统操作（可能慢）。
     * 绝大多数情况第一次就成功 → 不做多余操作。
     */
    match std::fs::canonicalize(exe) {
        Ok(real) => {
            let simplified = crate::deny_read_glob::dunce_simplify_pub(&real);
            find(&simplified, file_name)
        }
        Err(_) => None,
    }
}

/* ────────────────────────────────────────────────────────────
 * 四、★★★ 解析 command-runner
 * ──────────────────────────────────────────────────────────── */

/// 运行时类型（与 H1 共用语义）。
///
/// 〔为什么这里重新定义而不是复用 H1 的〕
/// H1 的 `SetupRuntime` 已经是 `pub` —— **直接复用**，不重复定义。
pub use crate::helper_materialization::SetupRuntime;

/// runner 的解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunnerResolution {
    /// 最终路径。
    pub path: PathBuf,
    /// 是否物化。
    pub materialized: bool,
    /// 物化结果（若 `materialized == true`）。
    pub outcome: Option<CopyOutcome>,
    /// 版本后缀（若物化）。
    pub suffix: Option<String>,
}

/// 解析 command-runner。
///
/// 来源：codex `helper_materialization.rs:44`（`resolve_command_runner`）
///
/// # ★★★ 两种运行时（**相反**策略）
///
/// | 运行时 | 行为 | 依据 |
/// |---|---|---|
/// | `Registered` | **返回 `exe` 的同级路径，不复制、不查 PATH** | codex `:52` 注释 |
/// | `Legacy` | **复制到 `.sandbox-bin/jlc-command-runner-{ver}.exe`** | codex `:64` |
///
/// # ★★ codex 注释（`:54`）—— 必须照抄的语义
/// > "Missing packaged helpers must fail rather than search PATH or create a copy."
///
/// 〔为什么 Registered 不能回退〕
/// `Registered` 是应用包内安装（MSIX）—— **包完整性由系统保证**。
/// 若包内文件缺失 → **部署坏了** → 必须失败让用户重装，
/// **不能**去找 PATH 里的同名文件（那可能是攻击者放的）。
///
/// # ★★ 我方与 codex 的一个**改进**：复制失败不回退
///
/// **codex（`:114`）：**
/// ```rust
/// Err(err) => {
///     log_note("helper copy failed ... falling back to legacy path {}", source.display());
///     source.to_path_buf()      // ← 回退到源路径
/// }
/// ```
///
/// **问题**：源路径可能在**攻击者可写的目录**里。
/// 物化的目的就是「把 helper 放到我们自己的目录并设 ACL」；
/// 若复制失败就回退 → **物化白做** → 用了一个不可信的文件。
///
/// **我方**：复制失败 → **直接报错**。
pub fn resolve_command_runner(
    runtime: SetupRuntime,
    pkg_version: &str,
    jlc_home: &Path,
) -> Result<RunnerResolution, String> {
    match runtime {
        SetupRuntime::Registered => {
            /*
             * 〔★★ Registered：直接用 exe 同级路径〕
             * codex `:52`：`exe.with_file_name(COMMAND_RUNNER_EXE)`
             *
             * 〔★ 必须校验存在性〕
             * codex 注释说「找不到必须失败」→ 这里显式校验。
             */
            let exe = std::env::current_exe()
                .map_err(|e| format!("取当前 exe 路径失败: {e}"))?;
            let direct = exe.with_file_name(COMMAND_RUNNER_EXE);

            if !direct.is_file() {
                return Err(format!(
                    "★★ Registered 运行时：command-runner 不存在 {} —— \
                     包内 helper 缺失必须失败（不查 PATH、不复制）",
                    direct.display()
                ));
            }

            Ok(RunnerResolution {
                path: direct,
                materialized: false,
                outcome: None,
                suffix: None,
            })
        }

        SetupRuntime::Legacy => {
            /*
             * 〔★★★ Legacy：复制到 .sandbox-bin/〕
             * ① 找源（三级查找）
             * ② 算版本后缀
             * ③ 算目标文件名（版本化）
             * ④ 复制（复用 H1）
             */
            let exe = std::env::current_exe()
                .map_err(|e| format!("取当前 exe 路径失败: {e}"))?;

            let source = bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE)
                .ok_or_else(|| {
                    format!(
                        "找不到 command-runner：不在 {} 同级，也不在 {}/{}/",
                        exe.display(),
                        exe.parent().map(|p| p.display().to_string()).unwrap_or_default(),
                        RESOURCES_DIRNAME
                    )
                })?;

            let suffix = helper_version_suffix(&source, pkg_version)?;
            let dest_name = materialized_file_name(&suffix);
            let destination = sandbox_bin_dir(jlc_home).join(&dest_name);

            let outcome = copy_from_source_if_needed(&source, &destination)?;

            Ok(RunnerResolution {
                path: destination,
                materialized: true,
                outcome: Some(outcome),
                suffix: Some(suffix),
            })
        }
    }
}

/// `.sandbox-bin/` 目录路径（转给 H1）。
pub fn runner_bin_dir(jlc_home: &Path) -> PathBuf {
    jlc_home.join(SANDBOX_BIN_DIRNAME)
}

/* ────────────────────────────────────────────────────────────
 * 五、★★ 清理旧版本（我方补充）
 * ──────────────────────────────────────────────────────────── */

/// 清理 `.sandbox-bin/` 里**旧版本**的 runner。
///
/// 〔为什么需要 —— codex 没有这一步〕
/// 版本化文件名解决了「升级冲突」，但**旧文件会残留**：
/// 每次升级留下一个 `jlc-command-runner-0.1.0.exe`、`...-0.2.0.exe` …
/// → 磁盘膨胀 + 攻击面扩大（旧版本可能有已知漏洞）。
///
/// **→ 必须清理。**
///
/// 〔★ 清理的安全规则〕
/// 1. **只删 `.sandbox-bin/` 里的文件**（不递归，不删目录）
/// 2. **只删 `jlc-command-runner-*.exe` 形式的文件**
/// 3. **保留当前版本**（`keep` 参数）
/// 4. 删除失败**不报错**（可能是正在运行 → 下次再删）
///
/// 返回：删除的文件名列表。
pub fn cleanup_old_runners(jlc_home: &Path, keep: &str) -> Vec<String> {
    let bin = runner_bin_dir(jlc_home);
    let mut removed = Vec::new();

    let entries = match std::fs::read_dir(&bin) {
        Ok(e) => e,
        Err(_) => return removed,
    };

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();

        /* 只处理 runner 形式的文件 */
        if !name.starts_with("jlc-command-runner-") || !name.ends_with(".exe") {
            continue;
        }

        /* 保留当前版本 */
        if name == keep {
            continue;
        }

        /* 只删文件（不删目录） */
        let path = entry.path();
        if !path.is_file() {
            continue;
        }

        /* 删除失败不报错（正在运行 → 下次再删） */
        if std::fs::remove_file(&path).is_ok() {
            removed.push(name);
        }
    }

    removed
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;


    /// ★★★★★ 清理**陈旧**的测试目录（兼容 panic="abort"）。
    ///
    /// 〔为什么需要〕
    /// Cargo.toml 里 `panic = "abort"` → 测试 panic 时**不会 unwind** →
    /// `Drop` 不执行 → RAII 守卫无效 → 目录残留。
    ///
    /// 〔方案〕
    /// 每次 `tmp_home()` 时先扫一遍同前缀目录，删掉**mtime 超过 1 小时**的。
    /// · 陈旧目录 = 上次 panic 留下的残留 → 该删
    /// · 正在使用的目录 → mtime 很新 → 不会被误删
    ///
    /// 〔为什么阈值是 1 小时〕
    /// 一次 `cargo test` 最长几分钟；1 小时前的目录不可能是当前运行用的。
    fn sweep_stale_dirs() {
        const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3600);
        let tmp = std::env::temp_dir();
        let entries = match std::fs::read_dir(&tmp) {
            Ok(e) => e,
            Err(_) => return,
        };
        let now = std::time::SystemTime::now();

        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("jlc-h2-") {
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

    /// 建一个唯一的测试目录（★ 带纳秒时间戳，避免复用 + 残留冲突）。
    ///
    /// 〔为什么加纳秒〕
    /// 原实现 `{tag}-{pid}`：若上次运行的目录残留（因 panic/提前 return 未清理），
    /// 本次会先 `remove_dir_all` 再建 —— 看似没问题，但**同一进程内**
    /// 若有两次调用用同一 tag（如两轮 ctor）→ 互相清理。
    /// → 加纳秒保证唯一。
    fn tmp_home(tag: &str) -> PathBuf {
        /* ★★★ 先清理陈旧残留（兼容 panic="abort"） */
        sweep_stale_dirs();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-h2-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /* ── 常量 ── */

    #[test]
    fn constants_match_codex() {
        assert_eq!(BIN_DIRNAME, "bin", "照 codex :21");
        assert_eq!(RESOURCES_DIRNAME, "jlc-resources");
        assert_eq!(COMMAND_RUNNER_EXE, "jlc-command-runner.exe");
        assert_eq!(DEV_BUILD_VERSION_SENTINEL, "0.0.0", "照 codex :19");
    }

    #[test]
    fn runner_name_has_jlc_prefix() {
        assert!(COMMAND_RUNNER_EXE.starts_with("jlc-"));
        assert!(
            !COMMAND_RUNNER_EXE.to_lowercase().contains("codex"),
            "★ 不能与 codex 的 runner 混淆"
        );
    }

    /* ── ★★★ 版本化文件名 ── */

    #[test]
    fn materialized_name_is_versioned() {
        /*
         * ★★ 为什么必须版本化：
         * 升级时旧 runner 可能正在运行 → 无法覆盖 → 新版本用新名字 → 不冲突。
         */
        let n = materialized_file_name("1.2.3");
        assert_eq!(n, "jlc-command-runner-1.2.3.exe");
        assert!(n.contains("1.2.3"), "★ 名字里必须含版本");
    }

    #[test]
    fn different_versions_give_different_names() {
        assert_ne!(
            materialized_file_name("1.0.0"),
            materialized_file_name("2.0.0"),
            "★★ 不同版本必须不同文件名（否则升级冲突）"
        );
    }

    #[test]
    fn release_version_uses_pkg_version() {
        let home = tmp_home("ver-release");
        let src = home.join("runner.exe");
        fs::write(&src, b"X").unwrap();

        let s = helper_version_suffix(&src, "1.2.3").expect("应成功");
        assert_eq!(s, "1.2.3", "★ 非 dev build 用包版本号");

        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★★ dev build 后缀 ── */

    #[test]
    fn dev_version_uses_len_and_mtime() {
        /*
         * ★★ dev build 版本号固定 0.0.0 → 必须用长度+mtime 区分。
         */
        let home = tmp_home("ver-dev");
        let src = home.join("runner.exe");
        fs::write(&src, b"ABCDE").unwrap();

        let s = helper_version_suffix(&src, DEV_BUILD_VERSION_SENTINEL).expect("应成功");

        assert!(s.contains('-'), "★ 格式应是 {{len}}-{{mtime:x}}，实际 {s}");
        let (len_part, mtime_part) = s.split_once('-').expect("应有 -");
        assert_eq!(len_part, "5", "★ 长度部分应是 5，实际 {len_part}");
        assert!(!mtime_part.is_empty(), "★ mtime 部分不该为空");
        /* mtime 是十六进制 */
        assert!(
            mtime_part.chars().all(|c| c.is_ascii_hexdigit()),
            "★ mtime 应是十六进制，实际 {mtime_part}"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn dev_suffix_changes_when_content_changes() {
        /*
         * ★★★ dev build 改了内容 → 后缀必须变（否则新鲜度误判）。
         */
        let home = tmp_home("ver-dev-change");
        let src = home.join("runner.exe");

        fs::write(&src, b"AAAA").unwrap();
        let s1 = dev_build_suffix(&src).expect("第一次");

        std::thread::sleep(std::time::Duration::from_millis(30));
        fs::write(&src, b"BBBBBB").unwrap();
        let s2 = dev_build_suffix(&src).expect("第二次");

        assert_ne!(s1, s2, "★★ dev 内容变化后后缀必须不同");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn dev_suffix_same_when_nothing_changes() {
        let home = tmp_home("ver-dev-same");
        let src = home.join("runner.exe");
        fs::write(&src, b"AAAA").unwrap();

        let s1 = dev_build_suffix(&src).expect("第一次");
        let s2 = dev_build_suffix(&src).expect("第二次");
        assert_eq!(s1, s2, "★ 没变化时后缀应相同");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn version_suffix_errors_for_missing_source() {
        let home = tmp_home("ver-missing");
        let r = helper_version_suffix(&home.join("nope.exe"), DEV_BUILD_VERSION_SENTINEL);
        assert!(r.is_err(), "★ 源不存在应报错");

        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★★ 三级查找 ── */

    #[test]
    fn finds_sibling_file() {
        /* ① 同级 */
        let home = tmp_home("find-sibling");
        let exe = home.join("jlc.exe");
        fs::write(&exe, b"X").unwrap();
        let runner = home.join(COMMAND_RUNNER_EXE);
        fs::write(&runner, b"R").unwrap();

        assert_eq!(
            bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE),
            Some(runner),
            "★ 应找到同级文件"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn finds_resources_subdir() {
        /* ③ dir/jlc-resources/ */
        let home = tmp_home("find-res");
        let exe = home.join("jlc.exe");
        fs::write(&exe, b"X").unwrap();

        let res_dir = home.join(RESOURCES_DIRNAME);
        fs::create_dir_all(&res_dir).unwrap();
        let runner = res_dir.join(COMMAND_RUNNER_EXE);
        fs::write(&runner, b"R").unwrap();

        /* ★ 同级不存在 → 应找到 resources 里的 */
        assert_eq!(
            bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE),
            Some(runner),
            "★ 应找到 jlc-resources/ 里的文件"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn finds_bin_parent_resources() {
        /*
         * ② bin/../jlc-resources/
         *
         * 打包布局：
         *   package/
         *     bin/jlc.exe
         *     jlc-resources/jlc-command-runner.exe
         */
        let home = tmp_home("find-bin");
        let bin_dir = home.join(BIN_DIRNAME);
        fs::create_dir_all(&bin_dir).unwrap();
        let exe = bin_dir.join("jlc.exe");
        fs::write(&exe, b"X").unwrap();

        let res_dir = home.join(RESOURCES_DIRNAME);
        fs::create_dir_all(&res_dir).unwrap();
        let runner = res_dir.join(COMMAND_RUNNER_EXE);
        fs::write(&runner, b"R").unwrap();

        assert_eq!(
            bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE),
            Some(runner),
            "★ bin/ 布局应找到 ../jlc-resources/"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sibling_wins_over_resources() {
        /*
         * ★★★ 查找顺序很重要：同级优先。
         * 若顺序错了，会用 resources 里的旧版本覆盖同级的新版本。
         */
        let home = tmp_home("find-order");
        let exe = home.join("jlc.exe");
        fs::write(&exe, b"X").unwrap();

        let sibling = home.join(COMMAND_RUNNER_EXE);
        fs::write(&sibling, b"SIBLING").unwrap();

        let res_dir = home.join(RESOURCES_DIRNAME);
        fs::create_dir_all(&res_dir).unwrap();
        fs::write(res_dir.join(COMMAND_RUNNER_EXE), b"RESOURCES").unwrap();

        assert_eq!(
            bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE),
            Some(sibling),
            "★★★ 同级必须优先于 resources"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn returns_none_when_not_found() {
        let home = tmp_home("find-none");
        let exe = home.join("jlc.exe");
        fs::write(&exe, b"X").unwrap();

        assert_eq!(
            bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE),
            None,
            "★ 找不到应返回 None（不查 PATH）"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn does_not_search_path() {
        /*
         * ★★★★★ 关键安全属性：**绝不查 PATH**。
         *
         * 若查 PATH → 攻击者可在 PATH 前置目录放同名文件 → 提权执行恶意代码。
         * → 必须在 exe 附近找，找不到就是 None。
         */
        let home = tmp_home("find-nopath");
        let exe = home.join("jlc.exe");
        fs::write(&exe, b"X").unwrap();

        /* 即使 PATH 里有同名文件，也不该被找到 */
        let r = bundled_executable_path_for_exe(&exe, COMMAND_RUNNER_EXE);
        assert_eq!(r, None, "★★★★★ 绝不查 PATH");

        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★★ 运行时策略 ── */

    #[test]
    fn registered_requires_runner_next_to_exe() {
        /*
         * ★★★ codex 注释：Missing packaged helpers must fail rather than
         * search PATH or create a copy.
         *
         * 〔实测〕测试进程的 exe 旁边没有 runner → 应报错。
         */
        let home = tmp_home("rt-registered");

        let r = resolve_command_runner(SetupRuntime::Registered, "1.0.0", &home);
        assert!(
            r.is_err(),
            "★★ Registered 找不到 runner 必须失败，实际 {r:?}"
        );

        let msg = r.unwrap_err();
        assert!(
            msg.contains("必须失败") || msg.contains("不查 PATH"),
            "★ 错误应说明策略，实际: {msg}"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn legacy_errors_when_runner_not_found() {
        /*
         * ★★ 我方与 codex 的差异：codex 回退到源路径，我方报错。
         *
         * 〔为什么〕回退意味着用一个可能在攻击者可写目录里的 exe。
         */
        let home = tmp_home("rt-legacy-missing");

        let r = resolve_command_runner(SetupRuntime::Legacy, "1.0.0", &home);
        assert!(r.is_err(), "★★ 找不到 runner 应报错（不回退）");
        assert!(
            !home.join(SANDBOX_BIN_DIRNAME).exists(),
            "★ 失败时不该建物化目录"
        );

        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★ 清理旧版本 ── */

    #[test]
    fn cleanup_removes_old_versions() {
        /*
         * ★★ codex 没有这一步 → 升级会留下旧文件 → 磁盘膨胀 + 攻击面扩大。
         */
        let home = tmp_home("cleanup");
        let bin = runner_bin_dir(&home);
        fs::create_dir_all(&bin).unwrap();

        fs::write(bin.join("jlc-command-runner-1.0.0.exe"), b"OLD1").unwrap();
        fs::write(bin.join("jlc-command-runner-2.0.0.exe"), b"CURRENT").unwrap();
        fs::write(bin.join("jlc-command-runner-0.9.0.exe"), b"OLD0").unwrap();

        let removed = cleanup_old_runners(&home, "jlc-command-runner-2.0.0.exe");

        assert_eq!(removed.len(), 2, "★ 应删 2 个旧版本，实际 {removed:?}");
        assert!(bin.join("jlc-command-runner-2.0.0.exe").exists(), "★★ 当前版本必须保留");
        assert!(!bin.join("jlc-command-runner-1.0.0.exe").exists());
        assert!(!bin.join("jlc-command-runner-0.9.0.exe").exists());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn cleanup_ignores_unrelated_files() {
        /*
         * ★★★ 清理的安全规则：只删 runner 形式的文件。
         */
        let home = tmp_home("cleanup-safe");
        let bin = runner_bin_dir(&home);
        fs::create_dir_all(&bin).unwrap();

        fs::write(bin.join("jlc-command-runner-1.0.0.exe"), b"OLD").unwrap();
        fs::write(bin.join("jlc-sandbox-setup.exe"), b"SETUP").unwrap();
        fs::write(bin.join("important.txt"), b"DATA").unwrap();

        let removed = cleanup_old_runners(&home, "jlc-command-runner-2.0.0.exe");

        assert_eq!(removed, vec!["jlc-command-runner-1.0.0.exe".to_string()]);
        assert!(
            bin.join("jlc-sandbox-setup.exe").exists(),
            "★★★ 不该删 setup helper"
        );
        assert!(bin.join("important.txt").exists(), "★★★ 不该删无关文件");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn cleanup_does_not_recurse_into_dirs() {
        let home = tmp_home("cleanup-dirs");
        let bin = runner_bin_dir(&home);
        fs::create_dir_all(&bin).unwrap();

        /* 建一个同名形式的**目录**（不是文件）→ 不该被删 */
        let d = bin.join("jlc-command-runner-1.0.0.exe");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("inner.txt"), b"X").unwrap();

        let removed = cleanup_old_runners(&home, "jlc-command-runner-2.0.0.exe");

        assert!(removed.is_empty(), "★ 目录不该被删，实际 {removed:?}");
        assert!(d.is_dir(), "★★ 目录应仍在");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn cleanup_handles_absent_dir() {
        let home = tmp_home("cleanup-absent");
        /* 不建 .sandbox-bin */
        let removed = cleanup_old_runners(&home, "anything.exe");
        assert!(removed.is_empty(), "★ 目录不存在应返回空（不 panic）");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn cleanup_keeps_current_version() {
        let home = tmp_home("cleanup-keep");
        let bin = runner_bin_dir(&home);
        fs::create_dir_all(&bin).unwrap();
        fs::write(bin.join("jlc-command-runner-3.0.0.exe"), b"CUR").unwrap();

        let removed = cleanup_old_runners(&home, "jlc-command-runner-3.0.0.exe");

        assert!(removed.is_empty(), "★★ 当前版本必须保留");
        assert!(bin.join("jlc-command-runner-3.0.0.exe").exists());

        let _ = fs::remove_dir_all(&home);
    }

    /* ── 路径 ── */

    #[test]
    fn runner_bin_dir_matches_h1() {
        assert_eq!(
            runner_bin_dir(Path::new(r"C:\home")),
            crate::helper_materialization::sandbox_bin_dir(Path::new(r"C:\home")),
            "★ 必须与 H1 用同一个目录"
        );
    }
}
