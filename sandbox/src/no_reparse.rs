//! 无 reparse 的路径打开 —— 内核级拒绝 reparse 解析。
//!
//! 〔为什么需要这个模块〕
//! 沙箱的 ACL 授权与文件操作都必须作用在**真实对象**上。
//! 若路径中间任何一级是 reparse point（junction / symlink），
//! 实际操作的对象就不是我们看到的那个 —— ACL 加错了地方，
//! 而攻击者能通过链接读到/写到别处。
//!
//! 〔源码依据〕
//! codex-rs/windows-sandbox-rs/src/no_reparse_dir.rs（272 行）
//!
//! 〔为什么用 NtCreateFile + OBJ_DONT_REPARSE〕
//! codex 的做法不是「逐级 GetFileAttributesW 检查」，而是把
//! `OBJ_DONT_REPARSE` 传给内核：**内核在解析路径的每一级时都不会跟随 reparse**，
//! 遇到就返回 STATUS_REPARSE_POINT_ENCOUNTERED(0xC000050B)。
//!
//! 这比逐级检查更强 —— 没有 TOCTOU 窗口（检查与使用是同一个原子操作）。
//!
//! 〔实测依据（A10）〕
//! probe_reparse 证实：父链上的 junction **不会**被
//! FILE_FLAG_OPEN_REPARSE_POINT 拦截 —— 那个标志只作用于最终组件。
//! 所以必须用 OBJ_DONT_REPARSE，它作用于**整条路径**。

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, BorrowedHandle, OwnedHandle};
use std::path::{Component, Path, Prefix};

use windows::core::PCWSTR;
use windows::Win32::Foundation::{
    HANDLE, NTSTATUS, STATUS_SUCCESS, UNICODE_STRING,
};

/// `OBJ_DONT_REPARSE` —— 内核在路径解析时不跟随任何 reparse point。
///
/// 〔值 0x1000 的来源〕
/// ntifs.h / objbase.h 里的 OBJECT_ATTRIBUTES.Attributes 标志位。
/// codex 用的是同一个值（no_reparse_dir.rs:48-75 的 ObjectAttributes）。
const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
const OBJ_DONT_REPARSE: u32 = 0x0000_1000;

/// 打开目录时若遇到 reparse point，内核返回这个 NTSTATUS。
///
/// 来源：codex no_reparse_dir.rs:45
const STATUS_REPARSE_POINT_ENCOUNTERED: NTSTATUS = NTSTATUS(0xC000_050B_u32 as i32);

/* FILE_* 常量（Win32 → NT 的 disposition） */
const FILE_OPEN: u32 = 1;
const FILE_CREATE: u32 = 2;
const FILE_OPEN_IF: u32 = 3;
const FILE_DIRECTORY_FILE: u32 = 1;
const FILE_NON_DIRECTORY_FILE: u32 = 0x40;
const FILE_DELETE_ON_CLOSE: u32 = 0x1000;
const FILE_ATTRIBUTE_NORMAL: u32 = 0x80;

/// 打开目录的意图。
///
/// 来源：codex no_reparse_dir.rs:76
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectoryOpenDisposition {
    /// 目录必须已存在。
    OpenExisting,
    /// 目录不存在则创建。
    OpenOrCreate,
}

/// NtCreateFile 需要的 OBJECT_ATTRIBUTES（**不是** Win32 的同名结构）。
///
/// 〔为什么要自己定义〕
/// windows crate 里的 OBJECT_ATTRIBUTES 字段布局与 NtCreateFile 期望的一致，
/// 但为了明确字段含义与顺序，这里显式定义（与 codex no_reparse_dir.rs:48 一致）。
#[repr(C)]
struct ObjectAttributes {
    length: u32,
    root_directory: HANDLE,
    object_name: *const UNICODE_STRING,
    attributes: u32,
    security_descriptor: *const c_void,
    security_quality_of_service: *const c_void,
}

#[repr(C)]
struct IoStatusBlock {
    status_or_pointer: *mut c_void,
    information: usize,
}

