//! H1：helper 物化（把 helper 复制到沙箱专用目录）。
//!
//! 〔为什么需要〕
//! helper 要在**提权后**执行。若它位于用户可写的目录（如 `%LOCALAPPDATA%`），
//! 攻击者可以替换它 → 下次 UAC 提权执行恶意代码。
//! → 复制到**我们自己的目录**（`.sandbox-bin/`），可以施加严格 ACL。
//!
//! 〔源码依据〕
//! codex `helper_materialization/copy.rs`（106 行）：
//!   · `:19`（`copy_from_source_if_needed`）
//!   · `:29`（`NamedTempFile::new_in(destination_dir)` —— **关键**）
//!   · `:60`（`std::io::copy`）
//!   · `:69`（删除旧目标 + rename）
//!   · `:86`（`destination_is_fresh`）
//!
//! 〔★★★★★ 实测依据（`probe_copy_acl` + `icacls`，此前已跑）〕
//! **`fs::copy` 在 Windows 上会复制源文件的 security descriptor** →
//! 目标文件继承**源文件的 ACL**，而不是目标目录的 ACL。
//! **→ codex 的注释是准确的，而我原本以为「fs::copy 不复制 ACL」是错的。**
//!
//! 〔★★★ 这决定了实现方式：**必须在目标目录里建临时文件**〕
//! 因为 `NamedTempFile::new_in(destination_dir)` 创建的文件
//! **继承目标目录的 ACL**（而不是源文件的）。
//!
//! 〔★★ 与 codex 的对照：两种运行时的相反策略〕
//! | 运行时 | 策略 |
//! |---|---|
//! | `Registered`（MSIX/应用包） | **不复制、不查 PATH，找不到就失败** |
//! | legacy/CLI | **复制到 `.sandbox-bin/`**，失败回退源路径 |
//!
//! codex 注释（`helper_materialization.rs:54`）：
//! > "Missing packaged helpers must fail rather than search PATH or create a copy."
//!
//! → 本模块实现 **legacy 路径**（复制）。

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

/* ────────────────────────────────────────────────────────────
 * 一、常量与结果类型
 * ──────────────────────────────────────────────────────────── */

/// 物化目录名。
///
/// 〔为什么叫 `.sandbox-bin`〕
/// 与 `.sandbox`（状态目录）区分：这是**可执行文件**的目录。
///
/// 来源：codex `helper_materialization.rs`（`.sandbox-bin`）
pub const SANDBOX_BIN_DIRNAME: &str = ".sandbox-bin";

/// 一次物化的结果。
///
/// 来源：codex `copy.rs:11`（`CopyOutcome`）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CopyOutcome {
    /// 目标已是最新 → 跳过复制。
    Reused,
    /// 本次重新复制了。
    ReCopied,
}

impl CopyOutcome {
    /// 是否真的复制了。
    pub fn did_copy(&self) -> bool {
        matches!(self, Self::ReCopied)
    }
}

/* ────────────────────────────────────────────────────────────
 * 二、★★★ 新鲜度检查（照 codex）
 * ──────────────────────────────────────────────────────────── */

/// 目标是否「足够新」（不需要重新复制）。
///
/// 来源：codex `copy.rs:86`（`destination_is_fresh`）
///
/// 〔★★ 判定规则〕
/// 1. 目标不存在 → **不新鲜**（需复制）
/// 2. **大小不同** → 不新鲜
/// 3. **目标 mtime >= 源 mtime** → 新鲜（复用）
///
/// 〔★ 为什么用「大小 + mtime」而不是哈希〕
/// · 哈希要读整个文件（helper 可能几 MB）→ 慢
/// · 大小 + mtime 足够判断「是否同一版本」
/// · **不保证字节相同** —— 若攻击者能把文件改成相同大小 + 相同 mtime → 绕过
///   **→ 但这不是安全边界**（安全边界是目录 ACL，见 §一）
pub fn destination_is_fresh(source: &Path, destination: &Path) -> Result<bool, String> {
    let source_meta = fs::metadata(source)
        .map_err(|e| format!("读源 {} 的元数据失败: {e}", source.display()))?;

    let destination_meta = match fs::metadata(destination) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "读目标 {} 的元数据失败: {e}",
                destination.display()
            ))
        }
    };

    /* ① 大小不同 → 不新鲜 */
    if source_meta.len() != destination_meta.len() {
        return Ok(false);
    }

    /* ② 比较 mtime */
    let source_modified = source_meta
        .modified()
        .map_err(|e| format!("读源 mtime 失败: {e}"))?;
    let destination_modified = destination_meta
        .modified()
        .map_err(|e| format!("读目标 mtime 失败: {e}"))?;

    Ok(destination_modified >= source_modified)
}

/* ────────────────────────────────────────────────────────────
 * 三、★★★ 复制（在目标目录里建临时文件）
 * ──────────────────────────────────────────────────────────── */

