//! A12：拒绝把文件系统根当作授权目标。
//!
//! 〔为什么需要〕
//! 给 `C:\` 授 ACE（或加 deny）会**影响整台机器**。
//! 那不是沙箱，是灾难。
//!
//! 〔源码依据（两层，codex 都有）〕
//!   ① 词法：`deny_read_acl.rs:33-40`
//!        `if let Some(root) = planned.iter().find(|p| p.is_absolute() && p.parent().is_none())`
//!   ② 句柄：`acl.rs:989-1010` `ensure_handle_is_not_filesystem_root`
//!        用 `GetFinalPathNameByHandleW` + `VOLUME_NAME_NONE` + 2-u16 缓冲
//!
//! 〔我方相对 codex 的改进〕
//! codex 只在**施加 ACE 时**才查（`acl.rs` 的调用点）。
//! 我方在**装配阶段就词法早拒** —— 给用户清晰错误，而不是等到改 ACL 时才失败。
//!
//! 〔实测依据（probe_finalpath）〕
//!   · `C:\` + 2-u16 缓冲 → `length=1`，内容 `"\"`
//!   · 非根 + 2-u16 缓冲 → `length=32`（**大于缓冲**，返回所需长度）
//!   · junction→`C:\` → `length=1`，`"\`"` ⇒ **句柄判据能识别 junction 指向根**
//!   · 注意：缓冲不足时的返回值**包含 NUL 终止符**（32 而非 31）——
//!     所以**不能用 `n` 反推路径长度**，只能用来做「是否为空根」的判断。

use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path};

use windows::Win32::Foundation::{GetLastError, HANDLE};
use windows::Win32::Storage::FileSystem::{GetFinalPathNameByHandleW, VOLUME_NAME_NONE};

/// 词法判据：这个路径看起来是不是文件系统根？
///
/// 〔为什么需要词法判据（句柄判据不够吗）〕
/// 句柄判据需要**先打开目录**。
/// 但装配阶段（校验策略）时目录可能还不存在 —— 打不开就没法判。
/// → 词法判据在这里先拦一层，覆盖 99% 的误配。
///
/// 〔覆盖的形态〕
///   `C:\` / `C:/` / `C:` / `\\?\C:\` / `\`（当前盘根）
///
/// 「源码依据」codex `deny_read_acl.rs:33-40` 用 `parent().is_none()` 判断根。
/// 我方的等价表达更直观：规范化后只剩盘符前缀。
pub fn looks_like_filesystem_root(path: &Path) -> bool {
    /* ① 空的/只有分隔符 → 是根（如 "\"、"\\"、"///"） */
    let s = path.to_string_lossy();
    let stripped = s.trim_matches(|c| c == '\\' || c == '/');
    if stripped.is_empty() {
        return true;
    }

    /*
     * ② 「盘符 + 无子路径」→ 是根。
     * 用 components 判断比字符串判断更可靠：
     *   C:\    → [Prefix(Disk), RootDir]              → 无 Normal
     *   C:     → [Prefix(Disk)]                        → 无 Normal（盘符相对，也是根语义）
     *   C:\a   → [Prefix(Disk), RootDir, Normal("a")]  → 有 Normal
     *   \      → [RootDir]                             → 无 Normal
     */
    let mut saw_prefix = false;
    for c in path.components() {
        match c {
            Component::Prefix(_) => saw_prefix = true,
            Component::RootDir => {}
            /* 有实际路径组件 → 不是根 */
            Component::Normal(_) | Component::CurDir | Component::ParentDir => return false,
        }
    }

    /* 没有 Normal 组件 → 是根（无论有没有盘符前缀） */
    let _ = saw_prefix;
    true
}

/// 句柄判据：用真实句柄确认打开的对象**不是**文件系统根。
///
/// 〔为什么必须用句柄而不是路径〕
/// junction / symlink 可能指向根 —— 路径看起来是 `C:\ws\link`，
/// 实际指向 `C:\`。
/// **→ 只有句柄的最终路径才能揭示真相。**
///
/// 实测（probe_finalpath）：junction → `C:\` 时，
/// `GetFinalPathNameByHandleW` 返回 `length=1`、内容 `"\"` → 能识别。
///
/// 来源：codex `acl.rs:989` `ensure_handle_is_not_filesystem_root`
pub fn ensure_handle_is_not_root(handle: HANDLE, path: &Path) -> Result<(), String> {
    /*
     * 〔2-u16 缓冲的巧妙之处〕
     * 缓冲区故意太小 —— 非根路径会返回**所需长度**（> 2），我们不必知道具体值。
     * 根路径只需 1 个字符，装得下 → 返回 1。
     *
     * → 只区分「length == 1 且首字符是 '\'」与「其它」，不需要完整路径。
     * → 这是**最小分配**的判据。
     */
    let mut buffer = [0u16; 2];

    let length = unsafe {
        GetFinalPathNameByHandleW(
            handle,
            &mut buffer,
            VOLUME_NAME_NONE,
        )
    };

    if length == 0 {
        let e = unsafe { GetLastError() };
        return Err(format!(
            "GetFinalPathNameByHandleW 失败，路径 {}，错误码 {}",
            path.display(),
            e.0
        ));
    }

    /*
     * 〔判据〕`length == 1 && buffer[0] == '\\'` → 是根。
     *
     * 注意：这里**不能**用 length 推断路径长度 ——
     * 缓冲不足时返回值**包含 NUL 终止符**（实测 32 而非 31）。
     * 只用它做这一个判断。
     */
    if length == 1 && buffer[0] == b'\\' as u16 {
        return Err(format!(
            "拒绝把文件系统根当作授权目标: {}（该操作会影响整台机器）",
            path.display()
        ));
    }

    Ok(())
}