#[link(name = "ntdll")]
extern "system" {
    fn NtCreateFile(
        file_handle: *mut HANDLE,
        desired_access: u32,
        object_attributes: *const ObjectAttributes,
        io_status_block: *mut IoStatusBlock,
        allocation_size: *const i64,
        file_attributes: u32,
        share_access: u32,
        create_disposition: u32,
        create_options: u32,
        ea_buffer: *const c_void,
        ea_length: u32,
    ) -> NTSTATUS;

    fn RtlNtStatusToDosError(status: NTSTATUS) -> u32;
}

/// 校验路径是「本地磁盘上的绝对路径」，且不含 ADS / 相对组件。
///
/// 来源：codex no_reparse_dir.rs:84
///
/// 〔为什么必须校验〕
/// NtCreateFile 接受 NT 路径语法；若传入 `C:\a:b`（备选数据流）
/// 或 `..\`（相对组件），语义会超出我们的预期。
/// **→ 在进入内核前就把这些形态拒掉。**
pub fn validate_local_directory_path(path: &Path) -> Result<(), String> {
    if !path.is_absolute() {
        return Err(format!("路径必须是绝对路径: {}", path.display()));
    }

    let mut components = path.components();
    match components.next() {
        Some(Component::Prefix(prefix))
            if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) => {}
        _ => {
            return Err(format!(
                "路径必须以本地磁盘盘符开头: {}",
                path.display()
            ))
        }
    }

    for component in components {
        match component {
            Component::RootDir => {}
            /* 正常组件，但不能含 ':'（那是 ADS 分隔符） */
            Component::Normal(name) if !name.to_string_lossy().contains(':') => {}
            Component::Normal(_) => {
                return Err("路径不能包含备选数据流（ADS）".to_string())
            }
            Component::ParentDir | Component::CurDir | Component::Prefix(_) => {
                return Err(
                    "路径不能包含相对组件或嵌套盘符前缀".to_string()
                )
            }
        }
    }
    Ok(())
}

/// ★★★★★ 检查目录**不是 reparse point**（junction / symlink / mount point）。
///
/// 〔★★★ 为什么 `validate_local_directory_path` 不够〕
/// 它只做**词法**校验（绝对路径 / 盘符 / 无 ADS / 无相对组件）——
/// **完全不看文件系统**。
/// 而 `C:\Temp\link-to-important` 词法上完全合法，实际是指向别处的 junction。
///
/// 〔★★ 实测背景（本项的测试暴露）〕
/// 用 `mklink /J` 造一个 junction 目录当父目录 →
/// 旧的 `validate_local_directory_path` **放行** → 写进了 junction 指向的真实目录。
///
/// # ★★★ 为什么必须查属性位而不是 `is_symlink()`
/// Windows 上：
/// · **symlink** → `std` 的 `is_symlink()` 返回 true ✅
/// · **junction** → `is_symlink()` 返回 **false** ❌
/// · **mount point** → 同上 ❌
///
/// 三者都是 reparse point →
/// **→ 必须直接查 `FILE_ATTRIBUTE_REPARSE_POINT`（0x400）属性位。**
///
/// 〔★ 本函数只读元数据，不做系统调用级的打开〕
/// 目录可能不存在（首次写状态）→ 不存在视为「可接受」（后续 create_dir_all 会建）。
pub fn reject_reparse_directory(dir: &Path) -> Result<(), String> {
    use std::os::windows::fs::MetadataExt;

    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;

    /*
     * 〔★ 不存在 → 可接受〕
     * 首次创建状态文件时父目录可能还不存在 →
     * 后续 `create_dir_all` 会建一个**真实的**目录（不是 reparse）。
     */
    let meta = match std::fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(_) => return Ok(()),
    };

    /* ★ 属性位检查（覆盖 symlink + junction + mount point） */
    let attrs = meta.file_attributes();
    if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(format!(
            "目录 {} 是 reparse point（junction/symlink/mount point，属性 0x{attrs:08X}）—— 拒绝在其中写状态文件",
            dir.display()
        ));
    }

    /*
     * ★★ 双保险：`is_symlink()` 也查一次。
     *
     * 〔为什么冗余〕若将来 Windows 改了属性位的语义，
     * `is_symlink()` 仍有独立判断 → 两种都过才放行。
     */
    if meta.file_type().is_symlink() {
        return Err(format!(
            "目录 {} 是符号链接 —— 拒绝在其中写状态文件",
            dir.display()
        ));
    }

    Ok(())
}