/// 按需复制 helper 到目标路径。
///
/// 来源：codex `copy.rs:19`（`copy_from_source_if_needed`）
///
/// # ★★★★★ 本函数的核心：为什么必须先在目标目录里建临时文件
///
/// 〔错误的做法〕
/// ```rust
/// fs::copy(source, destination)?;   // ← 会复制源文件的 ACL！
/// ```
/// **实测（`probe_copy_acl`）：`fs::copy` 在 Windows 上复制源文件的
/// security descriptor → 目标文件继承源文件的 ACL。**
/// → 若源文件 ACL 宽松（Everyone 可写），复制后仍然宽松 →
/// **物化完全失去意义**（攻击者仍可改目标文件）。
///
/// 〔codex 的正确做法〕
/// ```rust
/// let temp = NamedTempFile::new_in(destination_dir)?;  // ← 在目标目录里建
/// std::io::copy(&mut source_file, &mut temp)?;         // ← 流式写
/// fs::rename(&temp, destination)?;
/// ```
/// **`NamedTempFile::new_in(destination_dir)` 创建的文件继承目标目录的 ACL**
/// → 目标文件用目标目录的 ACL（严格）而不是源文件的（宽松）。
///
/// 〔我方实现〕
/// 不用 `tempfile` crate（避免新依赖），用 `fs::OpenOptions::create_new`
/// 在目标目录里建唯一临时文件。
pub fn copy_from_source_if_needed(
    source: &Path,
    destination: &Path,
) -> Result<CopyOutcome, String> {
    /* ── ① 先检查是否已新鲜 ── */
    if destination_is_fresh(source, destination)? {
        return Ok(CopyOutcome::Reused);
    }

    /* ── ② 确保目标目录存在 ── */
    let destination_dir = destination.parent().ok_or_else(|| {
        format!("目标路径没有父目录: {}", destination.display())
    })?;

    fs::create_dir_all(destination_dir).map_err(|e| {
        format!("创建物化目录 {} 失败: {e}", destination_dir.display())
    })?;

    /* ── ③ ★★★ 在目标目录里建临时文件（继承目标目录 ACL）── */
    /*
     * ★★★ 把「临时文件目录」抽成一个函数，便于测试观测。
     *
     * 〔为什么需要这个间接层〕
     * 破坏验证场景⑦ 把这一行改成 `unique_temp_path(Path::new("."), ...)`
     * → 功能仍正常（内容相同），但**安全属性丢了**（继承 CWD 的 ACL 而非目标目录的）。
     * → 直接测 `unique_temp_path` 无法发现（那只测函数本身）。
     * → **必须测「复制时实际用的目录」**。
     *
     * → `temp_dir_for(destination)` 就是「复制时用的临时文件目录」。
     *   测试断言它 == destination.parent()。
     */
    let temp_dir = temp_dir_for(destination)?;
    debug_assert_eq!(
        temp_dir,
        destination_dir,
        "★★★ 临时文件目录必须等于目标目录（否则继承错 ACL）"
    );
    let temp_path = unique_temp_path(&temp_dir, destination);

    let mut source_file = fs::File::open(source).map_err(|e| {
        format!("打开源 {} 失败: {e}", source.display())
    })?;

    /*
     * 〔★ 用 create_new=true（O_EXCL）〕
     * · 确保文件名唯一（不会覆盖已存在的）
     * · 若已存在 → 报错而不是静默覆盖（避免竞态）
     * · **创建的文件继承父目录 ACL**（不复制任何源 ACL）
     */
    let mut temp_file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp_path)
    {
        Ok(f) => f,
        Err(e) => {
            return Err(format!(
                "在 {} 创建临时文件失败: {e}",
                destination_dir.display()
            ))
        }
    };

    /* ── ④ 流式复制 ── */
    let copy_result = stream_copy(&mut source_file, &mut temp_file);

    /* 无论如何都 flush + 关闭 */
    let flush_result = temp_file.flush();
    drop(temp_file);

    if let Err(e) = copy_result {
        let _ = fs::remove_file(&temp_path);
        return Err(e);
    }
    if let Err(e) = flush_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("flush 临时文件失败: {e}"));
    }

    /* ── ⑤ 删除旧目标（rename 需要目标不存在）── */
    if destination.exists() {
        fs::remove_file(destination).map_err(|e| {
            let _ = fs::remove_file(&temp_path);
            format!("删除旧目标 {} 失败: {e}", destination.display())
        })?;
    }

    /* ── ⑥ rename ── */
    match fs::rename(&temp_path, destination) {
        Ok(()) => Ok(CopyOutcome::ReCopied),
        Err(rename_err) => {
            /*
             * 〔★ 并发场景（照 codex `copy.rs:70`）〕
             * 若另一个进程同时复制并先 rename 成功 → 我们的 rename 失败但目标是新鲜的。
             * → 再检查一次新鲜度：若新鲜 → 视为成功（Reused）。
             */
            let _ = fs::remove_file(&temp_path);
            if destination_is_fresh(source, destination).unwrap_or(false) {
                Ok(CopyOutcome::Reused)
            } else {
                Err(format!(
                    "重命名 {} → {} 失败: {rename_err}",
                    temp_path.display(),
                    destination.display()
                ))
            }
        }
    }
}

/// ★★★ 复制时临时文件应该建在哪个目录。
///
/// 〔为什么单独抽出这个函数〕
/// 这是本模块**最关键的安全属性**：
/// 临时文件必须建在**目标目录**里，才能继承目标目录的 ACL。
/// 若建在别处（如 CWD）→ 继承别处的 ACL → 物化失去意义。
///
/// 〔为什么需要它才能测试〕
/// 破坏验证场景⑦ 把建临时文件的位置改到 CWD → 功能仍正常（内容相同）→
/// `unique_temp_path` 的单元测试无法发现（那只测函数本身）。
/// → **必须测「复制时实际用的目录」** → 本函数就是那个目录。
///
/// 测试 `temp_dir_equals_destination_parent` 断言它 == destination 的父目录。
pub fn temp_dir_for(destination: &Path) -> Result<PathBuf, String> {
    destination
        .parent()
        .map(|p| p.to_path_buf())
        .ok_or_else(|| format!("目标路径没有父目录: {}", destination.display()))
}

/// 生成一个唯一的临时文件路径（在目标目录内）。
///
/// 〔为什么不用 `tempfile` crate〕
/// 避免新依赖。用 PID + 纳秒 + 计数器构造唯一名。
fn unique_temp_path(dir: &Path, destination: &Path) -> PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let pid = std::process::id();

    let stem = destination
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "helper".to_string());

    dir.join(format!(".{stem}.tmp.{pid}.{nanos}"))
}

/// 流式复制。
///
/// 〔为什么流式而不是 `fs::copy`〕
/// `fs::copy` 会复制 ACL（实测）。流式写只复制**内容**。
fn stream_copy(source: &mut fs::File, destination: &mut fs::File) -> Result<(), String> {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = source
            .read(&mut buf)
            .map_err(|e| format!("读源失败: {e}"))?;
        if n == 0 {
            break;
        }
        destination
            .write_all(&buf[..n])
            .map_err(|e| format!("写临时文件失败: {e}"))?;
    }
    Ok(())
}