/// 用 `File` 的便捷版本。
pub fn ensure_file_is_not_root(file: &std::fs::File, path: &Path) -> Result<(), String> {
    ensure_handle_is_not_root(HANDLE(file.as_raw_handle()), path)
}

/// 拒绝把文件系统根当作工作区或临时目录（装配阶段早拒）。
///
/// 〔为什么这一步在装配阶段〕
/// 用户在策略里写 `workspace: "C:\\"` 时，我们要**立刻**告诉他错了，
/// 而不是等他启动沙箱、等到施加 ACE 时才失败。
///
/// 来源：codex `deny_read_acl.rs:33-40`（词法）+ 我方提前到装配阶段
pub fn ensure_not_root_path(path: &Path, role: &str) -> Result<(), String> {
    if looks_like_filesystem_root(path) {
        return Err(format!(
            "拒绝把文件系统根当作{role}: {}（该操作会影响整台机器）",
            path.display()
        ));
    }
    Ok(())
}

/// 拒绝临时目录位于工作区内。
///
/// 〔为什么〕
/// 若 temp 在工作区里：
///   · 给 temp 授独立 capability SID（D3）
///   · 工作区又有自己的 SID
///   → 两组 ACE 在同一棵树上**交错**，撤销其中一个会破坏另一个。
///
/// 源码依据：dsh-git/packages/sandbox/sandbox-windows-acl/src/grant.ts
///           `assertTempRootOutsideWorkspace`
pub fn assert_temp_outside_workspace(workspace: &Path, temp: &Path) -> Result<(), String> {
    /* 逐组件比较前缀（词法，不做 IO） */
    let ws: Vec<&std::ffi::OsStr> = workspace
        .components()
        .filter_map(|c| match c {
            Component::Normal(n) => Some(n),
            _ => None,
        })
        .collect();
    let tp: Vec<&std::ffi::OsStr> = temp
        .components()
        .filter_map(|c| match c {
            Component::Normal(n) => Some(n),
            _ => None,
        })
        .collect();

    if ws.is_empty() || tp.is_empty() {
        return Ok(()); /* 根路径由 ensure_not_root_path 处理 */
    }

    /*
     * 〔Windows 路径大小写不敏感〕
     * 用 to_string_lossy + eq_ignore_ascii_case 比较
     */
    let ws_len = ws.len();
    if tp.len() >= ws_len {
        let same_prefix = (0..ws_len).all(|i| {
            ws[i]
                .to_string_lossy()
                .eq_ignore_ascii_case(&tp[i].to_string_lossy())
        });
        if same_prefix {
            return Err(format!(
                "临时目录不能位于工作区内: temp={} workspace={}",
                temp.display(),
                workspace.display()
            ));
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn root_drive_backslash_is_root() {
        assert!(looks_like_filesystem_root(Path::new(r"C:\")));
    }

    #[test]
    fn root_drive_forward_slash_is_root() {
        assert!(looks_like_filesystem_root(Path::new("C:/")));
    }

    #[test]
    fn root_bare_drive_is_root() {
        /* C: 是盘符相对路径，语义上指「C: 盘的当前目录」，但作为工作区同样有害 */
        assert!(looks_like_filesystem_root(Path::new("C:")));
    }

    #[test]
    fn root_verbatim_drive_is_root() {
        assert!(looks_like_filesystem_root(Path::new(r"\\?\C:\")));
    }

    #[test]
    fn root_single_backslash_is_root() {
        assert!(looks_like_filesystem_root(Path::new(r"\")));
    }

    #[test]
    fn normal_directory_is_not_root() {
        assert!(!looks_like_filesystem_root(Path::new(r"C:\data\proj")));
    }

    #[test]
    fn first_level_directory_is_not_root() {
        /* C:\Windows 不是根 —— 词法判据不该拒它（系统目录是另一条可选规则） */
        assert!(!looks_like_filesystem_root(Path::new(r"C:\Windows")));
    }

    #[test]
    fn relative_path_is_not_root() {
        assert!(!looks_like_filesystem_root(Path::new(r"data\proj")));
    }

    #[test]
    fn ensure_not_root_path_rejects_drive_root() {
        let r = ensure_not_root_path(Path::new(r"D:\"), "工作区");
        assert!(r.is_err(), "D:\\ 必须被拒");
        let msg = r.err().unwrap();
        assert!(msg.contains("文件系统根"), "错误应说明原因，实际: {msg}");
    }

    #[test]
    fn ensure_not_root_path_accepts_normal() {
        let r = ensure_not_root_path(Path::new(r"D:\proj"), "工作区");
        assert!(r.is_ok(), "D:\\proj 应通过，实际: {r:?}");
    }

    #[test]
    fn temp_inside_workspace_is_rejected() {
        let r = assert_temp_outside_workspace(Path::new(r"C:\ws"), Path::new(r"C:\ws\tmp"));
        assert!(r.is_err(), "temp 在工作区内必须被拒");
    }

    #[test]
    fn temp_equal_to_workspace_is_rejected() {
        let r = assert_temp_outside_workspace(Path::new(r"C:\ws"), Path::new(r"C:\ws"));
        assert!(r.is_err(), "temp 等于工作区必须被拒");
    }

    #[test]
    fn temp_outside_workspace_is_accepted() {
        let r = assert_temp_outside_workspace(Path::new(r"C:\ws"), Path::new(r"C:\tmp"));
        assert!(r.is_ok(), "temp 在工作区外应通过，实际: {r:?}");
    }

    #[test]
    fn temp_sibling_prefix_is_not_inside() {
        /* C:\ws2 不在 C:\ws 内 —— 前缀比较必须按组件，不是按字符串 */
        let r = assert_temp_outside_workspace(Path::new(r"C:\ws"), Path::new(r"C:\ws2\tmp"));
        assert!(
            r.is_ok(),
            "C:\\ws2 不在 C:\\ws 内（按组件比较而非字符串前缀），实际: {r:?}"
        );
    }

    #[test]
    fn temp_case_insensitive_prefix_is_inside() {
        /* Windows 路径大小写不敏感 */
        let r = assert_temp_outside_workspace(Path::new(r"C:\WS"), Path::new(r"c:\ws\tmp"));
        assert!(r.is_err(), "大小写不同但在同一路径下，必须被拒");
    }

    #[test]
    fn handle_check_rejects_real_root() {
        /*
         * 〔★ 为什么不能 File::open 后静默跳过〕
         * 第一版这样写：
         *     let file = match File::open(root) { Ok(f) => f, Err(_) => { return; } };
         * 但 File::open 打开**目录**会失败（缺 FILE_FLAG_BACKUP_SEMANTICS），
         * 于是测试**静默跳过** → 破坏验证（去掉 length==1 判定）时测试仍"通过"。
         *
         * **→ 跳过路径让测试形同虚设。**
         * 修正：用正确的标志打开；打不开就**失败**（不是跳过）。
         */
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

        let root = std::path::Path::new(r"C:\");
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(root)
            .expect("必须能打开 C:\\（带 BACKUP_SEMANTICS）—— 打不开说明测试环境异常，应失败而非跳过");

        let r = ensure_file_is_not_root(&file, root);
        assert!(r.is_err(), "真实根目录必须被句柄判据拒绝");
        let msg = r.err().unwrap();
        assert!(
            msg.contains("文件系统根"),
            "错误应说明是根目录，实际: {msg}"
        );
    }

    #[test]
    fn handle_check_rejects_junction_to_root() {
        /*
         * 〔为什么这个测试重要〕
         * junction 指向 C:\ 时，路径看起来是 C:\tmp\xxx\link（不是根），
         * 但真实对象是根 —— 只有句柄判据能发现。
         * probe_finalpath 实测已证实：junction→C:\ 时 length=1、内容 "\\"。
         */
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

        let base = std::env::temp_dir().join(format!("jlc-jroot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let link = base.join("link_to_root");

        /* mklink /J link C:\ */
        let ok = std::process::Command::new("cmd")
            .args([
                "/c",
                "mklink",
                "/J",
                &link.to_string_lossy(),
                r"C:\",
            ])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        if !ok {
            eprintln!("跳过：无法创建指向根的 junction（可能缺少权限）");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }

        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(&link)
            .expect("应能打开 junction");

        let r = ensure_file_is_not_root(&file, &link);
        assert!(
            r.is_err(),
            "★★ junction 指向根必须被句柄判据拒绝 —— 否则攻击者可用链接绕过 A12"
        );

        drop(file);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn handle_check_accepts_normal_directory() {
        let dir = std::env::temp_dir().join(format!("jlc-root-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        /*
         * 〔为什么不能直接 File::open〕
         * 目录必须带 FILE_FLAG_BACKUP_SEMANTICS 才能拿到句柄，
         * 否则 CreateFile 会失败（ERROR_ACCESS_DENIED）。
         * 这一点在 A12 的实现里也要注意 —— 打开目录句柄必须带这个标志。
         */
        let file = {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            std::fs::OpenOptions::new()
                .read(true) /* ★ 必须有读权限标志，否则 CreateFile 会失败 */
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(&dir)
                .expect("打开临时目录")
        };
        let r = ensure_file_is_not_root(&file, &dir);
        assert!(r.is_ok(), "普通目录应通过句柄判据，实际: {r:?}");
        drop(file);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