/// ★★★ 词法校验 + reparse 校验（组合版，供状态文件路径使用）。
///
/// 〔为什么提供组合版〕
/// 调用方很容易只调词法校验而忘了 reparse 校验 →
/// 提供一个「都做」的入口，降低漏用风险。
pub fn validate_state_directory(dir: &Path) -> Result<(), String> {
    validate_local_directory_path(dir)?;
    reject_reparse_directory(dir)?;
    Ok(())
}


/// 把 Win32 路径转成 NT 设备路径（`C:\x` → `\Device\HarddiskVolumeN\x`）。
///
/// 来源：codex no_reparse_dir.rs:139
///
/// 〔为什么要转〕
/// Windows 10 在 `OBJ_DONT_REPARSE` 下**会拒绝** Object Manager 的盘符链接
/// （`\??\C:` 是一个 reparse-like 的符号链接）。
/// 所以必须先把盘符解析成真实设备路径，再交给 NtCreateFile。
///
/// 〔为什么要校验 is_disk_volume〕
/// 若盘符映射到网络驱动器或其它设备，就不该让 NtCreateFile 去处理。
fn local_directory_nt_path(path: &Path) -> Result<Vec<u16>, String> {
    validate_local_directory_path(path)?;

    let source: Vec<u16> = path.as_os_str().encode_wide().collect();

    /* 判断是否是 \\?\C: 形式（VerbatimDisk），其盘符偏移为 4 */
    let source_offset = if matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::VerbatimDisk(_))
    ) {
        4
    } else {
        0
    };

    /* 用 QueryDosDevice 把 "C:" 解析成 "\Device\HarddiskVolumeN" */
    let drive = [
        source[source_offset],
        b':' as u16,
        0,
    ];
    let mut nt_path = vec![0u16; 32_768];
    let length = unsafe {
        windows::Win32::Storage::FileSystem::QueryDosDeviceW(
            PCWSTR(drive.as_ptr()),
            Some(&mut nt_path[..]),
        )
    };
    if length == 0 {
        return Err(format!(
            "解析盘符失败: {}",
            std::io::Error::last_os_error()
        ));
    }
    nt_path.truncate(
        nt_path
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(length as usize),
    );

    if !is_disk_volume(&nt_path) {
        return Err("盘符必须直接解析到本地磁盘卷".to_string());
    }

    /* 追加路径剩余部分（跳过盘符与冒号），并把 '/' 规范成 '\' */
    for unit in source.into_iter().skip(source_offset + 2) {
        nt_path.push(if unit == b'/' as u16 {
            b'\\' as u16
        } else {
            unit
        });
    }
    nt_path.push(0);
    Ok(nt_path)
}

/// 判断 QueryDosDevice 的结果是否是 `\Device\HarddiskVolume<数字>`。
///
/// 来源：codex no_reparse_dir.rs:181
fn is_disk_volume(target: &[u16]) -> bool {
    const PREFIX: &[u8] = br"\Device\HarddiskVolume";
    let Some((prefix, number)) = target.split_at_checked(PREFIX.len()) else {
        return false;
    };
    prefix
        .iter()
        .zip(PREFIX)
        .all(|(&unit, &expected)| u8::try_from(unit).is_ok_and(|u| u.eq_ignore_ascii_case(&expected)))
        && !number.is_empty()
        && number
            .iter()
            .all(|unit| (u16::from(b'0')..=u16::from(b'9')).contains(unit))
}