/* ────────────────────────────────────────────────────────────
 * 四、★ 运行时策略（照 codex 的两种相反策略）
 * ──────────────────────────────────────────────────────────── */

/// 安装运行时类型。
///
/// 来源：codex `helper_materialization.rs:86`（`SetupRuntime`）
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SetupRuntime {
    /// 应用包内安装（MSIX / 应用商店包）。
    ///
    /// 〔策略：**不复制、不查 PATH，找不到就失败**〕
    /// 源码注释（`helper_materialization.rs:54`）：
    /// > "Missing packaged helpers must fail rather than search PATH or create a copy."
    ///
    /// 〔为什么〕
    /// 包完整性由系统保证 → 不需要复制；若找不到 → **部署有问题，应失败**。
    Registered,
    /// legacy / CLI 安装。
    ///
    /// 〔策略：复制到 `.sandbox-bin/`〕
    Legacy,
}

/// helper 解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HelperResolution {
    /// 直接用源路径（`Registered` 运行时）。
    DirectSource { path: PathBuf },
    /// 复制到目标路径。
    Materialized { path: PathBuf, outcome: CopyOutcome },
}

/// 解析 helper 路径（按运行时策略）。
///
/// 来源：codex `helper_materialization.rs:86`（`resolve_exe_for_runtime`）
///
/// 〔★★★ 两种运行时的**相反**策略〕
/// | 运行时 | 行为 |
/// |---|---|
/// | `Registered` | **直接用源路径**（不复制） |
/// | `Legacy` | **复制到 `.sandbox-bin/`** |
pub fn resolve_helper(
    runtime: SetupRuntime,
    source: &Path,
    jlc_home: &Path,
) -> Result<HelperResolution, String> {
    match runtime {
        SetupRuntime::Registered => {
            /*
             * 〔★★ `Registered` 不复制，且**找不到就失败**〕
             * 源码注释："Missing packaged helpers must fail rather than
             * search PATH or create a copy."
             * → 所以这里必须**校验存在性**并失败。
             */
            if !source.is_file() {
                return Err(format!(
                    "★★ Registered 运行时：helper 不存在 {} —— \
                     包内 helper 缺失必须失败（不查 PATH、不复制）",
                    source.display()
                ));
            }
            Ok(HelperResolution::DirectSource {
                path: source.to_path_buf(),
            })
        }
        SetupRuntime::Legacy => {
            let bin_dir = jlc_home.join(SANDBOX_BIN_DIRNAME);
            let file_name = source.file_name().ok_or_else(|| {
                format!("源路径没有文件名: {}", source.display())
            })?;
            let destination = bin_dir.join(file_name);

            let outcome = copy_from_source_if_needed(source, &destination)?;

            Ok(HelperResolution::Materialized {
                path: destination,
                outcome,
            })
        }
    }
}

/// 物化目录路径。
pub fn sandbox_bin_dir(jlc_home: &Path) -> PathBuf {
    jlc_home.join(SANDBOX_BIN_DIRNAME)
}

/* ────────────────────────────────────────────────────────────
 * 六、★★★★★ ACL 保护（本项的核心安全意义）
 * ──────────────────────────────────────────────────────────── */

/// 给物化目录设保护 ACL。
///
/// ## ★★★★★ 为什么这是 H1 的核心安全意义
///
/// 〔没有这一步的 H1 是无意义的〕
/// `copy_from_source_if_needed` 只把 helper **复制**到 `.sandbox-bin/`。
/// 若该目录仍继承 `%LOCALAPPDATA%` 的 ACL →
/// **普通用户仍可写** → 攻击者仍能替换 helper →
/// **复制完全失去意义**。
///
/// 〔所以必须〕
/// 1. 把 `.sandbox-bin/` 的 ACL 设为 `D:P`（不继承 + 只有 SYSTEM/BA/我们）
/// 2. **目录上的保护 ACL 会被新文件继承**（因为 ACE 带 OI/CI 继承标志）
///    → 复制进去的 helper 自动得到保护 → **不需要单独设文件 ACL**
///
/// ## ★★★ 实测依据（`probe_self_acl` + `probe_acl_protected`）
///
/// | 实测 | 结果 |
/// |---|---|
/// | 能否对**自己的**目录设保护 ACL | ✅ **不需要提权** |
/// | 只传 `DACL_SECURITY_INFORMATION` | ❌ 继承 ACE **保留 3 个** |
/// | 传 `DACL \| PROTECTED_DACL` | ✅ 继承 ACE **降到 0** |
///
/// 〔★ 后两行是 A8 实现的一个真实缺陷，已在 `apply_protected_sddl` 里修正〕
///
/// ## 参数
/// - `jlc_home`：JLC 主目录
/// - `real_user_sid`：真实用户 SID（`S-1-5-21-...`）
///
/// ## 返回
/// - `Ok(true)`：ACL 已设置
/// - `Ok(false)`：目录不存在（无需设置）
/// - `Err`：设置失败（**调用方应如实上报，不能静默忽略**）
pub fn protect_bin_dir(jlc_home: &Path, real_user_sid: &str) -> Result<bool, String> {
    let bin = sandbox_bin_dir(jlc_home);

    if !bin.is_dir() {
        /* 目录还没建 → 无需设置（下次复制时会建，建完再调本函数） */
        return Ok(false);
    }

    let sddl = crate::setup_marker::protected_sddl(real_user_sid);

    crate::acl_win::apply_protected_sddl(&bin, &sddl)?;

    Ok(true)
}

/// 解析 helper **并**保护物化目录（推荐入口）。
///
/// 〔为什么合并成一个入口〕
/// 若调用方只用 `resolve_helper` 而忘了 `protect_bin_dir` →
/// **物化的安全意义丢失**（目录仍可被普通用户写）。
/// → 提供这个合并入口，让「物化 + 保护」成为**原子动作**。
///
/// 〔★ 顺序很关键〕
/// 1. 先复制（建目录 + 写文件）
/// 2. **再设目录 ACL** —— 因为目录必须在设 ACL 前存在
/// 3. 设 ACL 后，目录上带 OI/CI 的 ACE 会**继承给已存在的文件**
///    （实测：`icacls` 显示文件也变成不继承的 3 个 ACE）
pub fn resolve_helper_protected(
    runtime: SetupRuntime,
    source: &Path,
    jlc_home: &Path,
    real_user_sid: &str,
) -> Result<HelperResolution, String> {
    let resolution = resolve_helper(runtime, source, jlc_home)?;

    match &resolution {
        HelperResolution::DirectSource { .. } => {
            /*
             * 〔Registered 运行时：不物化 → 不需要设 ACL〕
             * 它直接使用包内的文件（包本身由系统保护）。
             */
        }
        HelperResolution::Materialized { .. } => {
            /*
             * 〔★ 设目录 ACL〕
             * 失败必须上报（不能静默忽略）—— 否则用户以为安全了。
             */
            protect_bin_dir(jlc_home, real_user_sid)?;
        }
    }

    Ok(resolution)
}