/// 打开目录，**任何一级路径组件遇到 reparse point 就失败**。
///
/// 来源：codex no_reparse_dir.rs:118
///
/// 〔保留句柄的用途〕
/// 源码注释：
///   "Retain the handle through handle-based security mutations.
///    To also prevent renaming or deleting the directory, omit FILE_SHARE_DELETE
///    and request access that participates in sharing checks, such as FILE_TRAVERSE."
///
/// → 句柄不只是"打开的文件"；它是**这个目录的钉住（pin）**，
///   在我们做 ACL 变更期间防止路径被换掉。
pub fn open_directory_no_reparse(
    path: &Path,
    desired_access: u32,
    share_access: u32,
    disposition: DirectoryOpenDisposition,
) -> Result<OwnedHandle, String> {
    let mut nt_path = local_directory_nt_path(path)?;
    open_no_reparse(
        HANDLE::default(),
        &mut nt_path,
        desired_access,
        share_access,
        match disposition {
            DirectoryOpenDisposition::OpenExisting => FILE_OPEN,
            DirectoryOpenDisposition::OpenOrCreate => FILE_OPEN_IF,
        },
        FILE_DIRECTORY_FILE,
    )
    .map_err(|e| format!("打开目录 {} 失败: {e}", path.display()))
}

/// 底层：用 OBJ_DONT_REPARSE 调 NtCreateFile。
///
/// 来源：codex no_reparse_dir.rs:224
///
/// `root_directory` 非空时，`name` 是**相对该句柄**的路径 ——
/// 这比用完整路径更安全（路径本身不可变）。
pub(crate) fn open_no_reparse(
    root_directory: HANDLE,
    name: &mut [u16],
    desired_access: u32,
    share_access: u32,
    disposition: u32,
    create_options: u32,
) -> Result<OwnedHandle, String> {
    if name.is_empty() {
        return Err("空路径".to_string());
    }

    let name_length = u16::try_from((name.len() - 1) * std::mem::size_of::<u16>())
        .map_err(|_| "路径太长".to_string())?;
    let maximum_length = u16::try_from(std::mem::size_of_val(name))
        .map_err(|_| "路径太长".to_string())?;

    let object_name = UNICODE_STRING {
        Length: name_length,
        MaximumLength: maximum_length,
        Buffer: windows::core::PWSTR(name.as_mut_ptr()),
    };

    let object_attributes = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32,
        root_directory,
        object_name: &object_name,
        /* ★★★ 关键：OBJ_DONT_REPARSE */
        attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        security_descriptor: std::ptr::null(),
        security_quality_of_service: std::ptr::null(),
    };

    let mut io_status_block = IoStatusBlock {
        status_or_pointer: std::ptr::null_mut(),
        information: 0,
    };
    let mut handle = HANDLE::default();

    let status = unsafe {
        NtCreateFile(
            &mut handle,
            desired_access,
            &object_attributes,
            &mut io_status_block,
            std::ptr::null(),
            FILE_ATTRIBUTE_NORMAL,
            share_access,
            disposition,
            create_options,
            std::ptr::null(),
            0,
        )
    };

    if status != STATUS_SUCCESS {
        /* ★★★ reparse point 命中 —— 这是本模块存在的理由 */
        if status == STATUS_REPARSE_POINT_ENCOUNTERED {
            return Err("路径中含 reparse point".to_string());
        }
        let dos = unsafe { RtlNtStatusToDosError(status) };
        return Err(format!("NtCreateFile 失败: NTSTATUS=0x{:08X} DOS={dos}", status.0 as u32));
    }

    use std::os::windows::io::FromRawHandle;
    Ok(unsafe { OwnedHandle::from_raw_handle(handle.0 as _) })
}