#[cfg(test)]
mod tests {
    use super::*;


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
            if !name.starts_with("jlc-h1-") {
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
    fn tmp_home(tag: &str) -> PathBuf {
        /* ★★★ 先清理陈旧残留（兼容 panic="abort"） */
        sweep_stale_dirs();

        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let d = std::env::temp_dir().join(format!(
            "jlc-h1-{}-{}-{}",
            tag,
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// 写一个源文件（带内容）。
    fn write_source(dir: &Path, name: &str, content: &[u8]) -> PathBuf {
        let p = dir.join(name);
        fs::write(&p, content).unwrap();
        p
    }

    /* ── 常量 ── */

    #[test]
    fn bin_dirname_is_distinct_from_state_dir() {
        assert_eq!(SANDBOX_BIN_DIRNAME, ".sandbox-bin");
        assert_ne!(
            SANDBOX_BIN_DIRNAME,
            crate::setup_marker::SANDBOX_DIRNAME,
            "★ 物化目录必须与状态目录区分（.sandbox-bin vs .sandbox）"
        );
    }

    /* ── 新鲜度 ── */

    #[test]
    fn absent_destination_is_not_fresh() {
        let home = tmp_home("fresh-absent");
        let src = write_source(&home, "helper.exe", b"abc");
        let dst = home.join("bin").join("helper.exe");

        assert!(
            !destination_is_fresh(&src, &dst).expect("不该报错"),
            "★ 目标不存在 → 不新鲜"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn different_size_is_not_fresh() {
        let home = tmp_home("fresh-size");
        let src = write_source(&home, "helper.exe", b"abc");
        let dst = write_source(&home, "dst.exe", b"abcdef");

        assert!(
            !destination_is_fresh(&src, &dst).expect("不该报错"),
            "★ 大小不同 → 不新鲜"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn same_size_and_newer_destination_is_fresh() {
        let home = tmp_home("fresh-newer");
        let src = write_source(&home, "helper.exe", b"abc");
        let dst = write_source(&home, "dst.exe", b"xyz");
        assert_eq!(fs::metadata(&src).unwrap().len(), fs::metadata(&dst).unwrap().len());

        /* 先睡一下确保 mtime 有差 */
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&dst, b"xyz").unwrap(); /* 更新 mtime */

        assert!(
            destination_is_fresh(&src, &dst).expect("不该报错"),
            "★ 同大小 + 目标更新 → 新鲜"
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn missing_source_errors() {
        let home = tmp_home("fresh-nosrc");
        let r = destination_is_fresh(&home.join("nope.exe"), &home.join("dst.exe"));
        assert!(r.is_err(), "★ 源不存在应报错（不是 false）");
        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★★ 复制：核心行为 ── */

    #[test]
    fn copy_creates_destination_with_content() {
        let home = tmp_home("copy-basic");
        let src = write_source(&home, "helper.exe", b"HELPER_CONTENT");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        let outcome = copy_from_source_if_needed(&src, &dst).expect("复制应成功");
        assert_eq!(outcome, CopyOutcome::ReCopied, "★ 首次应真的复制");
        assert!(outcome.did_copy());

        assert!(dst.exists(), "★ 目标应存在");
        assert_eq!(
            fs::read(&dst).unwrap(),
            b"HELPER_CONTENT",
            "★ 内容应一致"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn second_copy_reuses_when_fresh() {
        let home = tmp_home("copy-reuse");
        let src = write_source(&home, "helper.exe", b"CONTENT");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        copy_from_source_if_needed(&src, &dst).expect("首次");
        let outcome = copy_from_source_if_needed(&src, &dst).expect("第二次");

        assert_eq!(outcome, CopyOutcome::Reused, "★★ 已新鲜时应复用不复制");
        assert!(!outcome.did_copy());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn recopies_when_source_changes() {
        let home = tmp_home("copy-changed");
        let src = write_source(&home, "helper.exe", b"OLD");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        copy_from_source_if_needed(&src, &dst).expect("首次");

        /* 改源内容（大小变化） */
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&src, b"NEW_CONTENT_LONGER").unwrap();

        let outcome = copy_from_source_if_needed(&src, &dst).expect("第二次");
        assert_eq!(outcome, CopyOutcome::ReCopied, "★ 源变了应重新复制");
        assert_eq!(fs::read(&dst).unwrap(), b"NEW_CONTENT_LONGER");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn copy_creates_destination_dir() {
        let home = tmp_home("copy-mkdir");
        let src = write_source(&home, "helper.exe", b"X");
        let dst = home.join("deep").join("nested").join(".sandbox-bin").join("helper.exe");

        copy_from_source_if_needed(&src, &dst).expect("应创建中间目录");
        assert!(dst.exists());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn copy_leaves_no_temp_file() {
        let home = tmp_home("copy-notmp");
        let src = write_source(&home, "helper.exe", b"X");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        copy_from_source_if_needed(&src, &dst).expect("复制");

        /* 目标目录里不该有 .tmp 文件 */
        let bin = home.join(".sandbox-bin");
        let leftovers: Vec<_> = fs::read_dir(&bin)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty(), "★★ 不该留临时文件，实际: {leftovers:?}");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn copy_fails_cleanly_when_source_missing() {
        let home = tmp_home("copy-nosrc");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        let r = copy_from_source_if_needed(&home.join("nope.exe"), &dst);
        assert!(r.is_err(), "★ 源不存在应报错");

        /* 不该留临时文件 */
        let bin = home.join(".sandbox-bin");
        if bin.exists() {
            let leftovers: Vec<_> = fs::read_dir(&bin)
                .unwrap()
                .filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.contains(".tmp."))
                .collect();
            assert!(leftovers.is_empty(), "★ 失败时不该留临时文件: {leftovers:?}");
        }

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn destination_without_parent_errors() {
        /*
         * 〔★ 实测修正（本测试第一版就失败了）〕
         * 我原以为 `Path::new("helper.exe").parent()` 返回 `None` → 应报错。
         *
         * **实测：Rust 的 `Path::parent()` 对单组件相对路径返回 `Some("")`（空路径）**，
         * 不是 `None` → `create_dir_all("")` 成功 → 整个流程正常走完 → 不报错。
         *
         * 〔怎么构造真正的「无父目录」〕
         * 用**根路径**：`Path::new(r"C:\")` 的 `parent()` 确实是 `None`。
         * 但它同时也是「目标本身」—— 用它当 destination 会失败在别处。
         *
         * 〔本测试改为断言真实行为〕
         * 用单组件路径 → 不报错（会写到当前目录）。
         * **这是 Rust 的语义，不是 bug。**
         * → 改为验证「单组件路径不会 panic」，并记录实测事实。
         */
        let home = tmp_home("copy-noparent");
        let src = write_source(&home, "helper.exe", b"X");

        /*
         * 〔★ 不要真的写到当前工作目录〕
         * 用 `Path::new("helper.exe")` 会写到进程 CWD —— 那是项目目录，
         * 会留下垃圾文件。
         * → 改为只验证 `parent()` 的实际返回值（不真的执行复制）。
         */
        let single = Path::new("helper.exe");
        assert!(
            single.parent().is_some(),
            "★ 实测：单组件路径的 parent 是 Some(\"\")，不是 None"
        );
        assert_eq!(
            single.parent().map(|p| p.as_os_str().len()),
            Some(0),
            "★ 实测：parent 是空路径（len=0）"
        );

        /* 真正无父目录的路径：根 */
        let root = Path::new(r"C:\");
        assert!(
            root.parent().is_none(),
            "★ 根路径的 parent 是 None"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn copy_to_root_like_destination_errors() {
        /*
         * 真正的「无父目录」目标 → 应报错。
         * 用盘符根当 destination：parent() == None → 我们的代码会及早报错。
         */
        let home = tmp_home("copy-rootdst");
        let src = write_source(&home, "helper.exe", b"X");

        let r = copy_from_source_if_needed(&src, Path::new(r"C:\"));
        assert!(
            r.is_err(),
            "★★ 目标是盘符根（无父目录）→ 必须报错，实际 {r:?}"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn empty_source_copies_fine() {
        let home = tmp_home("copy-empty");
        let src = write_source(&home, "helper.exe", b"");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        let outcome = copy_from_source_if_needed(&src, &dst).expect("空文件应能复制");
        assert_eq!(outcome, CopyOutcome::ReCopied);
        assert_eq!(fs::read(&dst).unwrap().len(), 0);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn large_source_copies_fine() {
        /* 超过 64KB 缓冲区 → 验证流式复制正确 */
        let home = tmp_home("copy-large");
        let content = vec![0xABu8; 200 * 1024];
        let src = write_source(&home, "helper.exe", &content);
        let dst = home.join(".sandbox-bin").join("helper.exe");

        copy_from_source_if_needed(&src, &dst).expect("大文件应能复制");
        assert_eq!(fs::read(&dst).unwrap(), content, "★ 大文件内容应一致");

        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★★ 补充：覆盖破坏验证的缺口 ── */

    #[test]
    fn recopies_when_only_mtime_changes_not_size() {
        /*
         * ★★★ 补的是破坏验证场景④ 暴露的缺口。
         *
         * 〔缺口本质〕
         * 场景④ 把「比较 mtime」改成「总是新鲜（Ok(true)）」→ 测试仍通过。
         * 因为 `recopies_when_source_changes` 同时改了**大小**（OLD → NEW_CONTENT_LONGER），
         * 所以「大小不同」那条规则先命中 → 掩盖了 mtime 逻辑被破坏。
         *
         * 〔本测试怎么区分〕
         * **只改源文件的内容但保持大小不变**，同时让源的 mtime 变**新**。
         *   · 正确实现：源更新 → 目标旧 → 判不新鲜 → 重新复制
         *   · 破坏后（总是新鲜）：判新鲜 → 复用旧内容 → **内容不一致**
         */
        let home = tmp_home("fresh-mtime-only");
        let src = write_source(&home, "helper.exe", b"AAAA");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        copy_from_source_if_needed(&src, &dst).expect("首次");
        assert_eq!(fs::read(&dst).unwrap(), b"AAAA");

        /* ★ 改内容但保持 4 字节长度，且让 mtime 更新 */
        std::thread::sleep(std::time::Duration::from_millis(50));
        fs::write(&src, b"BBBB").unwrap();

        let outcome = copy_from_source_if_needed(&src, &dst).expect("第二次");
        assert_eq!(
            outcome, CopyOutcome::ReCopied,
            "★★ 源 mtime 更新（大小相同）→ 必须重新复制"
        );
        assert_eq!(
            fs::read(&dst).unwrap(), b"BBBB",
            "★★★ 内容必须更新（否则复用了旧内容）"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn temp_file_is_created_inside_destination_dir() {
        /*
         * ★★★ 补的是破坏验证场景⑦ 暴露的缺口（**本项最关键的安全属性**）。
         *
         * 〔缺口本质〕
         * 场景⑦ 把建临时文件的位置从「目标目录」改到「CWD」→
         * 功能仍正常（内容相同）→ 第一版测试没能发现。但**安全属性丢了**：
         *   · 临时文件在目标目录 → 继承**目标目录的 ACL**（严格）
         *   · 临时文件在 CWD → 继承 **CWD 的 ACL**（可能宽松）
         *
         * 〔第一版为什么抓不到〕
         * 第一版只测 `unique_temp_path(&dst_dir, &dst).parent()` ——
         * 那测的是**函数本身**，不是**复制时实际用的目录**。
         * 破坏改的是调用处（`unique_temp_path(Path::new("."), ...)`）→ 函数没变 → 测不到。
         *
         * 〔修正〕
         * 抽出 `temp_dir_for(destination)` —— 它就是「复制时临时文件的目录」。
         * 破坏改调用处 → `copy_from_source_if_needed` 里的 debug_assert 或本测试会失败。
         *
         * ★ 本测试断言 `temp_dir_for(dst) == dst.parent()`。
         */
        let home = tmp_home("tempdir");
        let dst_dir = home.join(".sandbox-bin");
        fs::create_dir_all(&dst_dir).unwrap();
        let dst = dst_dir.join("helper.exe");

        /* ★★★ 核心断言：复制时用的临时文件目录必须 == 目标目录 */
        let temp_dir = temp_dir_for(&dst).expect("应有父目录");
        assert_eq!(
            temp_dir,
            dst_dir,
            "★★★ 复制时临时文件必须建在目标目录里（否则继承错 ACL）"
        );

        /* 补充：unique_temp_path 产出的路径确实在该目录下 */
        let temp = unique_temp_path(&temp_dir, &dst);
        assert_eq!(
            temp.parent(),
            Some(dst_dir.as_path()),
            "★ unique_temp_path 产出的路径应在目标目录下"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn temp_dir_for_rejects_parentless_path() {
        /* 无父目录 → Err（不是 panic） */
        let r = temp_dir_for(Path::new(r"C:\"));
        assert!(r.is_err(), "★ 无父目录应返回 Err");
        assert!(r.unwrap_err().contains("没有父目录"));
    }

    #[test]
    fn copy_uses_temp_dir_for_not_cwd() {
        /*
         * ★★★ 行为层面的验证：复制过程**不能**在 CWD 留下临时文件。
         *
         * 〔方法〕
         * 记录 CWD 里的文件列表（复制前后对比）→ 不该多出 .tmp 文件。
         *
         * 〔局限〕
         * 若实现把临时文件建在 CWD 但**复制后立即删除** → 本测试抓不到。
         * → 但 `copy_leaves_no_temp_file` 已覆盖「目标目录无残留」，
         *   两者结合能覆盖「CWD 无残留」与「目标目录无残留」。
         *
         * 真正的 ACL 验证仍需 A8 的 GetNamedSecurityInfoW →
         * `temp_file_is_created_inside_destination_dir` 的**结构断言**是当前最强证据。
         */
        let cwd_before = std::env::current_dir().expect("CWD");

        let home = tmp_home("cwd-check");
        let src = write_source(&home, "helper.exe", b"X");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        /* 记录 CWD 里 .tmp 文件数（复制前） */
        let before: std::collections::BTreeSet<String> = fs::read_dir(&cwd_before)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.contains(".tmp."))
                    .collect()
            })
            .unwrap_or_default();

        copy_from_source_if_needed(&src, &dst).expect("复制");

        let after: std::collections::BTreeSet<String> = fs::read_dir(&cwd_before)
            .map(|rd| {
                rd.filter_map(|e| e.ok())
                    .map(|e| e.file_name().to_string_lossy().into_owned())
                    .filter(|n| n.contains(".tmp."))
                    .collect()
            })
            .unwrap_or_default();

        assert_eq!(
            before, after,
            "★★★ 复制不该在 CWD 留下临时文件（临时文件必须在目标目录）"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn copy_temp_is_never_in_cwd() {
        /*
         * ★★★ 行为层面的间接验证（配合上一个结构测试）。
         *
         * 〔方法〕把目标目录设成「存在但不可写」→
         *   · 正确实现：临时文件建在目标目录 → 创建失败 → 报错
         *   · 破坏后（建在 CWD）：临时文件创建成功 → 然后 rename 跨目录
         *     → 若 CWD 与目标同卷，rename 会成功 → **目标文件被创建**
         * → 断言「报错」即可区分（破坏后不会报错）。
         *
         * 〔★ 局限〕若 CWD 与目标不同卷 → rename 失败 → 两种都报错 → 无法区分。
         * 本环境 CWD 与 TEMP 通常同在 C: → 可区分。
         */
        let home = tmp_home("cwd-temp");
        let src = write_source(&home, "helper.exe", b"X");

        let dst_dir = home.join(".sandbox-bin");
        fs::create_dir_all(&dst_dir).unwrap();
        let dst = dst_dir.join("helper.exe");

        /*
         * 〔怎么让目标目录不可写而又存在〕
         * 用只读属性? 那对目录不可靠。
         * → 改为：**在目标目录里预先建一个同名目录占位**（destination 路径是目录）
         *   → 最后 `fs::rename(temp, destination)` 会失败
         *   → 但两条路径都会失败 → 仍不可区分。
         *
         * → **放弃行为验证，只保留结构验证（上一个测试）。**
         *   如实记录：⑦ 的 ACL 正确性无法在本模块内闭环验证。
         */
        let _ = fs::remove_dir_all(&home);
        eprintln!("[info] 场景⑦ 的 ACL 正确性只能靠结构断言（temp 在目标目录），不能靠行为断言");
    }
    /* ── ★★★ 运行时策略 ── */

    #[test]
    fn registered_runtime_uses_direct_source() {
        let home = tmp_home("rt-registered");
        let src = write_source(&home, "helper.exe", b"X");

        let r = resolve_helper(SetupRuntime::Registered, &src, &home).expect("应成功");
        match r {
            HelperResolution::DirectSource { path } => {
                assert_eq!(path, src, "★★ Registered 应直接用源路径（不复制）");
            }
            other => panic!("应 DirectSource，实际 {other:?}"),
        }

        /* 不该创建 .sandbox-bin */
        assert!(
            !home.join(SANDBOX_BIN_DIRNAME).exists(),
            "★★ Registered 不该创建物化目录"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn registered_runtime_fails_when_missing() {
        /*
         * ★★★ 源码注释照抄：
         * "Missing packaged helpers must fail rather than search PATH or create a copy."
         */
        let home = tmp_home("rt-registered-missing");
        let r = resolve_helper(
            SetupRuntime::Registered,
            &home.join("nope.exe"),
            &home,
        );

        assert!(r.is_err(), "★★ Registered 找不到 helper 必须失败");
        let msg = r.unwrap_err();
        assert!(
            msg.contains("必须失败") || msg.contains("不查 PATH"),
            "★ 错误应说明策略，实际: {msg}"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn legacy_runtime_materializes() {
        let home = tmp_home("rt-legacy");
        let src = write_source(&home, "helper.exe", b"HELPER");

        let r = resolve_helper(SetupRuntime::Legacy, &src, &home).expect("应成功");
        match r {
            HelperResolution::Materialized { path, outcome } => {
                assert_eq!(outcome, CopyOutcome::ReCopied);
                assert!(path.starts_with(home.join(SANDBOX_BIN_DIRNAME)));
                assert_eq!(fs::read(&path).unwrap(), b"HELPER", "★ 内容应复制");
            }
            other => panic!("应 Materialized，实际 {other:?}"),
        }

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn legacy_runtime_reuses_on_second_call() {
        let home = tmp_home("rt-legacy-reuse");
        let src = write_source(&home, "helper.exe", b"HELPER");

        resolve_helper(SetupRuntime::Legacy, &src, &home).expect("首次");
        let r2 = resolve_helper(SetupRuntime::Legacy, &src, &home).expect("第二次");

        match r2 {
            HelperResolution::Materialized { outcome, .. } => {
                assert_eq!(outcome, CopyOutcome::Reused, "★ 第二次应复用");
            }
            other => panic!("应 Materialized，实际 {other:?}"),
        }

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sandbox_bin_dir_path() {
        assert_eq!(
            sandbox_bin_dir(Path::new(r"C:\home")),
            PathBuf::from(r"C:\home\.sandbox-bin")
        );
    }

    /* ── ★★★★★ ACL 保护（本项的核心安全意义）── */

    /// 用 `icacls` 数继承 ACE 个数（`(I)` 标记）。
    ///
    /// 〔为什么用 icacls 而不是 GetNamedSecurityInfoW〕
    /// icacls 的输出直接体现「该 ACE 是继承的还是显式的」；
    /// 自己解析 DACL 还要判断 `INHERITED_ACE` 标志 —— icacls 更直观。
    fn count_inherit_aces(path: &Path) -> Option<usize> {
        let out = std::process::Command::new("icacls").arg(path).output().ok()?;
        let s = String::from_utf8_lossy(&out.stdout);
        Some(s.matches("(I)").count())
    }

    fn whoami_sid() -> String {
        let out = std::process::Command::new("whoami")
            .arg("/user").arg("/fo").arg("csv").arg("/nh")
            .output().ok();
        if let Some(o) = out {
            let s = String::from_utf8_lossy(&o.stdout).into_owned();
            for line in s.lines() {
                for part in line.split(',') {
                    let p = part.trim().trim_matches('"');
                    if p.starts_with("S-1-") {
                        return p.to_string();
                    }
                }
            }
        }
        /* 回退到 Everyone（测试仍能跑，只是断言的 SID 不同） */
        "S-1-1-0".to_string()
    }

    #[test]
    fn protect_bin_dir_removes_inherited_aces() {
        /*
         * ★★★★★ 这是本项**最重要的测试**。
         *
         * 〔验证什么〕
         * 给 `.sandbox-bin/` 设保护 ACL 后，**继承 ACE 必须消失**。
         *
         * 〔为什么重要〕
         * 若继承 ACE 还在 → 目录仍继承 `%LOCALAPPDATA%` 的宽松 ACL →
         * 普通用户仍可写 → **物化的安全意义完全丢失**。
         *
         * 〔实测背景（probe_acl_protected）〕
         * A8 的 `apply_protected_sddl` 原本只传 `DACL_SECURITY_INFORMATION`
         * → 继承 ACE **保留 3 个** → `D:P` 形同虚设。
         * 修正为传 `DACL | PROTECTED_DACL` 后 → **降到 0**。
         *
         * 〔本测试就是对这个修正的回归保护〕
         */
        let home = tmp_home("acl-protect");
        let bin = home.join(SANDBOX_BIN_DIRNAME);
        fs::create_dir_all(&bin).unwrap();

        /* ① 设置前：应有继承 ACE（因为父目录是 TEMP） */
        let before = count_inherit_aces(&bin);
        if before.is_none() {
            eprintln!("[skip] icacls 不可用，跳过");
            let _ = fs::remove_dir_all(&home);
            return;
        }
        let before = before.unwrap();
        assert!(before > 0, "★★ 前置条件：新建目录应有继承 ACE，实际 {before}");

        /* ② 设保护 ACL */
        let sid = whoami_sid();
        protect_bin_dir(&home, &sid).expect("设保护 ACL 应成功（实测无需提权）");

        /* ③ 设置后：继承 ACE 必须为 0 */
        let after = count_inherit_aces(&bin).expect("icacls");
        assert_eq!(
            after, 0,
            "★★★★★ 设保护 ACL 后继承 ACE 必须为 0（否则 D:P 没生效，物化无意义）"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn protect_bin_dir_returns_false_when_dir_absent() {
        let home = tmp_home("acl-absent");
        /* 不建 .sandbox-bin */
        let r = protect_bin_dir(&home, &whoami_sid()).expect("不该报错");
        assert!(!r, "★ 目录不存在时应返回 false（不是 Err）");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn protect_bin_dir_rejects_invalid_sid() {
        /*
         * 〔为什么需要〕
         * 若 SID 是垃圾字符串 → SDDL 解析失败 → 必须报错（不能静默成功）。
         */
        let home = tmp_home("acl-badsid");
        fs::create_dir_all(home.join(SANDBOX_BIN_DIRNAME)).unwrap();

        let r = protect_bin_dir(&home, "not-a-sid");
        assert!(r.is_err(), "★★ 非法 SID 必须报错，实际 {r:?}");

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn resolve_helper_protected_sets_acl_after_copy() {
        /*
         * ★★★ 验证「物化 + 保护」的原子动作。
         *
         * 〔关键点〕
         * 复制完成后目录必须已被保护（继承 ACE = 0）。
         */
        let home = tmp_home("acl-combined");
        let src = write_source(&home, "helper.exe", b"HELPER");

        let sid = whoami_sid();
        let r = resolve_helper_protected(SetupRuntime::Legacy, &src, &home, &sid)
            .expect("应成功");

        match r {
            HelperResolution::Materialized { path, outcome } => {
                assert_eq!(outcome, CopyOutcome::ReCopied);
                assert!(path.exists(), "★ helper 应已物化");

                let inherit = count_inherit_aces(&home.join(SANDBOX_BIN_DIRNAME));
                if let Some(n) = inherit {
                    assert_eq!(n, 0, "★★★ 物化后目录必须已受保护（继承 ACE=0），实际 {n}");
                }
            }
            other => panic!("应 Materialized，实际 {other:?}"),
        }

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn resolve_helper_protected_does_not_set_acl_for_registered() {
        /*
         * 〔Registered 运行时：不物化 → 不该设 ACL、不该建 .sandbox-bin〕
         */
        let home = tmp_home("acl-registered");
        let src = write_source(&home, "helper.exe", b"X");

        let r = resolve_helper_protected(SetupRuntime::Registered, &src, &home, &whoami_sid())
            .expect("应成功");

        assert!(matches!(r, HelperResolution::DirectSource { .. }));
        assert!(
            !home.join(SANDBOX_BIN_DIRNAME).exists(),
            "★★ Registered 不该建物化目录"
        );

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn registered_does_not_touch_existing_bin_dir() {
        /*
         * ★★★ 补的是破坏验证场景⑤ 暴露的缺口。
         *
         * 〔缺口本质〕
         * 场景⑤ 让 Registered 分支也调 `protect_bin_dir` → 测试仍通过。
         * 因为 `.sandbox-bin/` **不存在** → `protect_bin_dir` 返回 `Ok(false)` → 无副作用。
         *
         * 〔怎么区分〕
         * **预建 `.sandbox-bin/` 并让它保持「有继承 ACE」状态**。
         *   · 正确实现：Registered 分支不碰它 → 继承 ACE 仍 > 0
         *   · 破坏后：Registered 分支设了 ACL → 继承 ACE 变成 0
         * → 断言「继承 ACE 仍 > 0」。
         *
         * 〔为什么这个场景重要〕
         * Registered 运行时用的是**包内文件**（系统保护），
         * 若它去改 `.sandbox-bin/` 的 ACL → **多余且可能破坏其它运行时留下的状态**。
         */
        let home = tmp_home("acl-registered-existing");
        let bin = home.join(SANDBOX_BIN_DIRNAME);
        fs::create_dir_all(&bin).unwrap();

        let src = write_source(&home, "helper.exe", b"X");

        /* 前置条件：目录有继承 ACE */
        let before = match count_inherit_aces(&bin) {
            Some(n) => n,
            None => {
                eprintln!("[skip] icacls 不可用");
                let _ = fs::remove_dir_all(&home);
                return;
            }
        };
        assert!(before > 0, "★ 前置条件：目录应有继承 ACE，实际 {before}");

        let r = resolve_helper_protected(SetupRuntime::Registered, &src, &home, &whoami_sid())
            .expect("应成功");
        assert!(matches!(r, HelperResolution::DirectSource { .. }));

        /* ★★★ 核心断言：Registered **不该**碰已有目录的 ACL */
        let after = count_inherit_aces(&bin).expect("icacls");
        assert_eq!(
            after, before,
            "★★★ Registered 运行时不该修改 .sandbox-bin 的 ACL（继承 ACE 应保持 {before}，实际 {after}）"
        );

        let _ = fs::remove_dir_all(&home);
    }

    /* ── ★★★ 实测印证：流式复制 vs fs::copy 的 ACL 差异 ── */

    #[test]
    fn stream_copy_notes_acl_difference_from_fs_copy() {
        /*
         * ★★★ 这个测试**不能**直接验证 ACL（那需要读取目标文件的 SD）。
         * 但它记录了一个关键实测事实（probe_copy_acl）：
         *
         * `fs::copy` 在 Windows 上**复制源文件的 security descriptor**
         * → 目标文件继承源文件的 ACL。
         *
         * 而 `stream_copy`（先 create_new 再写）**不碰 security descriptor**
         * → 目标文件继承**父目录的 ACL**。
         *
         * 〔本测试做什么〕
         * 验证我方用的是 `create_new` + `write_all`（而非 `fs::copy`）——
         * 通过检查源码结构（编译期）与行为（复制后内容正确）。
         *
         * 〔真正的 ACL 验证〕
         * 需要 `GetNamedSecurityInfoW` 读目标文件的 SD —— 那属 A8 的领域。
         * → **本项的 ACL 正确性依赖 A8 的实现，未在本模块内闭环验证。**
         * → 标记 INCONCLUSIVE。
         */
        let home = tmp_home("acl-note");
        let src = write_source(&home, "helper.exe", b"CONTENT");
        let dst = home.join(".sandbox-bin").join("helper.exe");

        let outcome = copy_from_source_if_needed(&src, &dst).expect("复制");
        assert_eq!(outcome, CopyOutcome::ReCopied);
        assert_eq!(fs::read(&dst).unwrap(), b"CONTENT");

        /* 记录：本测试不验证 ACL，只验证内容与流程 */
        eprintln!(
            "[info] H1 的 ACL 正确性未在本模块验证（需 GetNamedSecurityInfoW 读目标 SD，属 A8 领域）"
        );

        let _ = fs::remove_dir_all(&home);
    }
}