/// 在已钉住的目录里创建一个"保护文件"，防止目录被就地转成 reparse point。
///
/// 来源：codex no_reparse_dir.rs:205
///
/// 〔原理〕
/// NTFS 允许把一个**空目录**就地转成 junction。
/// 但**非空目录不能**。
/// → 我们在目录里放一个随机命名的 guard 文件，
///   使目录在 guard 存活期间无法被转成 reparse point。
///
/// 〔为什么用 DELETE_ON_CLOSE〕
/// guard 文件不该永远留着 —— 句柄关闭时自动删除。
///
/// 〔为什么名字随机〕
/// 防攻击者预测并预先创建同名文件（导致我们创建失败或误用它）。
pub fn create_directory_guard(directory: BorrowedHandle<'_>) -> Result<OwnedHandle, String> {
    /* 随机 8 字节 —— 用系统时间 + 进程 ID 混合（避免引入 rand 依赖） */
    let random = {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        now ^ ((std::process::id() as u64) << 32) ^ (directory.as_raw_handle() as usize as u64)
    };
    let name = format!(".jlc-provisioning-{random:016x}.guard");
    let mut name_wide: Vec<u16> = std::ffi::OsStr::new(&name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    open_no_reparse(
        HANDLE(directory.as_raw_handle() as *mut c_void),
        &mut name_wide,
        /* desired_access: FILE_READ_DATA | DELETE */
        0x0001 | 0x0001_0000,
        /* share_access: FILE_SHARE_READ | FILE_SHARE_WRITE */
        0x0000_0001 | 0x0000_0002,
        FILE_CREATE,
        FILE_NON_DIRECTORY_FILE | FILE_DELETE_ON_CLOSE,
    )
    .map_err(|e| format!("创建目录 guard 失败: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_relative_path() {
        let r = validate_local_directory_path(Path::new("foo\\bar"));
        assert!(r.is_err(), "相对路径必须被拒");
    }

    /// 盘符相对路径（`C:data`）必须被拒。
    ///
    /// 〔为什么这个用例是必需的 —— 实测依据〕
    /// probe_abs_check 实测发现：
    ///   - `Path::new("C:data").is_absolute()` == **false**
    ///   - 但 `components().next()` 是 **Prefix(Disk)** → 能通过盘符检查
    ///   - 且完整 components 里**没有 RootDir** → 循环不会拒绝
    ///   → **只有 `is_absolute()` 检查能拦住它。**
    ///
    /// 若缺少这个用例，去掉 `is_absolute()` 检查后测试不会失败
    /// （破坏验证 break-test-a10 场景③ 已证实这一点）。
    #[test]
    fn reject_drive_relative_path() {
        let r = validate_local_directory_path(Path::new("C:data"));
        assert!(
            r.is_err(),
            "盘符相对路径 C:data 必须被拒（它不是绝对路径，语义是相对 C: 盘当前目录）"
        );
    }

    #[test]
    fn reject_non_disk_prefix() {
        let r = validate_local_directory_path(Path::new(r"\\server\share\x"));
        assert!(r.is_err(), "UNC 路径必须被拒（不是本地盘）");
    }

    #[test]
    fn reject_ads() {
        let r = validate_local_directory_path(Path::new(r"C:\dir\file:hidden"));
        assert!(r.is_err(), "含 ':' 的组件（ADS）必须被拒");
    }

    #[test]
    fn reject_parent_dir_component() {
        let r = validate_local_directory_path(Path::new(r"C:\a\..\b"));
        assert!(r.is_err(), "含 .. 必须被拒");
    }

    #[test]
    fn accept_normal_disk_path() {
        let r = validate_local_directory_path(Path::new(r"C:\data\proj"));
        assert!(r.is_ok(), "正常的本地绝对路径应通过，实际: {r:?}");
    }

    #[test]
    fn accept_verbatim_disk_path() {
        let r = validate_local_directory_path(Path::new(r"\\?\C:\data\proj"));
        assert!(r.is_ok(), "VerbatimDisk 形式应通过，实际: {r:?}");
    }

    #[test]
    fn is_disk_volume_accepts_harddisk() {
        let s: Vec<u16> = r"\Device\HarddiskVolume3".encode_utf16().collect();
        assert!(is_disk_volume(&s));
    }

    #[test]
    fn is_disk_volume_rejects_network() {
        let s: Vec<u16> = r"\Device\Mup\server\share".encode_utf16().collect();
        assert!(!is_disk_volume(&s), "网络设备必须被拒");
    }

    #[test]
    fn is_disk_volume_rejects_no_number() {
        let s: Vec<u16> = r"\Device\HarddiskVolume".encode_utf16().collect();
        assert!(!is_disk_volume(&s), "缺编号必须被拒");
    }
}
